/**
 * OfficeAce 设置卡片与积分 Dock 用的同源 HTTP 路由（与码道 `/api/codearts/*` 并列，形状对齐）。
 *
 * 契约对齐点（方便前端直接复用码道组件与纯函数）：
 *  - `status` 返回 `status`、`accounts`、`creditsByAccount`（`{ id, credits?: {credits, welfare} }`）、
 *    `usage`（`CodeArtsWebUsage` 同形）、`dock`（`CodeArtsDockFlags` 同形）等；
 *  - 模型勾选/窗口/输出上限返回 `{ selection: { choices, restricted, writable } }`，
 *    与码道 `selectionOf` 完全一致（全选时 `enabledModels` 传 `[]` 表示不限制）；
 *  - 签到返回 `{ ok, claimed, state, amount, message, results? }`，复用码道 `claimText`。
 *
 * @module dsh-codearts/officeace/routes
 */

import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { stripModelSuffixes, type CodeArtsModelInfo } from '../catalog.ts'
import { selectionOf, type CodeArtsModelChoice, type CodeArtsModelSelection } from '../web-status.ts'
import type { UsageSnapshot } from '../usage.ts'
import {
  claimOfficeAceAccount,
  getOfficeAceCreditCache,
  type OfficeAceClaimOutcome,
  type OfficeAceCreditCache,
} from './credits.ts'
import { ensureFresh, startLogin } from './login.ts'
import type { OfficeAceAccount } from './protocol.ts'
import {
  clearOfficeAceUnavailable,
  forgetOfficeAceUnavailable,
  markOfficeAceUnavailable,
  officeAceAccountId,
  readActiveOfficeAceId,
  readOfficeAceAccount,
  readOfficeAceAccounts,
  readOfficeAceAutoclaim,
  readOfficeAceEnabledModels,
  readOfficeAceModelsConfig,
  readOfficeAceSettings,
  readOfficeAceUnavailable,
  removeOfficeAceAccount,
  setActiveOfficeAceAccount,
  setOfficeAceAccountEnabled,
  setOfficeAceContextWindowOverride,
  setOfficeAceDefaultMaxConcurrent,
  setOfficeAceMaxTokensOverride,
  setOfficeAceMaxConcurrent,
  updateOfficeAceAccountMeta,
  writeOfficeAceAccount,
  writeOfficeAceEnabledModels,
  writeOfficeAceExtraSelection,
  writeOfficeAceSettings,
} from './store.ts'
import { DEFAULT_OFFICEACE_MAX_CONCURRENT, MAX_OFFICEACE_CONCURRENT_CAP } from './concurrency.ts'
import { chatFetch } from './upstream.ts'
import { probeOfficeAceVisionOnce } from './vision-probe.ts'
import { officeAceUsageSnapshot, officeAceUsageTracker } from './usage.ts'

export const OFFICEACE_STATUS_PATH = '/api/officeace/status'
export const OFFICEACE_MODELS_PATH = '/api/officeace/models'
export const OFFICEACE_MODELS_SELECTION_PATH = '/api/officeace/models-selection'
export const OFFICEACE_ENABLED_MODELS_PATH = '/api/officeace/enabled-models'
export const OFFICEACE_REFRESH_MODELS_PATH = '/api/officeace/refresh-models'
export const OFFICEACE_TEST_MODEL_PATH = '/api/officeace/test-model'
export const OFFICEACE_CONTEXT_WINDOW_PATH = '/api/officeace/context-window'
export const OFFICEACE_MAX_TOKENS_PATH = '/api/officeace/max-tokens'
export const OFFICEACE_LOGIN_PATH = '/api/officeace/login'
export const OFFICEACE_LOGIN_STATUS_PATH = '/api/officeace/login-status'
export const OFFICEACE_CREDITS_PATH = '/api/officeace/credits'
export const OFFICEACE_CLAIM_PATH = '/api/officeace/claim'
export const OFFICEACE_ACCOUNTS_PATH = '/api/officeace/accounts'
export const OFFICEACE_DOCK_PATH = '/api/officeace/dock'
export const OFFICEACE_USAGE_PATH = '/api/officeace/usage'
export const OFFICEACE_UNAVAILABLE_MODELS_PATH = '/api/officeace/unavailable-models'
export const OFFICEACE_CONCURRENCY_PATH = '/api/officeace/concurrency'

