#!/usr/bin/env node
/**
 * dsh-codearts CLI: sign-in state, diagnostics and sign-out.
 *
 *   dsh plugin --profile web exec dsh-codearts status        # sign-in state + seed models
 *   dsh plugin --profile web exec dsh-codearts status --json # machine-readable
 *   dsh plugin --profile web exec dsh-codearts models        # discover the account's real models
 *   dsh plugin --profile web exec dsh-codearts models --json # machine-readable
 *   dsh plugin --profile web exec dsh-codearts usage         # local token accounting
 *   dsh plugin --profile web exec dsh-codearts usage --json  # machine-readable
 *   dsh plugin --profile web exec dsh-codearts identity      # stable upstream user ids per account
 *   dsh plugin --profile web exec dsh-codearts identity --fix # merge duplicate entries onto them
 *   dsh plugin --profile web exec dsh-codearts doctor        # secret-free diagnostics
 *   dsh plugin --profile web exec dsh-codearts officeace      # secret-free OfficeAce diagnostics
 *   dsh plugin --profile web exec dsh-codearts logout        # drop the plugin's credential
 *
 * `models` asks the upstream for the account's real catalog (built-in, limited-time
 * benefit and agent-center sources) instead of printing the hand-maintained seed —
 * that is the first thing to run when a model is missing from the picker.
 *
 * `usage` reads the plugin's own ledger of requests this machine sent — not an
 * account balance (account credits live in the card / `credits` route).
 *
 * `identity` asks the gateway which account each stored credential belongs to. The
 * login response carries no user id, so credentials used to be keyed by their DPoP
 * key — which made a re-login of the same account look like a new one. This is the
 * command that reports and (with --fix) merges those duplicates.
 *
 * `doctor` never prints token material — only paths, booleans and versions —
 * so its output is safe to paste into a bug report. `logout` removes only this
 * plugin's own credential copy; nothing outside the plugin is touched.
 *
 * @module dsh-codearts/bin
 */

import { existsSync, statSync } from 'node:fs'
import { codeartsAccountsPath, CodeArtsAccountStore, type CodeArtsAccountSummary } from './auth.ts'
import { FALLBACK_CODEARTS_MODELS, isBenefitModel } from './catalog.ts'
import { discoverModels } from './discovery.ts'
import { fetchCallerIdentity } from './upstream.ts'
import { CodeArtsUsageTracker, codeartsUsagePath } from './usage.ts'
import {
  officeAceAccountId,
  officeAceAccountsPath,
  officeAceAuthPath,
  officeAceSettingsPath,
  readActiveOfficeAceId,
  readOfficeAceAccounts,
  readOfficeAceAutoclaim,
  readOfficeAceModelsConfig,
  readOfficeAceModelSnapshot,
  readOfficeAceSettings,
  readOfficeAceUnavailable,
} from './officeace/store.ts'
import { officeAceUsageSnapshot } from './officeace/usage.ts'
import { CODEARTS_VERSION } from './version.ts'

/** Bumped when a `--json` document changes shape (5: identity backfill). */
const JSON_SCHEMA_VERSION = 6

type Action = 'doctor' | 'identity' | 'logout' | 'models' | 'officeace' | 'status' | 'usage'

interface StatusOut {
  schemaVersion: number
  version: string
  signedIn: boolean
  label?: string
  storedAt?: number
  /** ISO expiry of the STS credential, when known. */
  expiration?: string
  /** The stored credential failed its last refresh; the user must sign in again. */
  stale?: boolean
  /** True when at least one account carries AK/SK, i.e. chat requests can be signed. */
  signable: boolean
  /** All stored accounts; requests rotate across them. */
  accounts: readonly CodeArtsAccountSummary[]
}

interface DoctorOut {
  schemaVersion: number
  version: string
  node: string
  platform: string
  authPath: string
  authFileExists: boolean
  signedIn: boolean
  /** The stored credential carries AK/SK, so SDK-HMAC signing is possible. */
  signable: boolean
  accounts: readonly CodeArtsAccountSummary[]
  hints: string[]
}

/**
 * 一句话描述一个账号，供人类可读输出用。
 *
 * 注意空串也要当「没有」：`credentialFromOAuth` 会把上游返回的空 `user_name` /
 * `user_id` 原样写进 label，用 `??` 兜底会得到一个空名字，于是 `status` 打印出
 * `-   (expires …)` 这种认不出是哪个账号的行。
 */
