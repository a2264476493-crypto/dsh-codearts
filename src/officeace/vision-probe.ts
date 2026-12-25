/**
 * OfficeAce 模型能力自动探测与本地缓存（视觉 + 未知型号的思考档位）。
 *
 * 背景：码道接口直接下发 `supports_images`；果办网关 `/v2/models` 只给部分型号的上下文/输出字段，
 * 不下发视觉标记，也不下发模型的思考档位列表（官方客户端把两者写死在安装包里）。为减少手工维护：
 *  - 只对「外层已启用的模型」后台串行探测（未勾选候选不烧积分）；
 *  - 缓存键带网关 `version` 字段：华为换模型版本号后缓存自动失效重测；
 *  - 视觉判真：HTTP 200 且回复内容真的含「红/red」才算支持（挡假视觉）；400 明确拒图判不支持；
 *    429/5xx/超时/401 一律返回 null 不判死，10 分钟后重试；
 *  - 思考档位（仅对静态官方表未收录的新型号）：裸 `max_tokens:16` 请求（不走 fitChatBody 的 +1024 余量，
 *    单次输出严格封顶 16 token）逐个实测 `low/medium/high/max` 是否返回 200，再用 `thinking:disabled`
 *    实测能否关闭，写入缓存并注入统一能力查询（目录与 `normalizeOfficeAceChatThinking` 同步生效）；
 *  - 优先级：视觉实测缓存 > 官方静态表初值；思考档位静态官方表优先，静态表缺失的新型号用实测表。
 *
 * @module dsh-codearts/officeace/vision-probe
 */

import { deflateSync } from 'node:zlib'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { USER_AGENT, type OfficeAceAccount } from './protocol.ts'
import { chatFetch, baseUrlOf, basicOf } from './upstream.ts'
import {
  setProbedOfficeAceCapabilities,
  officeAceStaticModelCapability,
  type OfficeAceModelCapability,
} from './model-capabilities.ts'

const PROBE_GAP_MS = 5_000
const RETRY_COOLDOWN_MS = 10 * 60_000
const MAX_CACHE_ENTRIES = 200
const THINKING_CANDIDATE_EFFORTS = ['low', 'medium', 'high', 'max'] as const

export interface OfficeAceVisionProbeRecord {
  id: string
  version: string
  supportsImages: boolean
  checkedAt: number
  /** 未知型号实测出的推理档位（含 `off`，若支持关闭）。 */
  thinkingStrengths?: string[]
  /** 不含 `off` 的档位列表。 */
  thinkingLevels?: string[]
  thinkingDefault?: string
  supportsDisableReasoning?: boolean
  thinkingEffortOnly?: boolean
}

interface ProbeStoreFile {
  records: Record<string, OfficeAceVisionProbeRecord>
}

export type OfficeAceVisionProbeVerdict = 'yes' | 'no' | 'retry'

function home(): string {
  return process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
}

export function officeAceVisionProbePath(): string {
  return join(home(), '.officeace-model-probe.json')
}

/** 缓存键：型号（小写）+ 网关模型版本号；版本变化自动视为未测。 */
export function officeAceProbeCacheKey(id: string, version?: string): string {
  const v = typeof version === 'string' && version.trim() !== '' ? version.trim() : 'default'
  return `${id.trim().toLowerCase()}@${v}`
}

let memCache: { mtimeMs: number; records: Record<string, OfficeAceVisionProbeRecord> } | undefined

function readStore(): Record<string, OfficeAceVisionProbeRecord> {
  const file = officeAceVisionProbePath()
  try {
    if (!existsSync(file)) {
      memCache = undefined
      return {}
    }
    const statMtime = statSync(file).mtimeMs
    if (memCache !== undefined && memCache.mtimeMs === statMtime) return memCache.records
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ProbeStoreFile
    const records = parsed && typeof parsed.records === 'object' && parsed.records !== null ? parsed.records : {}
    memCache = { mtimeMs: statMtime, records }
    return records
  } catch {
    return {}
  }
}