export interface OfficeAceRoutesDeps {
  /** 外层目录（主模型 + 已启用额外型号）；兼容旧调用方。 */
  models?: () => readonly CodeArtsModelInfo[]
  /** 官方费率表主模型目录（不传时回退到 `models`）。 */
  mainModels?: () => readonly CodeArtsModelInfo[]
  /** 网关额外型号候选目录（含不在黑名单和黑名单内全部候选，倍率已按官方优先/自定义兜底算好）。 */
  extraModels?: () => readonly CodeArtsModelInfo[]
  setExtraSelection?: (ids: string[], ratios: Record<string, number>) => void
  refreshModels?: () => Promise<void>
  /** 本地立即应用目录覆盖（不重新拉上游）。 */
  refreshLocal?: () => void
  rates?: () => Readonly<Record<string, number>>
  getAccount?: () => OfficeAceAccount | undefined
  listAccounts?: () => readonly OfficeAceAccount[]
  saveAccount?: (account: OfficeAceAccount) => void
  enabledModels?: () => readonly string[] | undefined
  setEnabledModels?: (ids: string[]) => void
  creditsCache?: OfficeAceCreditCache
  usageSnapshot?: () => Promise<UsageSnapshot>
  activeConcurrency?: () => Record<string, number>
  /** 本地并发队列里正在等待槽位的请求数。 */
  waitingConcurrency?: () => number
  /** 正在冷却避让中的账号 id 列表。 */
  coolingConcurrency?: () => readonly string[]
  coolingConcurrencyDetails?: () => readonly { id: string; kind: string; remainingMs: number }[]
  claimOne?: (account: OfficeAceAccount, cache: OfficeAceCreditCache) => Promise<OfficeAceClaimOutcome>
  startLogin?: typeof startLogin
  logger?: { warn(...args: unknown[]): void }
}

interface LoginEntry {
  url: string
  at: number
  targetId?: string
  account?: OfficeAceAccount
  error?: string
  conflict?: boolean
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, { Allow: allow, 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: 'method_not_allowed' }))
}

function query(req: IncomingMessage, key: string): string {
  const u = new URL(req.url ?? '/', 'http://localhost')
  return (u.searchParams.get(key) ?? '').trim()
}

function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > limit) {
        reject(new Error('body too large'))
        req.destroy()
      }
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req)
  if (text.trim() === '') return {}
  const parsed = JSON.parse(text) as unknown
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

/** 同源校验：挡 CSRF 与 DNS-rebinding。 */
function sameOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host
  const origin = req.headers.origin
  if (host === undefined || origin === undefined) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

function accountDisplayName(a: OfficeAceAccount, id: string): string {
  return a.label && a.label.trim() !== '' ? a.label.trim() : a.userName && a.userName.trim() !== '' ? a.userName.trim() : `账号 ${id.slice(0, 8)}…`
}

function listOf(deps: OfficeAceRoutesDeps): OfficeAceAccount[] {
  if (deps.listAccounts !== undefined) return [...deps.listAccounts()]
  if (deps.getAccount !== undefined) {
    const one = deps.getAccount()
    return one === undefined ? [] : [one]
  }
  return readOfficeAceAccounts()
}

function accountRows(accounts: readonly OfficeAceAccount[], activeId: string | undefined) {
  return accounts.map((a) => {
    const id = officeAceAccountId(a)
    return {
      id,
      name: accountDisplayName(a, id),
      userName: a.userName ?? '',
      ...(a.label === undefined ? {} : { label: a.label }),
      active: id === activeId,
      enabled: a.enabled !== false,
      baseUrl: a.baseUrl || '',
      expiresAt: a.expires ?? 0,
      ...(typeof a.refreshExpiresAt === 'number' && Number.isFinite(a.refreshExpiresAt) ? { refreshExpiresAt: a.refreshExpiresAt } : {}),
      ...(a.storedAt === undefined ? {} : { storedAt: a.storedAt }),
    }
  })
}

/**
 * 判定是否为「模型本身不存在 / 无权限调用该模型」的确定性失败（404 或明确模型不可用文案）。
 * 429 限流、5xx 网关故障、超时一律不算，避免把慢模型/限流模型误踢出列表。
 */
export function isOfficeAceModelUnavailable(status: number, message: string): boolean {
  if (status === 429 || status >= 500 || status === 0) return false
  if (status === 404) return true
  return /does not exist|does not have access|ModelArts\.81009|model not found|invalid model|unknown model|not authorized for model/i.test(message)
    || (status === 401 && /model|ModelArts|permission/i.test(message))
}

function choiceList(deps: OfficeAceRoutesDeps): CodeArtsModelChoice[] {
  const rates = deps.rates?.() ?? {}
  const s = readOfficeAceSettings()
  const ctxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(s.contextWindowOverrides ?? {})) ctxOverrides[k.trim().toLowerCase()] = v
  const maxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(s.maxTokensOverrides ?? {})) maxOverrides[k.trim().toLowerCase()] = v
  return (deps.mainModels?.() ?? deps.models?.() ?? []).map((m) => {
    // 卡片里已用 nightDiscount 画 SVG 折扣标，剥掉目录名里给纯文字下拉准备的 🌿 与倍率尾巴。
    const cleanName = (stripModelSuffixes(m.name || m.id) || m.id).replace(/\s*🌿\s*$/, '').trim()
    const r = rates[m.id]
    const fromRate = typeof r === 'number' && Number.isFinite(r) ? `x${Number(r.toFixed(4)).toFixed(2)}` : undefined
    const ratioText = m.ratio ?? fromRate
    const ctxDiscovered = m.contextWindowDiscovered ?? m.contextWindow
    const maxDiscovered = m.maxTokensDiscovered ?? m.maxTokens
    const ctxOv = ctxOverrides[m.id.toLowerCase()]
    const maxOv = maxOverrides[m.id.toLowerCase()]
    return {
      id: m.id,
      name: cleanName,
      ...(ratioText === undefined ? {} : { ratio: ratioText }),
      ...(m.nightDiscount === true ? { nightDiscount: true } : {}),
      supportsImages: m.supportsImages === true,
      contextWindow: ctxOv ?? m.contextWindow,
      ...(ctxDiscovered === undefined ? {} : { contextWindowDiscovered: ctxDiscovered }),
      ...(ctxOv === undefined ? {} : { contextWindowOverride: ctxOv }),
      maxTokens: maxOv ?? m.maxTokens,
      ...(maxDiscovered === undefined ? {} : { maxTokensDiscovered: maxDiscovered }),
      ...(maxOv === undefined ? {} : { maxTokensOverride: maxOv }),
      enabled: true,
    }
  })
}