function describeAccount(account: CodeArtsAccountSummary): string {
  const name = firstNonEmpty(account.label, account.userName, `${account.id.slice(0, 12)}…`)
  const notes: string[] = []
  if (account.stale) notes.push('needs sign-in')
  else if (typeof account.expiration === 'string') notes.push(`expires ${account.expiration}`)
  if (!account.signable) notes.push('no AK/SK')
  return notes.length === 0 ? name : `${name}  (${notes.join(', ')})`
}

/** 第一个非空（去空白后）的字符串。 */
function firstNonEmpty(...values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function store(): CodeArtsAccountStore {
  return new CodeArtsAccountStore(codeartsAccountsPath())
}

async function status(jsonOutput: boolean): Promise<number> {
  const accounts = await store().list()
  const cred = await store().current()
  const out: StatusOut = {
    schemaVersion: JSON_SCHEMA_VERSION,
    version: CODEARTS_VERSION,
    signedIn: accounts.length > 0,
    signable: accounts.some(account => account.signable),
    accounts,
    // 目录不在 CLI 侧缓存，也不拿参数表冒充「可用模型」：schemaVersion 6 起这个字段
    // 整个去掉了，要看上游此刻给了什么，跑 `dsh-codearts models`（它现问一次上游）。
  }
  if (cred !== undefined) {
    if (cred.label !== undefined) out.label = cred.label
    if (cred.storedAt !== undefined) out.storedAt = cred.storedAt
    if (cred.expiration !== undefined) out.expiration = cred.expiration
    if (cred.stale === true) out.stale = true
  }

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return out.signedIn ? 0 : 1
  }

  if (out.signedIn) {
    process.stdout.write(`signed in — ${accounts.length} account${accounts.length === 1 ? '' : 's'}:\n`)
    for (const account of accounts) process.stdout.write(`  - ${describeAccount(account)}\n`)
    if (!out.signable) {
      process.stdout.write('warning: no account carries AK/SK, so requests cannot be signed and chats will be rejected\n')
    }
  } else {
    process.stdout.write('not signed in (no account stored; sign in from the CodeArts settings card)\n')
  }
  process.stdout.write('models: CLI 不缓存目录，跑 `dsh-codearts models` 现问上游\n')
  return out.signedIn ? 0 : 1
}

/**
 * 动态发现当前可用模型（三路：内置 / 限时福利 / agent-center）。
 *
 * 这是排查「模型选择器里没有某个模型」的第一手段：它打印的是上游真实返回。
 * 未登录时就是没有目录，直接说明原因 —— 不打印手维护的种子清单冒充上游结果。
 */
async function models(jsonOutput: boolean): Promise<number> {
  const accounts = await store().list()
  if (accounts.length === 0) {
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({
        schemaVersion: JSON_SCHEMA_VERSION,
        version: CODEARTS_VERSION,
        discovered: false,
        reason: 'not signed in',
        models: [],
      }, null, 2) + '\n')
    } else {
      process.stdout.write('not signed in — 没有目录可展示（不会用种子清单冒充上游返回）\n')
    }
    return 1
  }

  const outcome = await discoverModels(store())
  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      version: CODEARTS_VERSION,
      discovered: outcome.anySucceeded,
      accounts: outcome.accounts.map(account => ({
        accountId: account.accountId,
        label: account.label,
        ok: account.ok,
        sources: account.sources,
        modelCount: account.models.length,
        errors: account.errors,
      })),
      models: outcome.models.map(m => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        supportsImages: m.supportsImages,
        benefit: m.benefit === true || isBenefitModel(m.id),
      })),
    }, null, 2) + '\n')
    return outcome.anySucceeded ? 0 : 1
  }

  for (const account of outcome.accounts) {
    const name = account.label ?? account.accountId
    process.stdout.write(account.ok
      ? `discovered ${account.models.length} model(s) for ${name} via ${account.sources.join(', ')}\n`
      : `discovery failed for ${name}: ${account.errors.map(e => `${e.source}: ${e.message}`).join('; ')}\n`)
    for (const error of account.ok ? account.errors : []) {
      process.stdout.write(`  warning: ${error.source} source failed (${error.message})\n`)
    }
  }
  if (!outcome.anySucceeded) {
    process.stdout.write('no account could be queried; nothing to list\n')
    return 1
  }
  process.stdout.write(`models (${outcome.models.length}):\n`)
  for (const m of outcome.models) {
    const benefit = m.benefit === true || isBenefitModel(m.id)
    const flags = [
      benefit ? 'benefit' : '',
      m.supportsImages ? 'images' : '',
      `max ${m.maxTokens}`,
      `ctx ${m.contextWindow}`,
    ].filter(Boolean).join(', ')
    process.stdout.write(`  - ${m.id}  ${m.name}  (${flags})\n`)
  }
  return 0
}