/** 合并写入指定 key（不删其他版本/通配记录，避免手动测试抹掉已实测的思考档位）。 */
function mergeRecord(key: string, patch: OfficeAceVisionProbeRecord): void {
  const current = { ...readStore() }
  current[key] = { ...current[key], ...patch }
  const entries = Object.values(current).sort((a, b) => b.checkedAt - a.checkedAt).slice(0, MAX_CACHE_ENTRIES)
  const next: Record<string, OfficeAceVisionProbeRecord> = {}
  for (const e of entries) next[officeAceProbeCacheKey(e.id, e.version)] = e
  try {
    writeFileSync(officeAceVisionProbePath(), JSON.stringify({ records: next }, null, 2), 'utf8')
    memCache = undefined
  } catch {
    /* 落盘失败不影响本次内存生效 */
  }
}

function refreshProbedCapabilitiesFromStore(): void {
  setProbedOfficeAceCapabilities(loadProbedOfficeAceCapabilities())
}

/** 纯函数：按缓存解析视觉标记，未命中用 fallback。 */
export function resolveOfficeAceSupportsImagesFromRecords(
  records: Readonly<Record<string, OfficeAceVisionProbeRecord>>,
  id: string,
  version: string | undefined,
  fallback: boolean,
): boolean {
  const rec = records[officeAceProbeCacheKey(id, version)]
  if (rec && typeof rec.supportsImages === 'boolean') return rec.supportsImages
  const lower = id.trim().toLowerCase()
  const wildcard = Object.values(records).find((r) => r.id.toLowerCase() === lower && r.version === '')
  return wildcard && typeof wildcard.supportsImages === 'boolean' ? wildcard.supportsImages : fallback
}

export function resolveOfficeAceSupportsImages(id: string, version: string | undefined, fallback: boolean): boolean {
  return resolveOfficeAceSupportsImagesFromRecords(readStore(), id, version, fallback)
}

let cachedRedPngDataUri: string | undefined

function crc32(buf: Buffer): number {
  let c = 0
  let crc = 0xffffffff
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/** 生成 32×32 纯红 PNG 的 data URI（确定性生成，不引外部资源）。 */
export function officeAceTestRedPngDataUri(): string {
  if (cachedRedPngDataUri !== undefined) return cachedRedPngDataUri
  const W = 32
  const H = 32
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0)
  ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((1 + W * 3) * H)
  for (let y = 0; y < H; y++) {
    const base = y * (1 + W * 3)
    raw[base] = 0
    for (let x = 0; x < W; x++) {
      const o = base + 1 + x * 3
      raw[o] = 255
      raw[o + 1] = 0
      raw[o + 2] = 0
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  cachedRedPngDataUri = `data:image/png;base64,${png.toString('base64')}`
  return cachedRedPngDataUri
}

export function buildOfficeAceVisionProbeBody(modelId: string): string {
  return JSON.stringify({
    model: modelId,
    stream: false,
    max_tokens: 32,
    reasoning_effort: 'low',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: officeAceTestRedPngDataUri() } },
          { type: 'text', text: '图片的主色是什么？只回答颜色名称，例如：红色' },
        ],
      },
    ],
  })
}

function extractAssistantText(json: any): string {
  const content = json?.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join(' ')
  }
  return ''
}

/** 纯函数：判定单次探测结果；`retry` 不落盘，避免把限流或网络抖动误记为无视觉。 */
export function classifyOfficeAceVisionProbe(status: number, bodyText: string): OfficeAceVisionProbeVerdict {
  if (status === 200) {
    try {
      const text = extractAssistantText(JSON.parse(bodyText))
      return /红|red/i.test(text) ? 'yes' : 'no'
    } catch {
      return 'retry'
    }
  }
  if (status === 429 || status === 408 || status === 401 || status === 403 || status >= 500 || status < 400) return 'retry'
  if (/image|vision|multimodal|modalit|image_url/i.test(bodyText)) return 'no'
  return 'retry'
}

