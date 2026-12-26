/**
 * OfficeAce 本机 loopback shim：给 pi-ai `openai-completions` 用的 OpenAI 兼容端点。
 *
 * 认证：随机 Bearer secret（仅本进程内存，loopback 校验）。
 * 路由：`GET /v1/models`（拉上游实时模型并回灌 catalog）、`POST /v1/chat/completions`。
 * 多账号与并发：按「当前 active 优先、其余启用账号随后」顺序，在**每账号并发上限**内
 * 分配本地槽位；槽位占用贯穿整个响应流（含 SSE），释放即唤醒本地排队请求；全号满槽时
 * 在本地排队等待（默认最多 90s）而非无节制打上游。401/402/403/429/5xx 换下一个有槽位的账号；
 * 上游明确报并发超限时该账号进入 20s 本地避让冷却；分钟级速率 429 按 `retry-after`（缺省 60s）冷却该账号；
 * 秒级速率 429 在同一槽位内原地退避重试，不透传瞬时抖动。
 * 用量记账：复用码道 `CodeArtsUsageTracker`（请求数、token、小时、首字延迟、失败数），独立账本。
 *
 * @module dsh-codearts/officeace/shim
 */

import { randomBytes } from 'node:crypto'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { OfficeAceAccount } from './protocol.ts'
import {
  officeAceAccountId,
  readActiveOfficeAceId,
  readOfficeAceAccounts,
  readOfficeAceSettings,
  writeOfficeAceAccount,
} from './store.ts'
import { ensureFresh } from './login.ts'
import { chatFetch, liveModels, type GatewayModel } from './upstream.ts'
import { officeAceUsageTracker } from './usage.ts'
import {
  DEFAULT_OFFICEACE_MAX_CONCURRENT,
  OfficeAceConcurrencyLimiter,
  isOfficeAceConcurrencyError,
  officeAceRateLimitKind,
} from './concurrency.ts'

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    ;(t as { unref?: () => void }).unref?.()
  })
}

/** 从上游 `retry-after` 响应头解析冷却毫秒数（秒数或 HTTP 日期）；无效时用兜底值，夹在 1s–上限之间。 */
function retryAfterCooldownMs(headers: Headers, fallbackMs: number, maxMs = 120_000): number {
  const raw = headers.get('retry-after')
  if (raw === null || raw.trim() === '') return fallbackMs
  const text = raw.trim()
  const sec = Number(text)
  const parsed = Number.isFinite(sec) ? sec * 1000 : Date.parse(text) - Date.now()
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs
  return Math.min(maxMs, Math.max(1000, Math.floor(parsed)))
}

export interface OfficeAceShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

export interface OfficeAceShimOptions {
  getAccount(): OfficeAceAccount | undefined
  onModels?(models: GatewayModel[]): void
  logger?: { warn(message: string): void; info?(message: string): void }
  /** 每账号并发限流器（不传则按 `.officeace-settings.json` 的并发配置自动创建）。 */
  limiter?: OfficeAceConcurrencyLimiter
  /** 本地并发槽位全满时的最长排队毫秒数（默认 90s，测试可调小）。 */
  concurrencyMaxWaitMs?: number
}