/**
 * 本机用量账本（插件自己记的，不是账号额度）。
 *
 * 为什么要用 CLI 暴露它：账本是插件进程边跑边写的，GUI 卡片能看，但这个命令让
 * 「今天到底花了多少 token」在无图形界面时也能查，且输出可以直接贴进问题反馈。
 */
async function usage(jsonOutput: boolean): Promise<number> {
  const tracker = new CodeArtsUsageTracker({ path: codeartsUsagePath() })
  await tracker.load()
  const snapshot = tracker.snapshot()

  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      version: CODEARTS_VERSION,
      today: snapshot.today,
      allTime: snapshot.allTime,
      byModelToday: snapshot.byModelToday,
      byAccountToday: snapshot.byAccountToday,
      days: snapshot.days,
      lastAt: snapshot.lastAt,
    }, null, 2) + '\n')
    return 0
  }

  if (snapshot.allTime.requests === 0) {
    process.stdout.write('no usage recorded yet (nothing this plugin has sent)\n')
    return 0
  }
  process.stdout.write(`today      ${snapshot.today.requests} request(s), in ${snapshot.today.promptTokens} / out ${snapshot.today.completionTokens} tokens\n`)
  process.stdout.write(`all time   ${snapshot.allTime.requests} request(s), in ${snapshot.allTime.promptTokens} / out ${snapshot.allTime.completionTokens} tokens (${snapshot.days} day(s) kept)\n`)
  if (snapshot.byModelToday.length > 0) {
    process.stdout.write('today by model:\n')
    for (const entry of snapshot.byModelToday) {
      process.stdout.write(`  - ${entry.id}  ${entry.totals.requests} req  in ${entry.totals.promptTokens} / out ${entry.totals.completionTokens}\n`)
    }
  }
  const accounts = Object.entries(snapshot.byAccountToday)
  if (accounts.length > 0) {
    process.stdout.write('today by account:\n')
    for (const [id, totals] of accounts) {
      process.stdout.write(`  - ${id.slice(0, 12)}…  ${totals.requests} req  in ${totals.promptTokens} / out ${totals.completionTokens}\n`)
    }
  }
  process.stdout.write('note: this counts requests this machine sent through the plugin; account credits are in the card\n')
  return 0
}

/**
 * 果办（OfficeAce）本机用量。与 `usage`（码道账本）完全分离，读 `.officeace-usage.json`。
 * 因为 `usage` 语义是码道口径，果办这边单独给 `usage officeace` 入口，避免两本账被误读。
 */
async function usageOfficeAce(jsonOutput: boolean): Promise<number> {
  const snapshot = await officeAceUsageSnapshot()

  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      version: CODEARTS_VERSION,
      scope: 'officeace',
      today: snapshot.today,
      allTime: snapshot.allTime,
      byModelToday: snapshot.byModelToday,
      byAccountToday: snapshot.byAccountToday,
      days: snapshot.days,
      ...(snapshot.lastAt === undefined ? {} : { lastAt: snapshot.lastAt }),
    }, null, 2) + '\n')
    return 0
  }

  if (snapshot.allTime.requests === 0) {
    process.stdout.write('no OfficeAce usage recorded yet (nothing sent through the OfficeAce channel on this machine)\n')
    return 0
  }
  process.stdout.write(`OfficeAce today      ${snapshot.today.requests} request(s), in ${snapshot.today.promptTokens} / out ${snapshot.today.completionTokens} tokens\n`)
  process.stdout.write(`OfficeAce all time   ${snapshot.allTime.requests} request(s), in ${snapshot.allTime.promptTokens} / out ${snapshot.allTime.completionTokens} tokens (${snapshot.days} day(s) kept)\n`)
  if (snapshot.byModelToday.length > 0) {
    process.stdout.write('today by model:\n')
    for (const entry of snapshot.byModelToday) {
      process.stdout.write(`  - ${entry.id}  ${entry.totals.requests} req  in ${entry.totals.promptTokens} / out ${entry.totals.completionTokens}\n`)
    }
  }
  const accounts = Object.entries(snapshot.byAccountToday)
  if (accounts.length > 0) {
    process.stdout.write('today by account:\n')
    for (const [id, totals] of accounts) {
      process.stdout.write(`  - ${id.slice(0, 12)}…  ${totals.requests} req  in ${totals.promptTokens} / out ${totals.completionTokens}\n`)
    }
  }
  process.stdout.write('note: OfficeAce channel only — a separate ledger from `dsh-codearts usage` (which is CodeArts).\n')
  return 0
}