function selectionOfDeps(deps: OfficeAceRoutesDeps, enabled: readonly string[] | undefined): CodeArtsModelSelection {
  const enabledFn = deps.enabledModels ?? readOfficeAceEnabledModels
  const actualEnabled = enabled ?? enabledFn()
  const setEnabled = deps.setEnabledModels ?? writeOfficeAceEnabledModels
  const fullChoices = choiceList(deps)
  const sel = selectionOf(fullChoices, actualEnabled, setEnabled !== undefined)
  // 共享 selectionOf 会按固定字段重建 choice 对象（丢弃 nightDiscount）；这里在果办侧补回，不动码道共享函数。
  const leafIds = new Set(fullChoices.filter((c) => c.nightDiscount === true).map((c) => c.id))
  return { ...sel, choices: sel.choices.map((c) => (leafIds.has(c.id) ? { ...c, nightDiscount: true } : c)) }
}

export interface OfficeAceExtraChoiceRow {
  id: string
  name: string
  ratio?: string
  nightDiscount?: boolean
  contextWindow: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
  maxTokens: number
  maxTokensDiscovered?: number
  maxTokensOverride?: number
  supportsImages: boolean
  thinking?: { strengths: string[]; default?: string }
  /** 是否在不可用黑名单之外（false 表示实测无权限/模型不存在，禁止勾选）。 */
  available: boolean
  unavailableReason?: string
  /** 当前是否被用户勾选出现在外层模型选择器。 */
  enabled: boolean
  /** 当前倍率是否来自官方费率表（true 时官方值生效并覆盖任何自定义倍率）。 */
  officialRatio: boolean
  customRatio?: number
}

function sanitizeOfficeAceExtraRatios(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim().toLowerCase()
    const num = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    if (key !== '' && Number.isFinite(num) && num > 0 && num <= 100) out[key] = num
  }
  return out
}

/** 构造卡片「网关额外型号」分组数据（纯函数，便于单测与本地脚本直接调用）。 */
export function buildOfficeAceExtraSelectionPayload(
  models: readonly CodeArtsModelInfo[],
  extraEnabled: readonly string[],
  extraRatios: Readonly<Record<string, number>>,
  unavailable: Readonly<Record<string, { id: string; reason: string; at: number }>>,
  officialRates: Readonly<Record<string, number>>,
): { enabled: string[]; ratios: Record<string, number>; choices: OfficeAceExtraChoiceRow[] } {
  const officialLower = new Set(Object.keys(officialRates).map((k) => k.toLowerCase()))
  const extraSet = new Set(extraEnabled.map((x) => x.trim().toLowerCase()).filter(Boolean))
  const cleanRatios = sanitizeOfficeAceExtraRatios(extraRatios)
  const seen = new Set<string>()
  const choices: OfficeAceExtraChoiceRow[] = []
  for (const m of models) {
    const key = m.id.trim().toLowerCase()
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    const u = unavailable[key]
    const available = u === undefined
    const officialRatio = officialLower.has(key)
    const customRatio = cleanRatios[key]
    const cleanName = (stripModelSuffixes(m.name || m.id) || m.id).replace(/\s*🌿\s*$/, '').trim()
    choices.push({
      id: m.id,
      name: cleanName,
      ...(m.ratio === undefined ? {} : { ratio: m.ratio }),
      ...(m.nightDiscount === true ? { nightDiscount: true } : {}),
      contextWindow: m.contextWindow,
      ...(m.contextWindowDiscovered !== undefined ? { contextWindowDiscovered: m.contextWindowDiscovered } : {}),
      ...(m.contextWindowDiscovered !== undefined ? { contextWindowOverride: m.contextWindow } : {}),
      maxTokens: m.maxTokens,
      ...(m.maxTokensDiscovered !== undefined ? { maxTokensDiscovered: m.maxTokensDiscovered } : {}),
      ...(m.maxTokensDiscovered !== undefined ? { maxTokensOverride: m.maxTokens } : {}),
      supportsImages: m.supportsImages === true,
      ...(m.thinking?.strengths !== undefined && m.thinking.strengths.length > 0
        ? { thinking: { strengths: [...m.thinking.strengths], ...(m.thinking.default === undefined ? {} : { default: m.thinking.default }) } }
        : {}),
      available,
      ...(u === undefined ? {} : { unavailableReason: u.reason }),
      enabled: available && extraSet.has(key),
      officialRatio,
      ...(customRatio !== undefined ? { customRatio } : {}),
    })
  }
  return { enabled: [...extraEnabled], ratios: cleanRatios, choices }
}

