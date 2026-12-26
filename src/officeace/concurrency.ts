/**
 * OfficeAce 每账号并发上限限流器（对齐码道 `CodeArtsAccountPool` 的槽位语义）。
 *
 * 规则：
 *  - 默认每账号最多 `DEFAULT_OFFICEACE_MAX_CONCURRENT`（2）个在飞请求，可按账号覆盖（1–16）；
 *  - 槽位计数覆盖「请求发出 → 上游响应流完整读完/关闭」全程，而不只是首包到达；
 *  - 候选账号按优先级（当前 active 优先）挑选有空闲槽位且不在避让冷却中的账号；
 *  - 所有候选账号槽位满或避让时，在本地排队等待（最多 `maxWaitMs`），不猛打上游；
 *  - 上游明确报并发超限（如 `TM.00001041` / concurrency 错误）时，该账号进入短暂避让冷却（默认 20s）。
 *
 * @module dsh-codearts/officeace/concurrency
 */

export const DEFAULT_OFFICEACE_MAX_CONCURRENT = 2
export const MAX_OFFICEACE_CONCURRENT_CAP = 16
export const DEFAULT_UPSTREAM_CAP_COOLDOWN_MS = 20_000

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
  private readonly coolUntil = new Map<string, number>()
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

  noteUpstreamCap(id: string, cooldownMs: number = DEFAULT_UPSTREAM_CAP_COOLDOWN_MS): void {
    this.coolUntil.set(id, this.now() + cooldownMs)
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

    for (;;) {
      if (isClosed()) return null
      const now = this.now()
      for (const id of candidateIds) {
        if (id === '') continue
        const cur = this.active.get(id) ?? 0
        if (cur >= this.capFor(id)) continue
        if ((this.coolUntil.get(id) ?? 0) > now) continue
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
      await this.waitChange(Math.min(remainingMs, 300))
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