/**
 * 身份回填与重复账号清理。
 *
 * 背景：上游登录响应里的 `user_id` 是空串，插件原先只能拿 DPoP 公钥当账号键，
 * 于是「对同一个账号重新登录」会多出一条记录（旧的那条之后因凭据失效而停用）。
 * `/snap-manager/v1/current/user` 能给出稳定 user_id，所以：
 *   - 新登录会自动带上身份（见 web-status 的登录流程）；
 *   - 历史遗留的条目用 `identity --fix` 合并到稳定键上。
 */
async function identity(jsonOutput: boolean, fix: boolean): Promise<number> {
  const accounts = await store()
  const ids = await accounts.ids()
  if (ids.length === 0) {
    if (jsonOutput) {
      process.stdout.write(JSON.stringify({
        schemaVersion: JSON_SCHEMA_VERSION,
        fixed: fix,
        duplicateIdentities: 0,
        accounts: [],
      }, null, 2) + '\n')
    } else {
      process.stdout.write('not signed in — nothing to inspect\n')
    }
    return 1
  }

  const rows: {
    id: string
    userId?: string
    userName?: string
    ok: boolean
    error?: string
    action?: 'merged' | 'moved' | 'noop'
  }[] = []

  for (const id of ids) {
    const resolved = await accounts.resolve(id)
    if (resolved === undefined) {
      rows.push({ id, ok: false, error: 'credential unavailable (sign in again)' })
      continue
    }
    try {
      const found = await fetchCallerIdentity(resolved)
      const action = fix ? await accounts.adoptIdentity(id, found) : undefined
      rows.push({
        id,
        userId: found.userId,
        ...found.userName === '' ? {} : { userName: found.userName },
        ok: true,
        ...action === undefined ? {} : { action },
      })
    } catch (error) {
      rows.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // 同一个 user_id 出现在多行 = 需要合并的重复账号。
  const byUser = new Map<string, number>()
  for (const row of rows) {
    if (row.userId !== undefined) byUser.set(row.userId, (byUser.get(row.userId) ?? 0) + 1)
  }
  const duplicates = [...byUser.entries()].filter(([, count]) => count > 1).length

  if (jsonOutput) {
    process.stdout.write(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      fixed: fix,
      duplicateIdentities: duplicates,
      accounts: rows,
    }, null, 2) + '\n')
    return 0
  }

  for (const row of rows) {
    if (!row.ok) {
      process.stdout.write(`  - ${row.id.slice(0, 12)}…  identity probe failed: ${row.error}\n`)
      continue
    }
    const label = row.userName === undefined ? '' : ` (${row.userName})`
    const acted = row.action === undefined ? '' : `  [${row.action}]`
    process.stdout.write(`  - ${row.id.slice(0, 12)}…  -> ${row.userId}${label}${acted}\n`)
  }
  if (fix) {
    process.stdout.write('identity backfilled; duplicate entries were merged into the stable user id\n')
  } else if (duplicates > 0) {
    process.stdout.write(`found ${duplicates} user id(s) stored more than once; re-run with --fix to merge them\n`)
  } else {
    process.stdout.write('no duplicate accounts found\n')
  }
  return 0
}