function extraSelectionOfDeps(deps: OfficeAceRoutesDeps) {
  const cfg = readOfficeAceModelsConfig()
  return buildOfficeAceExtraSelectionPayload(
    deps.extraModels?.() ?? [],
    cfg.extraEnabled,
    cfg.extraRatios,
    readOfficeAceUnavailable(),
    deps.rates?.() ?? {},
  )
}

function dockFlagsFromSettings() {
  const s = readOfficeAceSettings()
  const credits = s.showDock !== false
  const modelDetail = s.modelDetail !== false
  const autoClaim = s.autoClaim === true
  return {
    dock: {
      credits,
      queue: false,
      sidebar: false,
      settingsEntry: true,
      modelDetail,
      autoClaim,
      keepAliveDaemon: false,
      queueWait: false,
    },
    showDock: credits,
    modelDetail,
    autoClaim,
  }
}

export function statusHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
    const accounts = listOf(deps)
    const current = (deps.getAccount ?? readOfficeAceAccount)()
    const preferredActiveId = current !== undefined ? officeAceAccountId(current) : undefined
    const activeAccount = accounts.find((a) => officeAceAccountId(a) === preferredActiveId) ?? accounts[0] ?? current
    const realActiveId = activeAccount !== undefined ? officeAceAccountId(activeAccount) : preferredActiveId
    const s = readOfficeAceSettings()
    const flags = dockFlagsFromSettings()
    const cache = deps.creditsCache ?? getOfficeAceCreditCache()
    const force = query(req, 'force') === '1'

    const creditStates = await Promise.all(accounts.map((a) => cache.get(a, { force })))
    const creditsByAccount = accounts.map((a, i) => {
      const state = creditStates[i]
      return state.phase === 'ok'
        ? { id: officeAceAccountId(a), credits: state.value }
        : { id: officeAceAccountId(a), creditsError: state.message }
    })
    const activeIdx = accounts.findIndex((a) => realActiveId !== undefined && officeAceAccountId(a) === realActiveId)
    const activeCreditState = activeIdx >= 0 ? creditStates[activeIdx] : undefined

    const usageSnap = await (deps.usageSnapshot?.() ?? officeAceUsageSnapshot())
    const richUsage = { ...usageSnap, slots: [] }
    const modelBadges = choiceList(deps).map(c => ({
      id: c.id,
      name: c.name,
      ...(c.ratio === undefined ? {} : { ratio: c.ratio }),
    }))

    json(res, 200, {
      signedIn: accounts.length > 0 || current !== undefined,
      status: accounts.length > 0 || current !== undefined ? 'signed-in' : 'signed-out',
      active: realActiveId ?? null,
      uid: activeAccount?.uid ?? '',
      userName: activeAccount?.userName ?? '',
      baseUrl: activeAccount?.baseUrl ?? '',
      models: modelBadges,
      modelCount: modelBadges.length,
      usageToday: usageSnap.today.requests,
      expiresAt: activeAccount?.expires ?? 0,
      ...(typeof activeAccount?.refreshExpiresAt === 'number' ? { refreshExpiresAt: activeAccount.refreshExpiresAt } : {}),
      ...(activeAccount?.storedAt === undefined ? {} : { storedAt: activeAccount.storedAt }),
      lastAutoClaim: readOfficeAceAutoclaim() ?? null,
      showDock: s.showDock !== false,
      modelDetail: s.modelDetail !== false,
      autoClaim: s.autoClaim === true,
      dock: flags.dock,
      writable: true,
      accounts: accountRows(accounts.length > 0 ? accounts : activeAccount !== undefined ? [activeAccount] : [], realActiveId),
      creditsByAccount,
      ...(activeCreditState?.phase === 'ok' ? { credits: activeCreditState.value } : {}),
      ...(activeCreditState?.phase === 'error' ? { creditsError: activeCreditState.message } : {}),
      usage: richUsage,
    })
  }
}

export function modelsHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
    json(res, 200, {
      models: (deps.models?.() ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        supportsImages: m.supportsImages === true,
      })),
    })
  }
}

export function modelsSelectionHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const enabledFn = deps.enabledModels ?? readOfficeAceEnabledModels
    const setEnabled = deps.setEnabledModels ?? writeOfficeAceEnabledModels
    if (req.method === 'GET') {
      const selection = selectionOfDeps(deps, enabledFn())
      return json(res, 200, { selection, choices: selection.choices, restricted: selection.restricted, writable: true, unavailableCount: Object.keys(readOfficeAceUnavailable()).length, extra: extraSelectionOfDeps(deps) })
    }
    if (req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
      try {
        const parsed = await readJsonBody(req)
        const hasMain = Array.isArray(parsed.enabledModels) || Array.isArray(parsed.enabled)
        const hasExtra = Array.isArray(parsed.extraEnabled)
        if (!hasMain && !hasExtra) return json(res, 400, { error: 'expected enabledModels or extraEnabled' })
        let ids: string[] = [...(enabledFn() ?? [])]
        if (hasMain) {
          const rawList = Array.isArray(parsed.enabledModels) ? parsed.enabledModels : (parsed.enabled as unknown[])
          ids = rawList.filter((x): x is string => typeof x === 'string')
          // 空数组 = 全部启用（与 filterEnabledModels 语义一致）；但至少勾一个的体验交给卡片控制。
          setEnabled(ids)
        }
        if (hasExtra) {
          const extraIds = (parsed.extraEnabled as unknown[]).filter((x): x is string => typeof x === 'string')
          const ratios = sanitizeOfficeAceExtraRatios(parsed.extraRatios)
          if (deps.setExtraSelection !== undefined) deps.setExtraSelection(extraIds, ratios)
          else writeOfficeAceExtraSelection(extraIds, ratios)
        }
        deps.refreshLocal?.()
        const selection = selectionOfDeps(deps, ids)
        return json(res, 200, { ok: true, enabled: ids, selection, unavailableCount: Object.keys(readOfficeAceUnavailable()).length, extra: extraSelectionOfDeps(deps) })
      } catch (error: unknown) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    return methodNotAllowed(res, 'GET, POST')
  }
}

