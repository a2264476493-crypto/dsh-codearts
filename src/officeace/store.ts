/**
 * OfficeAce 账号本地落盘（多账号版）。
 *
 * 文件：`$DSH_HOME/.officeace-accounts.json` = `{ accounts: OfficeAceAccount[], active?: id }`。
 * 兼容旧版单账号 `.officeace-auth.json`：新文件不存在时，自动把它当作唯一账号读入。
 *
 * 账号身份用 `uid`（缺省退回 baseUrl）。与码道的 `.codearts-accounts.json` 完全分离。
 *
 * @module dsh-codearts/officeace/store
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OfficeAceAccount } from './protocol.ts'

function home(): string {
  return process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
}

export function officeAceAuthPath(): string {
  return join(home(), '.officeace-auth.json')
}
export function officeAceAccountsPath(): string {
  return join(home(), '.officeace-accounts.json')
}
export function officeAceModelsPath(): string {
  return join(home(), '.officeace-models.json')
}
export function officeAceAutoclaimPath(): string {
  return join(home(), '.officeace-autoclaim.json')
}
export function officeAceSettingsPath(): string {
  return join(home(), '.officeace-settings.json')
}

interface AccountsFile {
  accounts: OfficeAceAccount[]
  active?: string
}

export function officeAceAccountId(a: OfficeAceAccount): string {
  return a.uid && a.uid.length > 0 ? a.uid : a.baseUrl || 'officeace'
}

function load(): AccountsFile {
  try {
    const parsed = JSON.parse(readFileSync(officeAceAccountsPath(), 'utf8')) as AccountsFile
    if (parsed && Array.isArray(parsed.accounts)) {
      return { accounts: parsed.accounts, active: typeof parsed.active === 'string' ? parsed.active : undefined }
    }
  } catch {
    /* fall through to migration */
  }
  try {
    const single = JSON.parse(readFileSync(officeAceAuthPath(), 'utf8')) as OfficeAceAccount
    if (single && typeof single === 'object' && (single.uid || single.baseUrl || single.refresh)) {
      return { accounts: [single], active: officeAceAccountId(single) }
    }
  } catch {
    /* no single file either */
  }
  return { accounts: [] }
}

function save(state: AccountsFile): void {
  writeFileSync(officeAceAccountsPath(), JSON.stringify(state, null, 2), { mode: 0o600 })
}

export function readOfficeAceAccounts(): OfficeAceAccount[] {
  return load().accounts
}

export function readActiveOfficeAceId(): string | undefined {
  const s = load()
  if (s.active !== undefined && s.accounts.some((a) => officeAceAccountId(a) === s.active)) return s.active
  return s.accounts[0] ? officeAceAccountId(s.accounts[0]) : undefined
}

/** 当前生效账号（active，缺省第一个）。 */
export function readOfficeAceAccount(): OfficeAceAccount | undefined {
  const s = load()
  const id = readActiveOfficeAceId()
  return s.accounts.find((a) => officeAceAccountId(a) === id)
}

export function hasOfficeAceAccount(): boolean {
  return load().accounts.length > 0
}

/**
 * 新增或按 uid 更新一个账号。
 * 默认设为 active（保持旧调用方语义）；`{ activate: false }` 用于后台刷新 STS 或重新登录非当前账号，
 * 避免静默改掉用户正在用的号。更新已有账号时保留未显式给出的 enabled / label。
 */
export function writeOfficeAceAccount(account: OfficeAceAccount, options: { activate?: boolean } = {}): void {
  const s = load()
  const id = officeAceAccountId(account)
  const idx = s.accounts.findIndex((a) => officeAceAccountId(a) === id)
  const prev = idx >= 0 ? s.accounts[idx] : undefined
  const merged: OfficeAceAccount = {
    ...account,
    enabled: account.enabled ?? prev?.enabled,
    ...account.label === undefined && prev?.label !== undefined ? { label: prev.label } : {},
    storedAt: account.storedAt ?? prev?.storedAt ?? Date.now(),
  }
  if (idx >= 0) s.accounts[idx] = merged
  else s.accounts.push(merged)
  if (options.activate !== false || s.active === undefined) s.active = id
  save(s)
}

export function setActiveOfficeAceAccount(id: string): boolean {
  const s = load()
  if (!s.accounts.some((a) => officeAceAccountId(a) === id)) return false
  s.active = id
  save(s)
  return true
}