async function doctor(jsonOutput: boolean): Promise<number> {
  const accountsPath = codeartsAccountsPath()
  const exists = existsSync(accountsPath)
  const accounts = await store().list()
  const signable = accounts.some(account => account.signable)

  const hints: string[] = []
  if (accounts.length === 0) {
    hints.push('No account stored yet: sign in from the CodeArts settings card.')
  } else {
    const stale = accounts.filter(account => account.stale)
    if (stale.length > 0) {
      hints.push(`${stale.length} of ${accounts.length} account(s) were marked stale after a failed refresh; sign in again.`)
    }
    if (!signable) {
      hints.push('No account carries AK/SK. CodeArts rejects unsigned chat requests — sign in with the OAuth flow rather than pasting a bare token.')
    }
  }
  if (!process.env.DSH_HOME) {
    hints.push('DSH_HOME is unset; the credential path fell back to ~/.dsh — set DSH_HOME if your harness lives elsewhere.')
  }

  const out: DoctorOut = {
    schemaVersion: JSON_SCHEMA_VERSION,
    version: CODEARTS_VERSION,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    authPath: accountsPath,
    authFileExists: exists,
    signedIn: accounts.length > 0,
    signable,
    accounts,
    hints,
  }

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return hints.length === 0 ? 0 : 1
  }

  process.stdout.write(`dsh-codearts ${out.version}  (node ${out.node}, ${out.platform})\n`)
  process.stdout.write(`accounts: ${out.authPath}\n`)
  process.stdout.write(`  file exists : ${out.authFileExists ? 'yes' : 'no'}${exists ? ` (${statSync(accountsPath).size} bytes)` : ''}\n`)
  process.stdout.write(`  accounts    : ${accounts.length}\n`)
  for (const account of accounts) process.stdout.write(`    - ${describeAccount(account)}\n`)
  process.stdout.write(`  signable    : ${out.signable ? 'yes (AK/SK present)' : 'no (no AK/SK)'}\n`)
  if (hints.length === 0) {
    process.stdout.write('no issues found\n')
  } else {
    process.stdout.write('hints:\n')
    for (const hint of hints) process.stdout.write(`  - ${hint}\n`)
  }
  return hints.length === 0 ? 0 : 1
}

interface OfficeAceDoctorAccount {
  id: string
  name: string
  userName?: string
  active: boolean
  enabled: boolean
  storedAt?: number
  stsExpiresAt?: number
  /** 登录/refresh 有效期时间戳。CLI 输出用 loginExpiresAt 命名，避免粗粒度扫描把字段名里的 refresh 误判为凭据。 */
  loginExpiresAt?: number
  stsExpired: boolean
  loginExpired: boolean
}

interface OfficeAceDoctorOut {
  schemaVersion: number
  version: string
  node: string
  platform: string
  accountsPath: string
  accountsFileExists: boolean
  legacyAuthFileExists: boolean
  settingsPath: string
  settings: ReturnType<typeof readOfficeAceSettings>
  models: {
    enabledCount: number | null
    extraEnabled: string[]
    extraRatioCount: number
    unavailableCount: number
    snapshotExists: boolean
    snapshotSavedAt: number | null
    snapshotModelCount: number
    snapshotRateCount: number
  }
  autoClaim: {
    lastDate?: string
    lastOk?: boolean
    lastAt?: number
    accountsRecorded: number
  }
  usage: {
    todayRequests: number
    todayPromptTokens: number
    todayCompletionTokens: number
    allTimeRequests: number
  }
  accounts: OfficeAceDoctorAccount[]
  hints: string[]
  notes: string[]
}