export function refreshModelsHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      await deps.refreshModels?.()
      const selection = selectionOfDeps(deps, undefined)
      return json(res, 200, { ok: true, selection, extra: extraSelectionOfDeps(deps), models: selection.choices.length, unavailableCount: Object.keys(readOfficeAceUnavailable()).length })
    } catch (error: unknown) {
      return json(res, 502, { ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function testModelHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (id === '') return json(res, 400, { error: 'missing model id' })
      const account = (deps.getAccount ?? readOfficeAceAccount)()
      if (account === undefined) return json(res, 401, { ok: false, message: '未登录 OfficeAce' })
      const fresh = await ensureFresh(account, (next) => writeOfficeAceAccount(next, { activate: false }))
      const started = Date.now()
      const upstream = await chatFetch(fresh, JSON.stringify({ model: id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 32, stream: false }), AbortSignal.timeout(30_000))
      const ms = Date.now() - started
      const text = await upstream.text()
      if (!upstream.ok) {
        let detail = text.slice(0, 200)
        try {
          const j = JSON.parse(text) as { error?: { message?: string }; message?: string }
          detail = j.error?.message ?? j.message ?? detail
        } catch {
          /* keep raw */
        }
        const message = `HTTP ${upstream.status}: ${detail}`
        const dead = isOfficeAceModelUnavailable(upstream.status, detail)
        if (dead) {
          markOfficeAceUnavailable([{ id, reason: message }])
          deps.refreshLocal?.()
        }
        return json(res, 200, { ok: false, message, ms, unavailable: dead })
      }
      // 实测打通：若曾在黑名单里则自动移出（对齐码道 forgetModelUnavailable）。
      forgetOfficeAceUnavailable(id)
      deps.refreshLocal?.()
      // 顺带异步复测一次视觉（不阻塞「测试」返回），结果落盘后刷新目录与视觉标签。
      void probeOfficeAceVisionOnce(fresh, id)
        .then((ok) => {
          if (ok !== null) deps.refreshLocal?.()
        })
        .catch(() => {})
      return json(res, 200, { ok: true, message: `OK (${ms} ms)`, ms, unavailable: false })
    } catch (error: unknown) {
      return json(res, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  }
}

/** 不可用黑名单查询与一键恢复（清空黑名单并重拉上游模型列表）。 */
export function unavailableModelsHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET') {
      const map = readOfficeAceUnavailable()
      return json(res, 200, { ids: Object.keys(map), items: Object.values(map), count: Object.keys(map).length })
    }
    if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      if (body.action === 'restore-one' && typeof body.id === 'string') {
        forgetOfficeAceUnavailable(body.id)
        deps.refreshLocal?.()
      } else {
        clearOfficeAceUnavailable()
        if (deps.refreshModels !== undefined) await deps.refreshModels()
        else deps.refreshLocal?.()
      }
      const selection = selectionOfDeps(deps, undefined)
      return json(res, 200, { ok: true, selection, extra: extraSelectionOfDeps(deps), unavailableCount: Object.keys(readOfficeAceUnavailable()).length })
    } catch (error: unknown) {
      return json(res, 502, { ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function contextWindowHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (id === '') return json(res, 400, { error: 'missing model id' })
      let window: number | null = null
      if (body.window !== null && body.window !== undefined) {
        if (typeof body.window !== 'number' || !Number.isFinite(body.window) || body.window <= 0) {
          return json(res, 400, { error: 'window must be a positive number or null' })
        }
        window = Math.floor(body.window)
      }
      setOfficeAceContextWindowOverride(id, window)
      deps.refreshLocal?.()
      json(res, 200, { selection: selectionOfDeps(deps, undefined), extra: extraSelectionOfDeps(deps) })
    } catch (error: unknown) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function concurrencyHandler(deps: OfficeAceRoutesDeps) {
  const snapshot = () => {
    const s = readOfficeAceSettings()
    return {
      default: s.maxConcurrentPerAccount ?? DEFAULT_OFFICEACE_MAX_CONCURRENT,
      caps: { ...(s.maxConcurrentOverrides ?? {}) },
      active: deps.activeConcurrency?.() ?? {},
      waiting: deps.waitingConcurrency?.() ?? 0,
      cooling: [...(deps.coolingConcurrency?.() ?? [])],
      coolingDetails: [...(deps.coolingConcurrencyDetails?.() ?? [])],
      writable: true,
    }
  }
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET') return json(res, 200, snapshot())
    if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      // 全局默认：{"default": number}（不传 id）。
      if (body.id === undefined && body.default !== undefined) {
        if (typeof body.default !== 'number' || !Number.isInteger(body.default)
          || body.default < 1 || body.default > MAX_OFFICEACE_CONCURRENT_CAP) {
          return json(res, 400, { error: `default must be an integer between 1 and ${MAX_OFFICEACE_CONCURRENT_CAP}` })
        }
        setOfficeAceDefaultMaxConcurrent(body.default)
        return json(res, 200, snapshot())
      }
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (id === '') return json(res, 400, { error: 'expected {"default": number} or {"id": string, "value": number|null}' })
      let value: number | null = null
      if (body.value !== null && body.value !== undefined) {
        if (typeof body.value !== 'number' || !Number.isInteger(body.value)
          || body.value < 1 || body.value > MAX_OFFICEACE_CONCURRENT_CAP) {
          return json(res, 400, { error: `value must be an integer between 1 and ${MAX_OFFICEACE_CONCURRENT_CAP}, or null` })
        }
        value = body.value
      }
      setOfficeAceMaxConcurrent(id, value)
      return json(res, 200, snapshot())
    } catch (error: unknown) {
      return json(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function maxTokensHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (id === '') return json(res, 400, { error: 'missing model id' })
      let tokens: number | null = null
      if (body.tokens !== null && body.tokens !== undefined) {
        if (typeof body.tokens !== 'number' || !Number.isFinite(body.tokens) || body.tokens <= 0) {
          return json(res, 400, { error: 'tokens must be a positive number or null' })
        }
        tokens = Math.floor(body.tokens)
      }
      setOfficeAceMaxTokensOverride(id, tokens)
      deps.refreshLocal?.()
      json(res, 200, { selection: selectionOfDeps(deps, undefined), extra: extraSelectionOfDeps(deps) })
    } catch (error: unknown) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

/** 发起登录；body `{ account?: id }` 或 `?account=id` 表示「重新登录指定账号」。 */
export function loginStartHandler(deps: OfficeAceRoutesDeps, sessions: Map<string, LoginEntry>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      // 顺手清理 10 分钟前已结束的登录会话，避免常驻内存缓慢增长
      const cutoff = Date.now() - 10 * 60_000
      for (const [key, entry] of sessions) {
        if (entry.at < cutoff && (entry.account !== undefined || entry.error !== undefined)) sessions.delete(key)
      }
      const body = await readJsonBody(req)
      const targetId =
        query(req, 'account') || (typeof body.account === 'string' ? body.account.trim() : '')
      const loginFn = deps.startLogin ?? startLogin
      const session = await loginFn()
      const id = randomBytes(8).toString('hex')
      const entry: LoginEntry = { url: session.url, at: Date.now(), ...(targetId === '' ? {} : { targetId }) }
      sessions.set(id, entry)
      const cache = deps.creditsCache ?? getOfficeAceCreditCache()
      session.promise
        .then(async (account) => {
          const accountId = officeAceAccountId(account)
          // 重新登录：若登的是别的账号，标记 conflict 并作为新账号加入，但不抢走当前 active；
          // 普通添加账号：设为当前账号（与原有行为一致）。
          const isRelogin = targetId !== ''
          const conflict = isRelogin && accountId !== targetId
          const activate = !isRelogin
          const merged: OfficeAceAccount = { ...account, storedAt: Date.now() }
          if (deps.saveAccount !== undefined) deps.saveAccount(merged)
          else writeOfficeAceAccount(merged, { activate })
          entry.account = merged
          entry.conflict = conflict
          cache.invalidate(accountId)
          await deps.refreshModels?.().catch(() => {})
        })
        .catch((error: unknown) => {
          entry.error = error instanceof Error ? error.message : String(error)
        })
      json(res, 200, { id, sessionId: id, url: session.url, authUrl: session.url })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.logger?.warn(`officeace login start: ${message}`)
      json(res, 502, { error: message })
    }
  }
}

export function loginStatusHandler(sessions: Map<string, LoginEntry>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
    let id = query(req, 'id') || query(req, 'session')
    if (id === '' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        id = String(body.id ?? body.sessionId ?? '').trim()
      } catch {
        /* ignore */
      }
    }
    const entry = sessions.get(id)
    if (entry === undefined) return json(res, 404, { status: 'unknown', error: 'unknown login id' })
    if (entry.error !== undefined) return json(res, 200, { status: 'error', error: entry.error })
    if (entry.account !== undefined) {
      return json(res, 200, {
        status: 'ok',
        ok: true,
        uid: entry.account.uid,
        userName: entry.account.userName,
        conflict: entry.conflict === true,
      })
    }
    json(res, 200, { status: 'pending', url: entry.url })
  }
}

