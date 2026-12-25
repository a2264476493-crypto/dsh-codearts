/**
 * OfficeAce 本机 loopback shim：给 pi-ai `openai-completions` 用的 OpenAI 兼容端点。
 *
 * 认证：随机 Bearer secret（仅本进程内存，loopback 校验）。
 * 路由：`GET /v1/models`（拉上游实时模型并回灌 catalog）、`POST /v1/chat/completions`。
 * 多账号：按「当前 active 优先、其余启用账号随后」依次尝试；401/402/403/429 换下一个账号。
 * 用量记账：复用码道 `CodeArtsUsageTracker`（请求数、token、小时、首字延迟、失败数），独立账本。
 *
 * @module dsh-codearts/officeace/shim
 */

import { randomBytes } from 'node:crypto'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { OfficeAceAccount } from './protocol.ts'
import { officeAceAccountId, readActiveOfficeAceId, readOfficeAceAccounts, writeOfficeAceAccount } from './store.ts'
import { ensureFresh } from './login.ts'
import { chatFetch, liveModels, type GatewayModel } from './upstream.ts'
import { officeAceUsageTracker } from './usage.ts'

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

        for (let i = 0; i < candidates.length; i += 1) {
          const rawAcct = candidates[i]
          const acctId = officeAceAccountId(rawAcct)
          const acct = await ensureFresh(rawAcct, (next) => writeOfficeAceAccount(next, { activate: false }))
          let upstream: Response
          try {
            upstream = await chatFetch(acct, body)
          } catch (error) {
            if (i < candidates.length - 1) continue
            tracker.noteFailure('network', acctId)
            throw error
          }
          if (upstream.ok) {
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
              for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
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
              const tail = decoder.decode()
              if (isSse) {
                lineBuf += tail
                if (lineBuf !== '') scanSseUsageLine(lineBuf, onUsage)
              } else {
                jsonBuf += tail
                try {
                  const parsed = JSON.parse(jsonBuf) as { usage?: Record<string, unknown> | null }
                  if (parsed.usage) onUsage(parsed.usage)
                } catch {
                  /* 非 JSON 响应忽略 */
                }
              }
            }
            res.end()
            return
          }
          lastStatus = upstream.status
          lastBody = (await upstream.text().catch(() => '')) || JSON.stringify({ error: { code: 'upstream', message: `HTTP ${upstream.status}` } })
          if ((upstream.status === 402 || upstream.status === 429 || upstream.status === 401 || upstream.status === 403) && i < candidates.length - 1) {
            continue
          }
          tracker.noteFailure(`http_${upstream.status}`, acctId)
          res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(lastBody)
          return
        }
        tracker.noteFailure(`http_${lastStatus}`, acctIdOfLast(candidates))
        res.writeHead(lastStatus, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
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
