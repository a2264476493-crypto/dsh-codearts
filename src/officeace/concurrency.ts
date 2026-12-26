/**
 * OfficeAce 每账号本地并发保护上限限流器。
 *
 * 真实上游实测（个人体验版）：同一账号同时挂 100 路流式请求上游全部放行，没有码道那种 3 会话上限；
 * 上游真正的 429 多来自模型级速率配额（`ModelArts.81101` 每秒/每分钟请求速率）。因此这里的本地默认上限
 * 4 是日常使用的保守保护值（主会话 + 几个子代理并行，不是上游限制），用户可在卡片步进器键盘输入 1–128。
 *
 * 规则：
 *  - 槽位计数覆盖「请求发出 → 上游响应流完整读完/关闭」全程，而不只是首包到达；
 *  - 候选账号按优先级（当前 active 优先）挑选有空闲槽位且不在避让冷却中的账号；
 *  - 所有候选账号槽位满或避让时，在本地排队等待（最多 `maxWaitMs`），不猛打上游；
 *  - 仅上游明确报会话并发超限时才进入冷却避让；RPS 速率 429 由 shim 原地退避重试，不占冷却。
 *
 * @module dsh-codearts/officeace/concurrency
 */

export const DEFAULT_OFFICEACE_MAX_CONCURRENT = 4
export const MAX_OFFICEACE_CONCURRENT_CAP = 128
export const DEFAULT_UPSTREAM_CAP_COOLDOWN_MS = 20_000

/** 冷却原因：并发上限 / 分钟级限流 / 秒级限流 / 未细分限流（供界面区分展示）。 */
export type OfficeAceCoolingKind = 'concurrency' | 'rpm' | 'rps' | 'rate'

export interface OfficeAceCoolingDetail {
  id: string
  kind: OfficeAceCoolingKind
  remainingMs: number
}

/**
 * 区分上游 429 速率窗口：秒级窗口（可短退避原地重试）/ 分钟级窗口（不宜原地长睡，优先换号）/ 非速率错误。
 * 实测响应体为 `{"error":{"code":"ModelArts.81101","message":"The rate limit 1 per second ..."}}`（SSE data: 前缀亦可能）。
 */
export function officeAceRateLimitKind(status: number, bodyText: string): 'rps' | 'rpm' | null {
  if (status !== 429) return null
  const hasRateCode = bodyText.includes('ModelArts.81101') || /rate limit/i.test(bodyText) || /限流|请求过于频繁/.test(bodyText)
  if (!hasRateCode) return null
  if (/per second|every second|per 1 second|每秒|一秒内/i.test(bodyText)) return 'rps'
  if (/per minute|every minute|per 60 seconds|每分钟|一分钟内/i.test(bodyText)) return 'rpm'
  return null
}

export interface OfficeAceConcurrencyLimiterOptions {
  getDefaultCap?: () => number
  getOverrides?: () => Readonly<Record<string, number>>
  now?: () => number
}

export interface OfficeAceSlotHandle {
  readonly id: string
  release: () => void
}

function clampCap(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const n = Math.floor(value)
  if (n < 1 || n > MAX_OFFICEACE_CONCURRENT_CAP) return undefined
  return n
}

export function isOfficeAceConcurrencyError(status: number, bodyText: string): boolean {
  if (bodyText.includes('TM.00001041')) return true
  if (/concurren(cy)?\s*(limit|cap|exceeded|limit exceeded)|too many concurrent/i.test(bodyText)) return true
  return status === 429 && /并发|同时请求|会话数/i.test(bodyText)
}

export class OfficeAceConcurrencyLimiter {
  private readonly active = new Map<string, number>()
  private readonly coolUntil = new Map<string, { until: number; kind: OfficeAceCoolingKind }>()
  /** 当前阻塞在本地排队里等槽位的 acquire 数量（含正在等待的调用本身）。 */
  private waiting = 0
  private readonly listeners = new Set<() => void>()
  private readonly getDefaultCap: () => number
  private readonly getOverrides: () => Readonly<Record<string, number>>
  private readonly now: () => number