export function creditsHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
    const accounts = listOf(deps)
    const account = (deps.getAccount ?? readOfficeAceAccount)()
    const targets = accounts.length > 0 ? accounts : account !== undefined ? [account] : []
    if (targets.length === 0) return json(res, 200, { signedIn: false })
    const cache = deps.creditsCache ?? getOfficeAceCreditCache()
    const force = query(req, 'force') === '1' || req.method === 'POST'
    const states = await Promise.all(targets.map((a) => cache.get(a, { force })))
    const creditsByAccount = targets.map((a, i) => {
      const st = states[i]
      return st.phase === 'ok'
        ? { id: officeAceAccountId(a), credits: st.value }
        : { id: officeAceAccountId(a), creditsError: st.message }
    })
    const firstOk = states.find((st) => st.phase === 'ok')
    json(res, 200, {
      signedIn: true,
      ...(firstOk !== undefined && firstOk.phase === 'ok' ? { credits: firstOk.value } : {}),
      creditsByAccount,
    })
  }
}

/** 领取签到：带 `{ id }` 只领该号并回单号 outcome；不带 id 领全部启用号并汇总（与码道一致）。 */
export function claimHandler(deps: OfficeAceRoutesDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
    try {
      const body = await readJsonBody(req)
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      const accounts = listOf(deps)
      const claimOne = deps.claimOne ?? ((acct: OfficeAceAccount, c: OfficeAceCreditCache) => claimOfficeAceAccount(acct, c))
      const cache = deps.creditsCache ?? getOfficeAceCreditCache()

      if (id !== '') {
        const target = accounts.find((a) => officeAceAccountId(a) === id)
        if (target === undefined) return json(res, 404, { ok: false, state: 'failed', message: 'unknown account id' })
        const outcome = await claimOne(target, cache)
        return json(res, 200, outcome)
      }

      const enabled = accounts.filter((a) => a.enabled !== false)
      const fallback = (deps.getAccount ?? readOfficeAceAccount)()
      const targets = enabled.length > 0 ? enabled : fallback !== undefined ? [fallback] : accounts.slice(0, 1)
      if (targets.length === 0) return json(res, 401, { ok: false, claimed: false, state: 'failed', amount: 0, message: 'not_signed_in' })
      const results = await Promise.all(
        targets.map(async (a) => ({ id: officeAceAccountId(a), ...(await claimOne(a, cache)) })),
      )
      const allOk = results.every((r) => r.ok)
      const anyClaimed = results.some((r) => r.claimed)
      const amount = results.reduce((sum, r) => sum + (r.claimed ? r.amount : 0), 0)
      const firstFailed = results.find((r) => !r.ok)
      const state = anyClaimed ? 'claimed' : results.some((r) => r.state === 'already') ? 'already' : firstFailed !== undefined ? 'failed' : 'unavailable'
      return json(res, 200, {
        ok: allOk,
        claimed: anyClaimed,
        state,
        amount,
        message: firstFailed?.message ?? '',
        results,
      })
    } catch (error: unknown) {
      json(res, 502, { ok: false, claimed: false, state: 'failed', amount: 0, message: error instanceof Error ? error.message : String(error) })
    }
  }
}

