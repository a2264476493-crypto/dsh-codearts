/**
 * OfficeAce 积分 / 签到解析与按账号缓存。
 *
 * 输出形状直接对齐码道 `CodeArtsCreditSnapshot`（`{ credits, welfare }`），
 * 这样卡片与对话底栏可以原样复用码道的额度块、签到按钮与积分明细弹窗。
 * 额外附带的 `expiringAt`（最早临期积分到期时间）与 `planExpireAt`（套餐到期时间）
 * 供卡片「到期提醒 / 临期徽章」展示，多余字段不影响码道组件。
 *
 * @module dsh-codearts/officeace/credits
 */

import type { CodeArtsCreditSnapshot, CodeArtsDailyWelfare } from '../credits.ts'
import { localDateKey } from '../usage.ts'
import { ensureFresh } from './login.ts'
import type { OfficeAceAccount } from './protocol.ts'
import { officeAceAccountId, recordOfficeAceClaim, writeOfficeAceAccount } from './store.ts'
import { claimBonus, subscriptionOf, subscriptionUsageOf, type ControlResult } from './upstream.ts'

/** 果办官方入口（卡片「额度明细 / 官网」链接）。 */
export const OFFICEACE_PORTAL_URL = 'https://agentarts.huaweicloud.com/'

export interface OfficeAceUsageBucket {
  /** 时段起点（上游 created_at 毫秒时间戳）。 */
  at: number
  /** 该时段消耗的积分（consumed_amount）。 */
  credits: number
  /** 该时段消耗的总 token（total_token）。 */
  tokens: number
}

export interface OfficeAceUsageDay {
  /** 本地日期 YYYY-MM-DD。 */
  date: string
  credits: number
  tokens: number
}

/** 官方 `/v1/subscription/usage` 流水摘要。上游只给最近约 10 个小时桶，不做跨天补齐。 */
export interface OfficeAceUsageLedger {
  fetchedAt: number
  todayCredits: number
  todayTokens: number
  /** 按本地日期倒序（最近的在最前）。 */
  days: OfficeAceUsageDay[]
  /** 原始小时桶，按时间升序。 */
  buckets: OfficeAceUsageBucket[]
}