/** 原始小请求（不经过 fitChatBody 的 max_tokens 加余量），把单次输出严格限制在给定值内。 */
async function rawTinyChatFetch(
  account: OfficeAceAccount,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrlOf(account)}/chat/completions`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: basicOf(account),
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ stream: false, ...body }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await res.text().catch(() => '')
  return { status: res.status, text }
}

/** 立即对单个模型执行一次视觉探测并落盘；返回 true/false，遇到可重试失败返回 null。 */
export async function probeOfficeAceVisionOnce(
  account: OfficeAceAccount,
  modelId: string,
  version?: string,
): Promise<boolean | null> {
  const res = await chatFetch(account, buildOfficeAceVisionProbeBody(modelId), AbortSignal.timeout(60_000))
  const text = await res.text().catch(() => '')
  const verdict = classifyOfficeAceVisionProbe(res.status, text)
  if (verdict === 'retry') return null
  const supportsImages = verdict === 'yes'
  mergeRecord(officeAceProbeCacheKey(modelId, version), {
    id: modelId,
    version: version ?? '',
    supportsImages,
    checkedAt: Date.now(),
  })
  return supportsImages
}

/** 把实测思考结果映射为能力对象（无多级档位且不能关闭时返回 undefined，不注册空能力）。 */
export function buildProbedThinkingCapability(input: {
  levels: readonly string[]
  canDisable: boolean
  effortOnly: boolean
}): { capability?: OfficeAceModelCapability; strengths?: string[]; defaultLevel?: string } {
  const levels = [...input.levels]
  if (levels.length === 0 && !input.canDisable) return {}
  const defaultLevel = levels.includes('low') ? 'low' : (levels[0] ?? '')
  const strengths = levels.length === 0 ? undefined : (input.canDisable ? ['off', ...levels] : [...levels])
  return {
    capability: {
      levels,
      defaultLevel,
      supportsDisableReasoning: input.canDisable,
      contextLength: undefined,
      supportsImages: false,
      ...(input.effortOnly ? { effortOnly: true } : {}),
    },
    ...(strengths !== undefined ? { strengths } : {}),
    defaultLevel,
  }
}

/** 从缓存加载所有实测思考档位，供 `setProbedOfficeAceCapabilities` 注入。 */
export function loadProbedOfficeAceCapabilities(): Record<string, OfficeAceModelCapability> {
  const out: Record<string, OfficeAceModelCapability> = {}
  const records = Object.values(readStore()).sort((a, b) => a.checkedAt - b.checkedAt)
  for (const r of records) {
    if (officeAceStaticModelCapability(r.id) !== undefined) continue
    if (!Array.isArray(r.thinkingStrengths)) continue
    const canDisable = r.supportsDisableReasoning === true || r.thinkingStrengths.includes('off')
    const levels = Array.isArray(r.thinkingLevels)
      ? r.thinkingLevels
      : r.thinkingStrengths.filter((s) => s !== 'off')
    const built = buildProbedThinkingCapability({ levels, canDisable, effortOnly: r.thinkingEffortOnly === true })
    if (built.capability !== undefined) out[r.id.toLowerCase()] = built.capability
  }
  return out
}

/**
 * 实测未知型号的可用思考档位：16-token 封顶裸请求逐个试 `low/medium/high/max` 与 `thinking:disabled`。
 * 全部成功返回结果；任一请求遇 429/5xx/网络错误返回 null（整组重试，不缓存残缺结果）。
 */
export async function probeOfficeAceThinkingOnce(
  account: OfficeAceAccount,
  modelId: string,
  version?: string,
): Promise<boolean> {
  const effortOnly = /kimi/i.test(modelId)
  const baseBody = { model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }
  const levels: string[] = []

  for (const lv of THINKING_CANDIDATE_EFFORTS) {
    const body: Record<string, unknown> = { ...baseBody, reasoning_effort: lv }
    if (!effortOnly) body.thinking = { type: 'enabled' }
    const r = await rawTinyChatFetch(account, body)
    if (r.status === 200) levels.push(lv)
    else if (r.status !== 400) return false
    await new Promise((res) => setTimeout(res, 1_500))
  }

  let canDisable = false
  if (!effortOnly) {
    const r = await rawTinyChatFetch(account, { ...baseBody, thinking: { type: 'disabled' } })
    if (r.status === 200) canDisable = true
    else if (r.status !== 400) return false
  }

  const built = buildProbedThinkingCapability({ levels, canDisable, effortOnly })
  const key = officeAceProbeCacheKey(modelId, version)
  const prev = readStore()[key]
  const prevSupportsImages = prev?.supportsImages
  mergeRecord(key, {
    id: modelId,
    version: version ?? '',
    supportsImages: prevSupportsImages ?? false,
    ...(built.strengths !== undefined ? { thinkingStrengths: built.strengths } : { thinkingStrengths: [] }),
    thinkingLevels: [...levels],
    thinkingDefault: built.defaultLevel ?? '',
    supportsDisableReasoning: canDisable,
    thinkingEffortOnly: effortOnly,
    checkedAt: Date.now(),
  })
  refreshProbedCapabilitiesFromStore()
  return true
}

/** 后台黑名单复测用：16-token 封顶裸请求，只取 HTTP 状态码（401/404 直接返回、0 推理 token）。 */
export async function pingOfficeAceModelStatus(account: OfficeAceAccount, modelId: string): Promise<number> {
  const r = await rawTinyChatFetch(account, {
    model: modelId,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 16,
  })
  return r.status
}

export interface OfficeAceVisionProbeScheduler {
  schedule(models: readonly { id: string; version?: string }[]): void
  dispose(): void
}

/** 后台串行探测队列：视觉补测 + 未知型号思考档位补测，间隔 5s 防限流，失败退避 10 分钟。 */
export function createOfficeAceVisionProbeScheduler(options: {
  getAccount: () => OfficeAceAccount | undefined
  onUpdated: () => void
  gapMs?: number
}): OfficeAceVisionProbeScheduler {
  const gap = options.gapMs ?? PROBE_GAP_MS
  const queue: Array<{ id: string; version?: string; key: string }> = []
  const queuedKeys = new Set<string>()
  const inflightKeys = new Set<string>()
  const retryAfter = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let disposed = false

  const needsProbe = (id: string, key: string, store: Record<string, OfficeAceVisionProbeRecord>): boolean => {
    const rec = store[key]
    if (rec === undefined) return true
    if (officeAceStaticModelCapability(id) === undefined && rec.thinkingStrengths === undefined) return true
    return false
  }

  const tick = async (): Promise<void> => {
    if (disposed) return
    const now = Date.now()
    while (queue.length > 0 && (retryAfter.get(queue[0].key) ?? 0) > now) queue.shift()
    const job = queue.shift()
    if (job === undefined) {
      running = false
      return
    }
    queuedKeys.delete(job.key)
    inflightKeys.add(job.key)
    const account = options.getAccount()
    if (account === undefined) {
      inflightKeys.delete(job.key)
      running = false
      return
    }

    let okAll = true
    let changed = false
    try {
      const key = officeAceProbeCacheKey(job.id, job.version)
      const hasVision = readStore()[key]?.supportsImages !== undefined
      if (!hasVision) {
        const v = await probeOfficeAceVisionOnce(account, job.id, job.version)
        if (v === null) okAll = false
        else changed = true
      }
      const hasThinking = readStore()[key]?.thinkingStrengths !== undefined
      if (okAll && officeAceStaticModelCapability(job.id) === undefined && !hasThinking) {
        const t = await probeOfficeAceThinkingOnce(account, job.id, job.version)
        if (!t) okAll = false
        else changed = true
      }
      refreshProbedCapabilitiesFromStore()
    } catch {
      okAll = false
    }

    inflightKeys.delete(job.key)
    if (!okAll) retryAfter.set(job.key, Date.now() + RETRY_COOLDOWN_MS)
    if (changed && !disposed) {
      try {
        options.onUpdated()
      } catch {
        /* ignore */
      }
    }

    if (disposed) {
      running = false
      return
    }
    timer = setTimeout(() => void tick(), gap)
    ;(timer as { unref?: () => void }).unref?.()
  }

  return {
    schedule(models) {
      if (disposed) return
      const store = readStore()
      const now = Date.now()
      for (const m of models) {
        if (!m || typeof m.id !== 'string' || m.id.trim() === '') continue
        const key = officeAceProbeCacheKey(m.id, m.version)
        if (!needsProbe(m.id, key, store) || queuedKeys.has(key) || inflightKeys.has(key)) continue
        if ((retryAfter.get(key) ?? 0) > now) continue
        queuedKeys.add(key)
        queue.push({ id: m.id, version: m.version, key })
      }
      if (!running && queue.length > 0) {
        running = true
        timer = setTimeout(() => void tick(), 2_000)
        ;(timer as { unref?: () => void }).unref?.()
      }
    },
    dispose() {
      disposed = true
      queue.length = 0
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}