/**
 * 多账号管理：
 *  - GET 列账号（含各自启用态、active、STS 到期）
 *  - POST `{ id, enabled }` 启停；`{ id }` 或 `{ action: 'switch', id }` 切换当前；`{ action: 'meta', id, label }` 改备注；
 *    `{ action: 'add' }` 添加账号（返回登录会话）。
 *  - DELETE `?id=` 删除指定账号
 */
export function accountsHandler(deps: OfficeAceRoutesDeps, sessions: Map<string, LoginEntry>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET') {
      const accounts = listOf(deps)
      const active = readActiveOfficeAceId() ?? (accounts[0] ? officeAceAccountId(accounts[0]) : null)
      return json(res, 200, { active: active ?? null, accounts: accountRows(accounts, active ?? undefined) })
    }
    if (req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
      try {
        const parsed = await readJsonBody(req)
        const action = typeof parsed.action === 'string' ? parsed.action : ''
        if (action === 'add') {
          // 复用登录会话机制
          const loginFn = deps.startLogin ?? startLogin
          const session = await loginFn()
          const key = randomBytes(8).toString('hex')
          sessions.set(key, { url: session.url, at: Date.now() })
          session.promise
            .then(async (account) => {
              const entry = sessions.get(key)
              if (deps.saveAccount !== undefined) deps.saveAccount(account)
              else writeOfficeAceAccount(account, { activate: true })
              if (entry !== undefined) entry.account = { ...account, storedAt: Date.now() }
              deps.creditsCache?.invalidate()
              await deps.refreshModels?.().catch(() => {})
            })
            .catch((error: unknown) => {
              const entry = sessions.get(key)
              if (entry !== undefined) entry.error = error instanceof Error ? error.message : String(error)
            })
          return json(res, 200, { ok: true, id: key, sessionId: key, url: session.url, authUrl: session.url })
        }
        const id = typeof parsed.id === 'string' ? parsed.id : ''
        if (action === 'meta' || typeof parsed.label === 'string') {
          return updateOfficeAceAccountMeta(id, { label: String(parsed.label ?? '') })
            ? json(res, 200, { ok: true })
            : json(res, 400, { error: 'unknown id' })
        }
        if (typeof parsed.enabled === 'boolean') {
          return setOfficeAceAccountEnabled(id, parsed.enabled)
            ? json(res, 200, { ok: true })
            : json(res, 400, { error: 'unknown id' })
        }
        if (id !== '' && setActiveOfficeAceAccount(id)) {
          // 切换当前账号后后台刷一次该账号模型与倍率，让目录与当前号网关对齐
          void deps.refreshModels?.().catch(() => {})
          return json(res, 200, { ok: true, active: id })
        }
        return json(res, 400, { error: 'unknown id' })
      } catch (error: unknown) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (req.method === 'DELETE') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
      const id = query(req, 'id')
      if (id === '') return json(res, 400, { error: 'missing id' })
      if (!removeOfficeAceAccount(id)) return json(res, 404, { error: 'unknown id' })
      deps.creditsCache?.invalidate(id)
      void deps.refreshModels?.().catch(() => {})
      return json(res, 200, { ok: true })
    }
    return methodNotAllowed(res, 'GET, POST, DELETE')
  }
}