export function setOfficeAceAccountEnabled(id: string, enabled: boolean): boolean {
  return updateOfficeAceAccountMeta(id, { enabled })
}

export function updateOfficeAceAccountMeta(id: string, patch: { enabled?: boolean; label?: string }): boolean {
  const s = load()
  const acct = s.accounts.find((a) => officeAceAccountId(a) === id)
  if (acct === undefined) return false
  if (typeof patch.enabled === 'boolean') acct.enabled = patch.enabled
  if (typeof patch.label === 'string') acct.label = patch.label.trim() || undefined
  save(s)
  return true
}

export function removeOfficeAceAccount(id: string): boolean {
  const s = load()
  const before = s.accounts.length
  s.accounts = s.accounts.filter((a) => officeAceAccountId(a) !== id)
  if (s.accounts.length === before) return false
  if (s.active === id) s.active = s.accounts[0] ? officeAceAccountId(s.accounts[0]) : undefined
  save(s)
  return true
}

/** 已启用模型白名单；undefined/空 = 全部启用（与码道 enabledModels 语义一致）。 */
export function readOfficeAceEnabledModels(): string[] | undefined {
  try {
    const parsed = JSON.parse(readFileSync(officeAceModelsPath(), 'utf8')) as { enabled?: unknown }
    return Array.isArray(parsed?.enabled) ? (parsed.enabled.filter((x) => typeof x === 'string') as string[]) : undefined
  } catch {
    return undefined
  }
}

export function writeOfficeAceEnabledModels(ids: string[]): void {
  writeFileSync(officeAceModelsPath(), JSON.stringify({ enabled: ids }, null, 2), { mode: 0o600 })
}

export function officeAceUnavailablePath(): string {
  return join(home(), '.officeace-unavailable.json')
}

export interface OfficeAceUnavailableEntry {
  id: string
  reason: string
  at: number
}
export type OfficeAceUnavailableMap = Record<string, OfficeAceUnavailableEntry>

