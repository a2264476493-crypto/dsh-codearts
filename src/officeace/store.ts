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

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OfficeAceAccount } from './protocol.ts'
import type { OfficeAceRateRule } from './rates.ts'
import type { GatewayModel } from './upstream.ts'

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

interface OfficeAceModelsFile {
  enabled?: unknown
  extraEnabled?: unknown
  extraRatios?: unknown
  [key: string]: unknown
}

export interface OfficeAceModelsConfig {
  /** 官方费率主模型启用名单；undefined/空 = 全部启用（与码道 enabledModels 语义一致）。 */
  enabled: string[] | undefined
  /** 用户勾选出现在外层模型选择器中的「网关额外型号」id 列表，默认空（不显示额外型号）。 */
  extraEnabled: string[]
  /** 额外型号的用户自定义倍率（小写 id -> 系数）；仅在该型号没有官方费率时兜底，官方一旦公布立即让位。 */
  extraRatios: Record<string, number>
}

function readModelsFile(): OfficeAceModelsFile {
  try {
    const parsed = JSON.parse(readFileSync(officeAceModelsPath(), 'utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as OfficeAceModelsFile) : {}
  } catch {
    return {}
  }
}

function writeModelsFile(next: OfficeAceModelsFile): void {
  writeFileSync(officeAceModelsPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
}

function sanitizeExtraRatios(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().toLowerCase()
    const num = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    if (key !== '' && Number.isFinite(num) && num > 0 && num <= 100) out[key] = num
  }
  return out
}

/** 已启用主模型白名单；undefined/空 = 全部启用（与码道 enabledModels 语义一致）。 */
export function readOfficeAceEnabledModels(): string[] | undefined {
  return readOfficeAceModelsConfig().enabled
}

export function writeOfficeAceEnabledModels(ids: string[]): void {
  // 合并写入，保留 extraEnabled / extraRatios，避免保存主模型勾选时冲掉额外型号设置。
  writeModelsFile({ ...readModelsFile(), enabled: ids })
}

export function readOfficeAceModelsConfig(): OfficeAceModelsConfig {
  const raw = readModelsFile()
  return {
    enabled: Array.isArray(raw.enabled) ? (raw.enabled.filter((x) => typeof x === 'string') as string[]) : undefined,
    extraEnabled: Array.isArray(raw.extraEnabled) ? (raw.extraEnabled.filter((x): x is string => typeof x === 'string') as string[]) : [],
    extraRatios: sanitizeExtraRatios(raw.extraRatios),
  }
}

/** 写入额外型号的勾选状态与自定义倍率；保留主模型 `enabled` 不变。 */
export function writeOfficeAceExtraSelection(extraEnabled: readonly string[], extraRatios: Record<string, number>): void {
  const cleanIds = Array.from(new Set(extraEnabled.map((x) => x.trim()).filter(Boolean)))
  writeModelsFile({ ...readModelsFile(), extraEnabled: cleanIds, extraRatios: sanitizeExtraRatios(extraRatios) })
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

/** 刷新黑名单条目的复测时间戳（后台自动复测失败后续约，下一轮换别的型号）。 */
export function touchOfficeAceUnavailable(id: string): void {
  const key = id.trim().toLowerCase()
  const map = readOfficeAceUnavailable()
  const entry = map[key]
  if (entry === undefined) return
  map[key] = { ...entry, at: Date.now() }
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
  /** 本地默认每账号保护并发上限（1–128，缺省 4；上游实测 100 路并发流可全放行，非上游硬限制）。 */
  maxConcurrentPerAccount?: number
  /** 按账号 id 覆盖并发上限（账号卡步进器写入，立即生效）。 */
  maxConcurrentOverrides?: Record<string, number>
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
    if (typeof raw.maxConcurrentPerAccount === 'number' && Number.isInteger(raw.maxConcurrentPerAccount)
      && raw.maxConcurrentPerAccount >= 1 && raw.maxConcurrentPerAccount <= 128) {
      out.maxConcurrentPerAccount = raw.maxConcurrentPerAccount
    }
    const concCaps = cleanNumberMap(raw.maxConcurrentOverrides, 128)
    if (concCaps !== undefined) out.maxConcurrentOverrides = concCaps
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
  if ('maxConcurrentOverrides' in patch && cleanNumberMap(patch.maxConcurrentOverrides, 128) === undefined) {
    delete next.maxConcurrentOverrides
  }
  try {
    writeFileSync(officeAceSettingsPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  } catch {
    /* ignore */
  }
  return readOfficeAceSettings()
}

function normalizeOverrideKeys(map: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(map)) {
    const key = k.trim().toLowerCase()
    if (key !== '') out[key] = v
  }
  return out
}

export function setOfficeAceContextWindowOverride(modelId: string, window: number | null): OfficeAceSettings {
  const key = modelId.trim().toLowerCase()
  const map: Record<string, number> = normalizeOverrideKeys({ ...(readOfficeAceSettings().contextWindowOverrides ?? {}) })
  if (window === null) delete map[key]
  else map[key] = Math.floor(window)
  return writeOfficeAceSettings({ contextWindowOverrides: map })
}

export function officeAceModelSnapshotPath(): string {
  return join(home(), '.officeace-model-snapshot.json')
}

export interface OfficeAceModelSnapshot {
  rawList: GatewayModel[]
  rates: Record<string, number>
  rules: Record<string, OfficeAceRateRule[]>
  savedAt: number
}

/** 读最近一次成功的模型清单+倍率+分时规则快照（开机/断网时立即恢复目录用）。 */
export function readOfficeAceModelSnapshot(): OfficeAceModelSnapshot | null {
  try {
    const p = officeAceModelSnapshotPath()
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<OfficeAceModelSnapshot>
    if (!Array.isArray(raw.rawList) || raw.rawList.length === 0) return null
    const rawList = raw.rawList.filter(
      (m): m is GatewayModel => Boolean(m && typeof m === 'object' && typeof (m as GatewayModel).id === 'string' && (m as GatewayModel).id.trim() !== ''),
    )
    if (rawList.length === 0) return null
    const rates: Record<string, number> = {}
    if (raw.rates && typeof raw.rates === 'object') {
      for (const [k, v] of Object.entries(raw.rates)) if (typeof v === 'number' && Number.isFinite(v)) rates[k] = v
    }
    const rules: Record<string, OfficeAceRateRule[]> = {}
    if (raw.rules && typeof raw.rules === 'object') {
      for (const [k, v] of Object.entries(raw.rules)) if (Array.isArray(v)) rules[k] = v
    }
    return { rawList, rates, rules, savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0 }
  } catch {
    return null
  }
}

/** 只在清单非空时原子写入快照，绝不把空列表写进缓存顶掉好数据。 */
export function writeOfficeAceModelSnapshot(snap: OfficeAceModelSnapshot): void {
  if (!Array.isArray(snap.rawList) || snap.rawList.length === 0) return
  try {
    const p = officeAceModelSnapshotPath()
    const tmp = `${p}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(snap), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, p)
  } catch {
    /* 快照写失败不影响当次使用 */
  }
}

/** 设置全局默认每账号并发上限（1–128，立即生效；账号单独覆盖仍优先于它）。 */
export function setOfficeAceDefaultMaxConcurrent(value: number): OfficeAceSettings {
  return writeOfficeAceSettings({ maxConcurrentPerAccount: Math.floor(value) })
}

export function setOfficeAceMaxConcurrent(accountId: string, value: number | null): OfficeAceSettings {
  const key = accountId.trim()
  const map: Record<string, number> = { ...(readOfficeAceSettings().maxConcurrentOverrides ?? {}) }
  if (value === null) delete map[key]
  else map[key] = Math.floor(value)
  return writeOfficeAceSettings({ maxConcurrentOverrides: map })
}

export function setOfficeAceMaxTokensOverride(modelId: string, tokens: number | null): OfficeAceSettings {
  const key = modelId.trim().toLowerCase()
  const map: Record<string, number> = normalizeOverrideKeys({ ...(readOfficeAceSettings().maxTokensOverrides ?? {}) })
  if (tokens === null) delete map[key]
  else map[key] = Math.floor(tokens)
  return writeOfficeAceSettings({ maxTokensOverrides: map })
}