/** GET/POST 显示与行为开关（对齐码道 dock flags）。 */
export function dockHandler(deps: OfficeAceRoutesDeps = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method === 'GET') {
      return json(res, 200, { ...dockFlagsFromSettings(), writable: true })
    }
    if (req.method === 'POST') {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross_origin_forbidden' })
      try {
        const parsed = await readJsonBody(req)
        const bodyDock =
          typeof parsed.dock === 'object' && parsed.dock !== null && !Array.isArray(parsed.dock)
            ? (parsed.dock as Record<string, unknown>)
            : {}
        const patch: Parameters<typeof writeOfficeAceSettings>[0] = {}
        const creditsVal = parsed.credits ?? parsed.showDock ?? bodyDock.credits
        const modelDetailVal = parsed.modelDetail ?? bodyDock.modelDetail
        const autoClaimVal = parsed.autoClaim ?? bodyDock.autoClaim
        if (typeof creditsVal === 'boolean') patch.showDock = creditsVal
        if (typeof modelDetailVal === 'boolean') patch.modelDetail = modelDetailVal
        if (typeof autoClaimVal === 'boolean') patch.autoClaim = autoClaimVal
        if (Object.keys(patch).length === 0) return json(res, 400, { error: 'no supported boolean flags in body' })
        writeOfficeAceSettings(patch)
        return json(res, 200, { ok: true, ...dockFlagsFromSettings(), writable: true })
      } catch (error: unknown) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    return methodNotAllowed(res, 'GET, POST')
  }
}

/** 用量明细：同时给富用量快照与旧字段（requests/failures/byAccount）。 */
export function usageHandler(deps: OfficeAceRoutesDeps = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
    const snap = await (deps.usageSnapshot?.() ?? officeAceUsageSnapshot())
    const accounts = listOf(deps)
    const nameById = new Map(accounts.map((a) => [officeAceAccountId(a), accountDisplayName(a, officeAceAccountId(a))]))
    const byAccount = Object.entries(snap.byAccountToday).map(([id, totals]) => ({
      id,
      name: nameById.get(id) ?? id,
      requests: totals.requests,
      failures: snap.failuresByAccountToday[id] ?? 0,
      totals,
    }))
    return json(res, 200, {
      requests: snap.today.requests,
      failures: snap.failuresToday.total,
      byAccount,
      usage: snap,
    })
  }
}

export interface OfficeAceRouteContext {
  webServer: {
    register(opts: {
      kind: 'exact'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    }): () => void
  }
  effect(fn: () => () => void): void
}

/** 挂载 officeace 全部路由。 */
export function registerOfficeAceRoutes(ctx: OfficeAceRouteContext, deps: OfficeAceRoutesDeps): void {
  ctx.effect(() => {
    const sessions = new Map<string, LoginEntry>()
    const loginStatus = loginStatusHandler(sessions)
    const routes: Array<[string, (req: IncomingMessage, res: ServerResponse) => Promise<void>]> = [
      [OFFICEACE_STATUS_PATH, statusHandler(deps)],
      [OFFICEACE_MODELS_PATH, modelsHandler(deps)],
      [OFFICEACE_MODELS_SELECTION_PATH, modelsSelectionHandler(deps)],
      [OFFICEACE_ENABLED_MODELS_PATH, modelsSelectionHandler(deps)],
      [OFFICEACE_REFRESH_MODELS_PATH, refreshModelsHandler(deps)],
      [OFFICEACE_TEST_MODEL_PATH, testModelHandler(deps)],
      [OFFICEACE_UNAVAILABLE_MODELS_PATH, unavailableModelsHandler(deps)],
      [OFFICEACE_CONTEXT_WINDOW_PATH, contextWindowHandler(deps)],
      [OFFICEACE_MAX_TOKENS_PATH, maxTokensHandler(deps)],
      [OFFICEACE_CONCURRENCY_PATH, concurrencyHandler(deps)],
      [OFFICEACE_ACCOUNTS_PATH, accountsHandler(deps, sessions)],
      [OFFICEACE_DOCK_PATH, dockHandler(deps)],
      [OFFICEACE_USAGE_PATH, usageHandler(deps)],
      [OFFICEACE_LOGIN_PATH, loginStartHandler(deps, sessions)],
      [OFFICEACE_LOGIN_STATUS_PATH, loginStatus],
      [OFFICEACE_CREDITS_PATH, creditsHandler(deps)],
      [OFFICEACE_CLAIM_PATH, claimHandler(deps)],
    ]
    const disposers = routes.map(([path, handler]) => ctx.webServer.register({ kind: 'exact', path, handler }))
    return () => {
      for (const dispose of disposers) dispose()
    }
  })
}