/** 实测确认 404/401 的不可用型号黑名单（按小写 id 索引，持久化落盘，重启仍生效）。 */
export function readOfficeAceUnavailable(): OfficeAceUnavailableMap {
  try {
    const parsed = JSON.parse(readFileSync(officeAceUnavailablePath(), 'utf8')) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: OfficeAceUnavailableMap = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== null && typeof value === 'object' && typeof (value as OfficeAceUnavailableEntry).id === 'string') {
        const entry = value as OfficeAceUnavailableEntry
        out[key.trim().toLowerCase()] = {
          id: entry.id,
          reason: typeof entry.reason === 'string' ? entry.reason : '',
          at: typeof entry.at === 'number' ? entry.at : 0,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeOfficeAceUnavailable(map: OfficeAceUnavailableMap): void {
  writeFileSync(officeAceUnavailablePath(), JSON.stringify(map, null, 2), { mode: 0o600 })
}

export function markOfficeAceUnavailable(entries: ReadonlyArray<{ id: string; reason?: string }>): OfficeAceUnavailableMap {
  const map = readOfficeAceUnavailable()
  const now = Date.now()
  for (const entry of entries) {
    const id = entry.id.trim()
    if (id === '') continue
    map[id.toLowerCase()] = { id, reason: (entry.reason ?? '').slice(0, 300), at: now }
  }
  writeOfficeAceUnavailable(map)
  return map
}

export function forgetOfficeAceUnavailable(id: string): void {
  const key = id.trim().toLowerCase()
  const map = readOfficeAceUnavailable()
  if (!(key in map)) return
  delete map[key]
  writeOfficeAceUnavailable(map)
}

export function clearOfficeAceUnavailable(): void {
  writeOfficeAceUnavailable({})
}

/** 是否已存在某账号（用于去重提示等）。 */
export function officeAceHasId(id: string): boolean {
  return load().accounts.some((a) => officeAceAccountId(a) === id)
}

/** 旧单账号文件是否存在（迁移/兼容判断用）。 */
export function legacySingleAuthExists(): boolean {
  try {
    return existsSync(officeAceAuthPath())
  } catch {
    return false
  }
}

export interface OfficeAceAutoclaim {
  date?: string
  ok?: boolean
  at?: number
  message?: string
  /** 逐账号最近一次签到结果（多账号下互不覆盖）。 */
  accounts?: Record<string, { date: string; ok: boolean; at: number; message?: string }>
}

export function readOfficeAceAutoclaim(): OfficeAceAutoclaim | undefined {
  try {
    return JSON.parse(readFileSync(officeAceAutoclaimPath(), 'utf8')) as OfficeAceAutoclaim
  } catch {
    return undefined
  }
}

export function writeOfficeAceAutoclaim(value: OfficeAceAutoclaim): void {
  try {
    writeFileSync(officeAceAutoclaimPath(), JSON.stringify(value, null, 2), { mode: 0o600 })
  } catch {
    /* ignore */
  }
}

/** 记下一个账号今天的签到结果，同时更新顶层 lastAutoClaim（兼容旧读取方）。 */
export function recordOfficeAceClaim(accountId: string, entry: { date: string; ok: boolean; at: number; message?: string }): void {
  const prev = readOfficeAceAutoclaim() ?? {}
  writeOfficeAceAutoclaim({
    date: entry.date,
    ok: entry.ok,
    at: entry.at,
    ...entry.message === undefined ? {} : { message: entry.message },
    accounts: { ...(prev.accounts ?? {}), [accountId]: entry },
  })
}

export interface OfficeAceSettings {
  showDock?: boolean
  /** 对话底栏「模型 / 倍率」段开关（默认开，与码道 modelDetail 一致）。 */
  modelDetail?: boolean
  /** 每日自动签到开关（默认关闭，与码道一致；显示页可开）。 */
  autoClaim?: boolean
  /** 按模型覆盖上下文窗口（上游标称大、实际装不下时手动压低）。 */
  contextWindowOverrides?: Record<string, number>
  /** 按模型覆盖最大输出 tokens。 */
  maxTokensOverrides?: Record<string, number>
}

function cleanNumberMap(raw: unknown, max: number): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max) {
      out[key] = Math.floor(value)
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

export function readOfficeAceSettings(): OfficeAceSettings {
  try {
    const raw = JSON.parse(readFileSync(officeAceSettingsPath(), 'utf8')) as OfficeAceSettings
    if (typeof raw !== 'object' || raw === null) return {}
    const out: OfficeAceSettings = {}
    if (typeof raw.showDock === 'boolean') out.showDock = raw.showDock
    if (typeof raw.modelDetail === 'boolean') out.modelDetail = raw.modelDetail
    if (typeof raw.autoClaim === 'boolean') out.autoClaim = raw.autoClaim
    const ctx = cleanNumberMap(raw.contextWindowOverrides, 100_000_000)
    if (ctx !== undefined) out.contextWindowOverrides = ctx
    const maxOut = cleanNumberMap(raw.maxTokensOverrides, 10_000_000)
    if (maxOut !== undefined) out.maxTokensOverrides = maxOut
    return out
  } catch {
    return {}
  }
}

export function writeOfficeAceSettings(patch: OfficeAceSettings): OfficeAceSettings {
  const next: OfficeAceSettings = { ...readOfficeAceSettings(), ...patch }
  // null 语义不允许写入 JSON（避免覆盖残留），用 undefined 删键。
  if ('contextWindowOverrides' in patch && cleanNumberMap(patch.contextWindowOverrides, 100_000_000) === undefined) {
    delete next.contextWindowOverrides
  }
  if ('maxTokensOverrides' in patch && cleanNumberMap(patch.maxTokensOverrides, 10_000_000) === undefined) {
    delete next.maxTokensOverrides
  }
  try {
    writeFileSync(officeAceSettingsPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch {
    /* ignore */
  }
  return readOfficeAceSettings()
}

export function setOfficeAceContextWindowOverride(modelId: string, window: number | null): OfficeAceSettings {
  const map: Record<string, number> = { ...(readOfficeAceSettings().contextWindowOverrides ?? {}) }
  if (window === null) delete map[modelId]
  else map[modelId] = Math.floor(window)
  return writeOfficeAceSettings({ contextWindowOverrides: map })
}

export function setOfficeAceMaxTokensOverride(modelId: string, tokens: number | null): OfficeAceSettings {
  const map: Record<string, number> = { ...(readOfficeAceSettings().maxTokensOverrides ?? {}) }
  if (tokens === null) delete map[modelId]
  else map[modelId] = Math.floor(tokens)
  return writeOfficeAceSettings({ maxTokensOverrides: map })
}