function isLoopback(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function scanSseUsageLine(line: string, onUsage: (raw: Record<string, unknown>) => void): void {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return
  try {
    const parsed = JSON.parse(payload) as { usage?: Record<string, unknown> | null }
    if (parsed.usage !== undefined && parsed.usage !== null) onUsage(parsed.usage)
  } catch {
    /* 忽略半行或心跳 */
  }
}

export function createOfficeAceShim(options: OfficeAceShimOptions): OfficeAceShim {
  const secret = randomBytes(24).toString('hex')
  const limiter = options.limiter ?? new OfficeAceConcurrencyLimiter({
    getDefaultCap: () => readOfficeAceSettings().maxConcurrentPerAccount ?? DEFAULT_OFFICEACE_MAX_CONCURRENT,
    getOverrides: () => readOfficeAceSettings().maxConcurrentOverrides ?? {},
  })
  const maxWaitMs = options.concurrencyMaxWaitMs ?? 90_000
  let base = ''
  let server: Server | undefined
  const ready = new Promise<void>((resolve, reject) => {
    server = http.createServer((req, res) => {
      void handle(req, res)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server?.address()
      if (addr && typeof addr === 'object') base = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' })
      if (req.headers.authorization !== `Bearer ${secret}`) {
        return json(res, 401, { error: { code: 'unauthorized', message: 'bad shim token' } })
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const account = options.getAccount()
      if (account === undefined) {
        return json(res, 401, { error: { code: 'not_signed_in', message: 'no OfficeAce account stored; sign in from the OfficeAce card' } })
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const fresh = await ensureFresh(account, (next) => writeOfficeAceAccount(next, { activate: false }))
        const models = await liveModels(fresh)
        options.onModels?.(models)
        return json(res, 200, {
          object: 'list',
          data: models.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'officeace' })),
        })
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = await readBody(req)
        let model = ''
        try {
          model = String((JSON.parse(body) as { model?: unknown }).model ?? '')
        } catch {
          /* 原样透传 */
        }
        const activeId = readActiveOfficeAceId()
        const ordered = readOfficeAceAccounts()
          .slice()
          .sort((a, b) => (officeAceAccountId(a) === activeId ? 0 : 1) - (officeAceAccountId(b) === activeId ? 0 : 1))
        const enabledOrdered = ordered.filter((a) => a.enabled !== false)
        const candidates = enabledOrdered.length > 0 ? enabledOrdered : ordered.length > 0 ? [ordered[0]] : [account]
        const tracker = officeAceUsageTracker()
        void tracker.load()
        const startedAt = Date.now()
        let lastStatus = 502
        let lastBody = JSON.stringify({ error: { code: 'all_accounts_failed', message: 'no OfficeAce account available' } })
        let lastRetryAfter: string | undefined
        const tried = new Set<string>()
        let clientClosed = false
        res.on('close', () => {
          clientClosed = true
        })

        for (;;) {
          const untried = candidates.filter((c) => !tried.has(officeAceAccountId(c)))
          if (untried.length === 0 || clientClosed) break
          const untriedIds = untried.map((c) => officeAceAccountId(c))
          const slot = await limiter.acquire(untriedIds, { maxWaitMs, isClosed: () => clientClosed })
          if (slot === null) {
            if (clientClosed) return
            tracker.noteFailure('concurrency_timeout', untriedIds[0])
            return json(res, 429, {
              error: {
                code: 'officeace_concurrency_limit',
                message: 'OfficeAce 本地并发槽位已满且排队超时（可在设置卡片果办「账号」页调高每账号并发上限）',
              },
            })
          }
          tried.add(slot.id)
          const rawAcct = untried.find((c) => officeAceAccountId(c) === slot.id) ?? untried[0]
          const acctId = officeAceAccountId(rawAcct)
          try {
            const acct = await ensureFresh(rawAcct, (next) => writeOfficeAceAccount(next, { activate: false }))
            // RPS 秒级速率限流（实测 ModelArts.81101 "per second"）：在同一本地槽位内原地退避重试最多 4 次，
            // 不把并发压力放大，也不把可自愈的瞬时 429 直接甩给用户。分钟级窗口则不长睡原地，交给换号/如实返回。
            let upstream: Response | undefined
            for (let rpsAttempt = 0; ; rpsAttempt++) {
              upstream = await chatFetch(acct, body)
              if (upstream.ok || rpsAttempt >= 4) break
              const peekText = await upstream.text().catch(() => '')
              if (officeAceRateLimitKind(upstream.status, peekText) !== 'rps') {
                // 非 rps 错误：把已读文本挂回上游结果供下方非 ok 分支记录，不丢失错误码。
                upstream = new Response(peekText, { status: upstream.status, headers: upstream.headers })
                break
              }
              const retryAfterSec = Number(upstream.headers.get('retry-after'))
              const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 10
                ? retryAfterSec * 1000
                : 1100 + Math.floor(Math.random() * 300)
              if (clientClosed) return
              await sleepMs(waitMs)
              if (clientClosed) return
            }
            if (!upstream) throw new Error('unreachable chatFetch state')
            if (!upstream.ok) {
              lastStatus = upstream.status
              lastBody = (await upstream.text().catch(() => '')) || JSON.stringify({ error: { code: 'upstream', message: `HTTP ${upstream.status}` } })
              const retryAfterHeader = upstream.headers.get('retry-after')
              lastRetryAfter = retryAfterHeader !== null && retryAfterHeader.trim() !== '' ? retryAfterHeader.trim() : undefined
              const concurrencyError = isOfficeAceConcurrencyError(upstream.status, lastBody)
              if (concurrencyError) {
                limiter.noteUpstreamCap(acctId, undefined, 'concurrency')
              } else if (upstream.status === 429) {
                // 分钟级速率窗口（或未说明窗口的 429）登记账号冷却：后续请求本地排队/换号，不再反复撞同一个限流口。
                const kind = officeAceRateLimitKind(upstream.status, lastBody)
                const cooldownMs = kind === 'rpm' ? retryAfterCooldownMs(upstream.headers, 60_000) : kind === 'rps' ? 2_000 : 20_000
                limiter.noteUpstreamCap(acctId, cooldownMs, kind === 'rpm' ? 'rpm' : kind === 'rps' ? 'rps' : 'rate')
              }
              const moreUntried = candidates.some((c) => !tried.has(officeAceAccountId(c)))
              const retryableStatus = upstream.status === 402 || upstream.status === 429 || upstream.status === 401 || upstream.status === 403 || upstream.status >= 500
              if ((retryableStatus || concurrencyError) && moreUntried) {
                continue
              }
              tracker.noteFailure(`http_${upstream.status}`, acctId)
              res.writeHead(upstream.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...(lastRetryAfter === undefined ? {} : { 'Retry-After': lastRetryAfter }),
              })
              res.end(lastBody)
              return
            }

            // 2xx 拿到流：槽位由外层 finally 在响应流读完/出错/换号后继续或退出时归还。
            tracker.noteRequest(acctId, model)
            res.writeHead(upstream.status, {
              'Content-Type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            })
            if (upstream.body) {
              const contentType = upstream.headers.get('content-type') ?? ''
              const isSse = contentType.toLowerCase().includes('text/event-stream')
              const decoder = new TextDecoder('utf-8')
              let lineBuf = ''
              let jsonBuf = ''
              let firstChunk = true
              const onUsage = (raw: Record<string, unknown>): void => {
                tracker.noteUsage(acctId, model, raw)
              }
              try {
                for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
                  if (res.writableEnded || res.destroyed) break
                  const buf = Buffer.from(chunk as Uint8Array)
                  if (firstChunk) {
                    firstChunk = false
                    tracker.noteLatency(Date.now() - startedAt)
                  }
                  const text = decoder.decode(buf, { stream: true })
                  if (isSse) {
                    lineBuf += text
                    let nl = lineBuf.indexOf('\n')
                    while (nl >= 0) {
                      scanSseUsageLine(lineBuf.slice(0, nl), onUsage)
                      lineBuf = lineBuf.slice(nl + 1)
                      nl = lineBuf.indexOf('\n')
                    }
                  } else if (jsonBuf.length < 4_000_000) {
                    jsonBuf += text
                  }
                  res.write(buf)
                }
              } finally {
                // 流读完或中途异常退出迭代器后，主动取消上游 body 以免挂起连接。
                try {
                  await upstream.body.cancel()
                } catch {
                  /* 流已消费完时 cancel 可能抛错，忽略 */
                }
              }
              const tail = decoder.decode()
              if (isSse) {
                lineBuf += tail
                if (lineBuf !== '') scanSseUsageLine(lineBuf, onUsage)
              } else if (!res.writableEnded) {
                jsonBuf += tail
                try {
                  const parsed = JSON.parse(jsonBuf) as { usage?: Record<string, unknown> | null }
                  if (parsed.usage) onUsage(parsed.usage)
                } catch {
                  /* 非 JSON 响应忽略 */
                }
              }
            }
            if (!res.writableEnded) res.end()
            return
          } catch (error) {
            if (tried.size < candidates.length && !clientClosed) continue
            tracker.noteFailure('network', acctId)
            if (!res.headersSent) {
              const msg = error instanceof Error ? error.message : String(error)
              return json(res, 502, { error: { code: 'upstream_network', message: msg } })
            }
            return
          } finally {
            // 流已读完（2xx return）/ 换号 continue / 异常 throw 都在这里归还槽位并唤醒本地排队请求。
            slot.release()
          }
        }
        if (clientClosed) return
        tracker.noteFailure(`http_${lastStatus}`, acctIdOfLast(candidates))
        res.writeHead(lastStatus, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...(lastRetryAfter === undefined ? {} : { 'Retry-After': lastRetryAfter }),
        })
        res.end(lastBody)
        return
      }
      json(res, 404, { error: { code: 'not_found', message: `no route ${req.method} ${url.pathname}` } })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      options.logger?.warn(`officeace shim: ${message}`)
      if (!res.headersSent) json(res, 502, { error: { code: 'upstream', message } })
      else res.end()
    }
  }

  return {
    ready,
    baseUrl: () => base,
    token: () => secret,
    close: async () => {
      await new Promise<void>((resolve) => {
        if (!server || !server.listening) return resolve()
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

function acctIdOfLast(list: readonly OfficeAceAccount[]): string | undefined {
  const last = list[list.length - 1]
  return last === undefined ? undefined : officeAceAccountId(last)
}