  constructor(options: OfficeAceConcurrencyLimiterOptions = {}) {
    this.getDefaultCap = options.getDefaultCap ?? (() => DEFAULT_OFFICEACE_MAX_CONCURRENT)
    this.getOverrides = options.getOverrides ?? (() => ({}))
    this.now = options.now ?? (() => Date.now())
  }

  capFor(id: string): number {
    const ov = clampCap(this.getOverrides()[id])
    if (ov !== undefined) return ov
    return clampCap(this.getDefaultCap()) ?? DEFAULT_OFFICEACE_MAX_CONCURRENT
  }

  activeCount(id: string): number {
    return this.active.get(id) ?? 0
  }

  snapshotActive(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [id, n] of this.active) if (n > 0) out[id] = n
    return out
  }

  /** 本地排队等待中的请求数（0 表示没有排队）。 */
  waitingCount(): number {
    return this.waiting
  }

  coolingDetails(): OfficeAceCoolingDetail[] {
    const now = this.now()
    const out: OfficeAceCoolingDetail[] = []
    for (const [id, entry] of this.coolUntil) {
      if (entry.until > now) out.push({ id, kind: entry.kind, remainingMs: entry.until - now })
    }
    return out.sort((a, b) => b.remainingMs - a.remainingMs)
  }

  /** 仍在避让冷却中的账号 id（按冷却结束时间从晚到早排序，便于界面展示）。 */
  coolingIds(): string[] {
    return this.coolingDetails().map(entry => entry.id)
  }

  noteUpstreamCap(
    id: string,
    cooldownMs: number = DEFAULT_UPSTREAM_CAP_COOLDOWN_MS,
    kind: OfficeAceCoolingKind = 'concurrency',
  ): void {
    this.coolUntil.set(id, { until: this.now() + cooldownMs, kind })
    this.notifyAll()
  }

  /**
   * 按候选优先级尝试拿一个槽位；暂时全满则在本地排队，直到有槽位/冷却结束或超过 `maxWaitMs`。
   * 永不超发：返回 handle 后 `activeCount` 严格递增且不超过 `capFor(id)`。
   */
  async acquire(
    candidateIds: readonly string[],
    options: { maxWaitMs?: number; isClosed?: () => boolean } = {},
  ): Promise<OfficeAceSlotHandle | null> {
    const maxWaitMs = options.maxWaitMs ?? 90_000
    const deadline = this.now() + maxWaitMs
    const isClosed = options.isClosed ?? (() => false)

    let queued = false
    const leaveQueue = (): void => {
      if (!queued) return
      queued = false
      this.waiting = Math.max(0, this.waiting - 1)
    }
    try {
      for (;;) {
        if (isClosed()) return null
        const now = this.now()
        for (const id of candidateIds) {
          if (id === '') continue
          const cur = this.active.get(id) ?? 0
          if (cur >= this.capFor(id)) continue
          if ((this.coolUntil.get(id)?.until ?? 0) > now) continue
          leaveQueue()
          this.active.set(id, cur + 1)
          let released = false
          return {
            id,
            release: () => {
              if (released) return
              released = true
              const next = Math.max(0, (this.active.get(id) ?? 1) - 1)
              if (next === 0) this.active.delete(id)
              else this.active.set(id, next)
              this.notifyAll()
            },
          }
        }

        const remainingMs = deadline - now
        if (remainingMs <= 0 || candidateIds.length === 0) return null
        if (!queued) {
          queued = true
          this.waiting += 1
        }
        await this.waitChange(Math.min(remainingMs, 300))
      }
    } finally {
      leaveQueue()
    }
  }

  private notifyAll(): void {
    for (const fn of Array.from(this.listeners)) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    this.listeners.clear()
  }

  private waitChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.listeners.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      ;(timer as { unref?: () => void }).unref?.()
      this.listeners.add(finish)
    })
  }
}