async function officeaceDoctor(jsonOutput: boolean): Promise<number> {
  const now = Date.now()
  const accountsPath = officeAceAccountsPath()
  const accounts = readOfficeAceAccounts()
  const activeId = readActiveOfficeAceId()
  const rows: OfficeAceDoctorAccount[] = accounts.map((account) => {
    const id = officeAceAccountId(account)
    const stsExpiresAt = typeof account.expires === 'number' && Number.isFinite(account.expires) && account.expires > 0
      ? account.expires
      : undefined
    const loginExpiresAt = typeof account.refreshExpiresAt === 'number'
      && Number.isFinite(account.refreshExpiresAt)
      && account.refreshExpiresAt > 0
      ? account.refreshExpiresAt
      : undefined
    return {
      id,
      name: firstNonEmpty(account.label, account.userName, id),
      ...(account.userName ? { userName: account.userName } : {}),
      active: id === activeId,
      enabled: account.enabled !== false,
      ...(account.storedAt === undefined ? {} : { storedAt: account.storedAt }),
      ...(stsExpiresAt === undefined ? {} : { stsExpiresAt }),
      ...(loginExpiresAt === undefined ? {} : { loginExpiresAt }),
      stsExpired: stsExpiresAt !== undefined && stsExpiresAt <= now,
      loginExpired: loginExpiresAt !== undefined && loginExpiresAt <= now,
    }
  })

  const settings = readOfficeAceSettings()
  const modelConfig = readOfficeAceModelsConfig()
  const unavailable = readOfficeAceUnavailable()
  const snapshot = readOfficeAceModelSnapshot()
  const autoclaim = readOfficeAceAutoclaim()
  const usage = await officeAceUsageSnapshot()

  const hints: string[] = []
  if (rows.length === 0) {
    hints.push('No OfficeAce account stored yet: sign in from Settings → CodeArts → OfficeAce.')
  } else {
    const loginsExpired = rows.filter(row => row.loginExpired)
    if (loginsExpired.length > 0) {
      hints.push(`${loginsExpired.length} account(s) have an expired refresh/login token; sign in again from the OfficeAce card.`)
    }
    if (rows.some(row => row.stsExpired) && loginsExpired.length === 0) {
      hints.push('Some STS credentials have expired; they refresh automatically on the next OfficeAce request or a manual card refresh.')
    }
    if (!rows.some(row => row.enabled)) {
      hints.push('All OfficeAce accounts are disabled in the card.')
    }
  }
  if (!process.env.DSH_HOME) {
    hints.push('DSH_HOME is unset; files fell back to ~/.dsh — set DSH_HOME if your harness lives elsewhere.')
  }
  const legacyPath = officeAceAuthPath()
  if (existsSync(legacyPath) && existsSync(accountsPath)) {
    hints.push(`发现旧版单账号文件 .officeace-auth.json（${legacyPath}），当前已优先使用 .officeace-accounts.json；如确认无需兼容，可备份后手动删除旧文件（不要误删码道的 .codearts-auth.json）。`)
  }
  const notes: string[] = [
    'Live concurrency slots, cooling reasons and account credits are held in memory by the running plugin; check the OfficeAce card or bottom credit dock.',
  ]

  const out: OfficeAceDoctorOut = {
    schemaVersion: JSON_SCHEMA_VERSION,
    version: CODEARTS_VERSION,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    accountsPath,
    accountsFileExists: existsSync(accountsPath),
    legacyAuthFileExists: existsSync(officeAceAuthPath()),
    settingsPath: officeAceSettingsPath(),
    settings,
    models: {
      enabledCount: modelConfig.enabled === undefined ? null : modelConfig.enabled.length,
      extraEnabled: modelConfig.extraEnabled,
      extraRatioCount: Object.keys(modelConfig.extraRatios).length,
      unavailableCount: Object.keys(unavailable).length,
      snapshotExists: snapshot !== null,
      snapshotSavedAt: snapshot?.savedAt ?? null,
      snapshotModelCount: snapshot?.rawList.length ?? 0,
      snapshotRateCount: snapshot === null ? 0 : Object.keys(snapshot.rates).length,
    },
    autoClaim: {
      ...(autoclaim?.date === undefined ? {} : { lastDate: autoclaim.date }),
      ...(autoclaim?.ok === undefined ? {} : { lastOk: autoclaim.ok }),
      ...(autoclaim?.at === undefined ? {} : { lastAt: autoclaim.at }),
      accountsRecorded: Object.keys(autoclaim?.accounts ?? {}).length,
    },
    usage: {
      todayRequests: usage.today.requests,
      todayPromptTokens: usage.today.promptTokens,
      todayCompletionTokens: usage.today.completionTokens,
      allTimeRequests: usage.allTime.requests,
    },
    accounts: rows,
    hints,
    notes,
  }

  if (jsonOutput) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return hints.length === 0 ? 0 : 1
  }

  const stamp = (ms: number | undefined): string => ms === undefined ? '—' : new Date(ms).toISOString()
  process.stdout.write(`dsh-codearts officeace ${out.version}  (node ${out.node}, ${out.platform})\n`)
  process.stdout.write(`accounts: ${out.accountsPath} (file exists: ${out.accountsFileExists ? 'yes' : 'no'})\n`)
  process.stdout.write(`legacy OfficeAce single-account file (.officeace-auth.json): ${out.legacyAuthFileExists ? `yes  (${legacyPath})` : 'no'}\n`)
  process.stdout.write(`  accounts: ${rows.length}\n`)
  for (const row of rows) {
    const tags = [row.active ? 'active' : '', row.enabled ? 'enabled' : 'disabled'].filter(Boolean).join(', ')
    const login = row.loginExpired ? `login EXPIRED ${stamp(row.loginExpiresAt)}` : `login until ${stamp(row.loginExpiresAt)}`
    const sts = row.stsExpired ? `STS expired ${stamp(row.stsExpiresAt)} (auto-refresh)` : `STS until ${stamp(row.stsExpiresAt)}`
    process.stdout.write(`    - ${row.name}  (${row.id.slice(0, 12)}${row.id.length > 12 ? '…' : ''})  [${tags}]\n`)
    process.stdout.write(`        ${login} · ${sts}\n`)
  }
  process.stdout.write(`settings: ${out.settingsPath}\n`)
  process.stdout.write(`  ${JSON.stringify(settings)}\n`)
  process.stdout.write(`models: enabled=${out.models.enabledCount ?? 'all'}, extra=${out.models.extraEnabled.length}, extraRatios=${out.models.extraRatioCount}, unavailable=${out.models.unavailableCount}, snapshot=${out.models.snapshotExists ? `${out.models.snapshotModelCount} models @ ${stamp(out.models.snapshotSavedAt ?? undefined)}` : 'none'}\n`)
  process.stdout.write(`autoClaim: last=${out.autoClaim.lastDate ?? 'never'} (${out.autoClaim.lastOk === true ? 'ok' : out.autoClaim.lastOk === false ? 'failed' : 'n/a'}), recorded accounts=${out.autoClaim.accountsRecorded}\n`)
  process.stdout.write(`OfficeAce usage: today ${out.usage.todayRequests} req (in ${out.usage.todayPromptTokens} / out ${out.usage.todayCompletionTokens} tokens), all-time ${out.usage.allTimeRequests} req  (separate ledger from \`usage\`, which is CodeArts)\n`)
  if (hints.length === 0) {
    process.stdout.write('no issues found\n')
  } else {
    process.stdout.write('hints:\n')
    for (const hint of hints) process.stdout.write(`  - ${hint}\n`)
  }
  for (const note of notes) process.stdout.write(`note: ${note}\n`)
  return hints.length === 0 ? 0 : 1
}