export interface OfficeAceCreditSnapshot extends CodeArtsCreditSnapshot {
  /** 有余额的赠送积分里，最早到期的时间戳（ms）。 */
  expiringAt?: number
  /** 套餐本身的到期时间戳（ms）。 */
  planExpireAt?: number
  /** 官方积分消费流水摘要（拉取失败时省略，不影响余额本身）。 */
  usageLedger?: OfficeAceUsageLedger
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 上游口径（2026-12-25 与 /v1/subscription/usage 对账实锤）：`points` 是积分总额，
 * `current_value` 是**已消耗**积分（不是剩余！）。当日签到包 `current_value` 为
 * 5.112481047370544，恰等于 usage 接口当日 consumed_amount 合计 5.11248；
 * `skus[].quotas` 同理是 `sku_value: "200"`（总额）配 `current_value: "0"`（已用 0 次）。
 * 所以「剩余 = points - current_value」，上游扣费顺序为当日临期积分优先、扣完再扣长期包。
 * 缺失或非数字时按 0 已用处理。
 */
function usedOf(item: Record<string, unknown>, total: number): number {
  const raw = Number(item.current_value)
  if (!Number.isFinite(raw) || raw < 0) return 0
  return Math.min(total, raw)
}

function ts(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function localDay(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function isDailyCheckin(item: Record<string, unknown>): boolean {
  const activity = typeof item.activity_id === 'string' ? item.activity_id : ''
  const resource = typeof item.cbc_resource_id === 'string' ? item.cbc_resource_id : ''
  const name = typeof item.activity_name === 'string' ? item.activity_name : ''
  return activity.includes('daily-checkin') || resource.endsWith(':daily') || name.includes('签到')
}

/** 把 `/v1/subscription` 原始响应映射成码道兼容的积分快照。纯函数，便于单测。 */
export function parseOfficeAceSubscription(sub: Record<string, unknown>, now = Date.now()): OfficeAceCreditSnapshot {
  const skus = Array.isArray(sub.skus) ? (sub.skus as Record<string, unknown>[]) : []
  const sku = skus.find((item) => item && typeof item === 'object') ?? {}
  const planTotal = num(sku.points)
  const planUsed = planTotal > 0 ? usedOf(sku, planTotal) : 0
  const planRemain = Math.max(0, planTotal - planUsed)
  const planExpireAt = ts(sku.expired_time)
  const planStart = ts(sku.effective_time)

  const bonuses = Array.isArray(sub.bonus_skus) ? (sub.bonus_skus as Record<string, unknown>[]) : []
  let bTotal = 0
  let bUsed = 0
  let bRemain = 0
  let expiring = 0
  let expiringAt: number | undefined
  const soon = now + 72 * 3_600_000 // 3 天内到期算「临期」（含今晚 23:59 过期的当日签到积分）

  for (const item of bonuses) {
    if (item === null || typeof item !== 'object') continue
    if (item.status !== undefined && item.status !== 'SUBSCRIBED' && item.status !== 'EFFECTIVE') continue
    const expire = ts(item.expired_time)
    if (expire !== undefined && expire <= now) continue // 已过期积分不算可用余额
    const total = num(item.points)
    if (total <= 0) continue
    const used = usedOf(item, total)
    const remain = Math.max(0, total - used)
    bTotal += total
    bUsed += used
    bRemain += remain
    if (expire !== undefined && remain > 0) {
      if (expire <= soon) expiring += remain
      if (expiringAt === undefined || expire < expiringAt) expiringAt = expire
    }
  }

  const dailyEntries = bonuses.filter((item) => item && typeof item === 'object' && isDailyCheckin(item))
  const daily =
    dailyEntries.find((item) => {
      const at = ts(item.effective_time)
      return at !== undefined && localDay(at) === localDay(now)
    }) ??
    dailyEntries.find((item) => {
      const exp = ts(item.expired_time)
      return exp === undefined || exp > now
    })
  const dailyAt = daily === undefined ? undefined : ts(daily.effective_time)
  const claimedToday = dailyAt !== undefined && localDay(dailyAt) === localDay(now)
  const amount = daily === undefined ? 50 : num(daily.points) || 50
  const welfare: CodeArtsDailyWelfare = { claimable: !claimedToday, claimedToday, amount }

  return {
    credits: {
      planName: typeof sku.sku_name === 'string' && sku.sku_name !== '' ? sku.sku_name : 'OfficeAce',
      planNameEn: 'OfficeAce',
      specCode: typeof sku.sku_code === 'string' ? sku.sku_code : '',
      planStatus:
        sku.subscribe_status === 'SUBSCRIBED' && (planExpireAt === undefined || planExpireAt > now)
          ? 'active'
          : sku.subscribe_status === undefined ? 'unknown' : 'expired',
      isCreditPackage: true,
      ...(planStart === undefined ? {} : { periodStart: localDay(planStart) }),
      ...(planExpireAt === undefined ? {} : { periodEnd: localDay(planExpireAt) }),
      total: {
        total: planTotal + bTotal,
        used: planUsed + bUsed,
        remain: planRemain + bRemain,
        expiring,
      },
      ...(bTotal > 0 || bUsed > 0 ? { bonus: { total: bTotal, used: bUsed, remain: bRemain, expiring } } : {}),
      fetchedAt: now,
    },
    welfare,
    ...(expiringAt === undefined ? {} : { expiringAt }),
    ...(planExpireAt === undefined ? {} : { planExpireAt }),
  }
}

/**
 * 把 `/v1/subscription/usage` 原始响应归纳成按天/按小时桶的积分流水。
 * 纯函数：`items` 缺失（比如接口报错）返回 undefined，避免把「没拿到」误报成「今日 0 消耗」。
 */
export function parseOfficeAceUsageLedger(raw: unknown, now = Date.now()): OfficeAceUsageLedger | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const doc = raw as Record<string, unknown>
  if (!Array.isArray(doc.items)) return undefined
  const buckets: OfficeAceUsageBucket[] = []
  const dayMap = new Map<string, { credits: number; tokens: number }>()
  for (const entry of doc.items as Record<string, unknown>[]) {
    if (entry === null || typeof entry !== 'object') continue
    const at = ts(entry.created_at)
    if (at === undefined) continue
    const credits = Math.max(0, num(entry.consumed_amount))
    const tokens = Math.max(0, num(entry.total_token))
    buckets.push({ at, credits, tokens })
    const key = localDay(at)
    const day = dayMap.get(key) ?? { credits: 0, tokens: 0 }
    day.credits += credits
    day.tokens += tokens
    dayMap.set(key, day)
  }
  buckets.sort((a, b) => a.at - b.at)
  const days = [...dayMap.entries()]
    .map(([date, value]) => ({ date, ...value }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  const today = dayMap.get(localDay(now)) ?? { credits: 0, tokens: 0 }
  return {
    fetchedAt: now,
    todayCredits: today.credits,
    todayTokens: today.tokens,
    days,
    buckets,
  }
}

export interface OfficeAceCreditStateOk {
  phase: 'ok'
  value: OfficeAceCreditSnapshot
  at: number
}
export interface OfficeAceCreditStateErr {
  phase: 'error'
  message: string
  at: number
}
export type OfficeAceCreditState = OfficeAceCreditStateOk | OfficeAceCreditStateErr

export interface OfficeAceCreditCacheOptions {
  ttlMs?: number
  failureTtlMs?: number
  now?: () => number
  load?: (account: OfficeAceAccount, signal?: AbortSignal) => Promise<OfficeAceCreditSnapshot>
}

const CREDIT_TTL_MS = 60_000
const CREDIT_FAILURE_TTL_MS = 20_000

/** 默认加载：临期 STS 自动刷新后落盘（不抢占 active），再拉 `/v1/subscription`。 */
export async function loadOfficeAceCredits(account: OfficeAceAccount): Promise<OfficeAceCreditSnapshot> {
  const fresh = await ensureFresh(account, (next) => writeOfficeAceAccount(next, { activate: false }))
  if (fresh.expires !== undefined && Date.now() >= fresh.expires) {
    throw new Error('登录凭证已过期且自动刷新失败，请点击「重新登录」')
  }
  // 余额与官方消费流水并行拉；流水接口失败不影响余额展示（只是本轮不显示消耗明细）。
  const [body, usageRaw] = await Promise.all([
    subscriptionOf(fresh),
    subscriptionUsageOf(fresh).catch(() => null),
  ])
  if (body === null || typeof body !== 'object' || !Array.isArray(body.skus)) {
    const errMsg = body?.error_msg ?? body?.message ?? body?.error_code
    throw new Error(typeof errMsg === 'string' && errMsg !== '' ? errMsg : 'OfficeAce 积分接口未返回订阅数据')
  }
  const snapshot = parseOfficeAceSubscription(body)
  const ledger = parseOfficeAceUsageLedger(usageRaw)
  return ledger === undefined ? snapshot : { ...snapshot, usageLedger: ledger }
}

/** 按账号分槽的 TTL + 单飞缓存（多账号各拉各的余额，互不覆盖，也不会重复并发请求）。 */
export class OfficeAceCreditCache {
  private readonly states = new Map<string, OfficeAceCreditState>()
  private readonly inflights = new Map<string, Promise<OfficeAceCreditState>>()
  private readonly ttlMs: number
  private readonly failureTtlMs: number
  private readonly now: () => number
  private readonly load: (account: OfficeAceAccount, signal?: AbortSignal) => Promise<OfficeAceCreditSnapshot>

  constructor(options: OfficeAceCreditCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? CREDIT_TTL_MS
    this.failureTtlMs = options.failureTtlMs ?? CREDIT_FAILURE_TTL_MS
    this.now = options.now ?? (() => Date.now())
    this.load = options.load ?? ((account) => loadOfficeAceCredits(account))
  }

  invalidate(accountId?: string): void {
    if (accountId === undefined) {
      this.states.clear()
      this.inflights.clear()
      return
    }
    this.states.delete(accountId)
    this.inflights.delete(accountId)
  }

  get(account: OfficeAceAccount, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<OfficeAceCreditState> {
    const id = officeAceAccountId(account)
    const cached = this.states.get(id)
    if (!options.force && cached !== undefined) {
      const ttl = cached.phase === 'ok' ? this.ttlMs : this.failureTtlMs
      if (this.now() - cached.at < ttl) return Promise.resolve(cached)
    }
    const existing = this.inflights.get(id)
    if (existing !== undefined) return existing
    const inflight = (async (): Promise<OfficeAceCreditState> => {
      try {
        const value = await this.load(account, options.signal)
        const state: OfficeAceCreditStateOk = { phase: 'ok', value, at: this.now() }
        this.states.set(id, state)
        return state
      } catch (error: unknown) {
        const state: OfficeAceCreditStateErr = {
          phase: 'error',
          message: error instanceof Error ? error.message : String(error),
          at: this.now(),
        }
        this.states.set(id, state)
        return state
      }
    })().finally(() => {
      this.inflights.delete(id)
    })
    this.inflights.set(id, inflight)
    return inflight
  }
}

let sharedCache: OfficeAceCreditCache | undefined

export function getOfficeAceCreditCache(): OfficeAceCreditCache {
  sharedCache ??= new OfficeAceCreditCache()
  return sharedCache
}

/** 重置共享缓存（单测隔离用）。 */
export function resetOfficeAceCreditCache(): void {
  sharedCache?.invalidate()
  sharedCache = undefined
}

export interface OfficeAceClaimOutcome {
  ok: boolean
  claimed: boolean
  state: 'claimed' | 'already' | 'unavailable' | 'failed'
  amount: number
  message: string
}

/**
 * 把 `/v1/bonus/claim` 响应翻译成码道风格签到结果。
 * 实测上游幂等：今天已领过时仍回 200，但 `bonus_skus` 为空数组 —— 所以必须看 bonus_skus 长度，不能只看 HTTP 200。
 */
export function claimOutcomeOf(res: ControlResult): OfficeAceClaimOutcome {
  const json = res.json as Record<string, unknown> | null
  if (!res.ok || json === null || typeof json !== 'object') {
    const message =
      (json && (typeof json.error_msg === 'string' || typeof json.message === 'string') && String(json.error_msg ?? json.message)) ||
      `HTTP ${res.status}`
    return { ok: false, claimed: false, state: 'failed', amount: 0, message: String(message) }
  }
  if (typeof json.error_code === 'string' && json.error_code !== '') {
    return { ok: false, claimed: false, state: 'failed', amount: 0, message: String(json.error_msg ?? json.error_code) }
  }
  const granted = Array.isArray(json.bonus_skus) ? (json.bonus_skus as Record<string, unknown>[]) : []
  if (granted.length === 0) {
    return { ok: true, claimed: false, state: 'already', amount: 0, message: '' }
  }
  const amount = granted.reduce((sum, item) => sum + num(item?.points), 0)
  return { ok: true, claimed: true, state: 'claimed', amount, message: '' }
}

/** 领单个账号的签到，并把结果写进按账号的 autoclaim 记录。 */
export async function claimOfficeAceAccount(
  account: OfficeAceAccount,
  cache: OfficeAceCreditCache = getOfficeAceCreditCache(),
): Promise<OfficeAceClaimOutcome> {
  const id = officeAceAccountId(account)
  try {
    const fresh = await ensureFresh(account, (next) => writeOfficeAceAccount(next, { activate: false }))
    const outcome = claimOutcomeOf(await claimBonus(fresh))
    cache.invalidate(id)
    recordOfficeAceClaim(id, {
      date: localDateKey(Date.now()),
      ok: outcome.ok,
      at: Date.now(),
      ...outcome.message === '' ? {} : { message: outcome.message },
    })
    return outcome
  } catch (error: unknown) {
    return {
      ok: false,
      claimed: false,
      state: 'failed',
      amount: 0,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