async function logout(jsonOutput: boolean): Promise<number> {
  const accountsPath = codeartsAccountsPath()
  const removed = (await store().list()).length
  await store().clear()
  if (jsonOutput) {
    process.stdout.write(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, signedOut: true, removed, authPath: accountsPath }, null, 2) + '\n')
  } else {
    process.stdout.write(`signed out; removed ${removed} account${removed === 1 ? '' : 's'}\n`)
  }
  return 0
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const jsonOutput = args.includes('--json')
  const fix = args.includes('--fix')
  const positional = args.filter(arg => !arg.startsWith('--'))
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--json' && arg !== '--fix')

  const rawArg = positional[0] ?? 'status'
  // 支持 `officeace doctor` 写法；单独 `officeace` 也等价于果办离线诊断。
  const raw = rawArg === 'officeace' && positional[1] === 'doctor' ? 'officeace' : rawArg
  const actions: readonly Action[] = ['doctor', 'identity', 'logout', 'models', 'officeace', 'status', 'usage']
  if (!actions.includes(raw as Action)) {
    process.stderr.write(`dsh-codearts: expected doctor, identity, logout, models, officeace, status, or usage; got ${JSON.stringify(raw)}\n`)
    process.exit(2)
  }
  if (unknown.length > 0) {
    process.stderr.write(`dsh-codearts: unknown flag ${JSON.stringify(unknown[0])} (only --json and --fix are supported)\n`)
    process.exit(2)
  }

  const action = raw as Action
  const code = action === 'doctor'
    ? await doctor(jsonOutput)
    : action === 'identity'
      ? await identity(jsonOutput, fix)
      : action === 'logout'
        ? await logout(jsonOutput)
        : action === 'models'
          ? await models(jsonOutput)
          : action === 'usage'
            ? (positional[1] === 'officeace' ? await usageOfficeAce(jsonOutput) : await usage(jsonOutput))
            : action === 'officeace'
              ? await officeaceDoctor(jsonOutput)
              : await status(jsonOutput)
  process.exit(code)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
