/**
 * OfficeAce 账号网关上的调用：
 *  - 模型列表 / 对话：`<base>/models`、`<base>/chat/completions`（OpenAI 兼容 + Basic）；
 *  - 订阅/积分：账号网关 host 上 `/v1/subscription`（V11 签名）、`/v1/subscription/bonus/claim`。
 *
 * @module dsh-codearts/officeace/upstream
 */

import { DEFAULT_GATEWAY, USER_AGENT, type OfficeAceAccount } from './protocol.ts'
import { signV11 } from './signer.ts'
import { parseOfficeAceRateRules, type OfficeAceRateRule } from './rates.ts'
import { normalizeOfficeAceChatThinking } from './model-capabilities.ts'

/** 账号网关 base（以 /v2 结尾）；没记就用默认网关。 */
export function baseUrlOf(a: OfficeAceAccount): string {
  const base = String(a.baseUrl ?? '').replace(/\/+$/, '')
  return base || `${DEFAULT_GATEWAY}/v2`
}

/** 订阅 API 所在的 host（base 去掉 /v2 之类版本尾巴）。 */
export function hostOf(a: OfficeAceAccount): string {
  return baseUrlOf(a).replace(/\/v\d+\/?$/, '')
}

/** 对话的 Authorization 头：Basic(appKey:appSecret)。 */
export function basicOf(a: OfficeAceAccount): string {
  if (a.appKey && a.appSecret) return 'Basic ' + Buffer.from(`${a.appKey}:${a.appSecret}`).toString('base64')
  return ''
}

export interface GatewayModel {
  id: string
  name?: string
  context_length?: number | null
  max_input_tokens?: number | null
  max_output_tokens?: number | null
  status?: string
  /** 网关模型版本号（如 "1796050865"、"20261017"）；用于视觉探测缓存随版本失效。 */
  version?: string
}

/** 问账号网关要模型清单（OpenAI `/models` 形状）。 */
export async function liveModels(a: OfficeAceAccount, signal?: AbortSignal): Promise<GatewayModel[]> {
  const res = await fetch(`${baseUrlOf(a)}/models`, {
    headers: { Accept: 'application/json', Authorization: basicOf(a), 'User-Agent': USER_AGENT },
    signal: signal ?? AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`OfficeAce 模型列表 HTTP ${res.status}`)
  const doc: any = await res.json().catch(() => ({}))
  const list: any[] = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc) ? doc : []
  return list
    .map((m) => (typeof m === 'string' ? { id: m } : m))
    // /models 会列出一些网关实际不接受的名字（如 *test*、qwen3-32b，聊天会 404
    // ModelArts.81009）。这里先滤掉明显不可用的，减少用户选到就报错。
    .filter((m) => typeof m?.id === 'string' && !/(^|[-_])test([-_]|$)/i.test(m.id) && m.id !== 'qwen3-32b')
    .filter((m): m is GatewayModel => Boolean(m && typeof m.id === 'string' && m.id))
}

export interface ControlResult {
  status: number
  ok: boolean
  json: any
  text: string
}

function credentialOf(a: OfficeAceAccount) {
  return { accessKey: a.access, secretKey: a.secret, securityToken: a.securityToken, projectId: a.projectId }
}

async function controlCall(
  a: OfficeAceAccount,
  method: string,
  path: string,
  bodyText?: string,
  signal?: AbortSignal,
): Promise<ControlResult> {
  const url = hostOf(a) + path
  const headers = signV11({
    method,
    url,
    credential: credentialOf(a),
    headers: { 'x-subscription-type': 'v2' },
    ...(bodyText === undefined ? {} : { bodyText, contentType: 'application/json' }),
  })
  const res = await fetch(url, {
    method,
    headers,
    ...(bodyText === undefined ? {} : { body: bodyText }),
    signal: signal ?? AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* ignore */
  }
  return { status: res.status, ok: res.ok, json, text }
}

/** 订阅与积分（账号网关 host 上，V11 签名）。 */
export async function subscriptionOf(a: OfficeAceAccount, signal?: AbortSignal): Promise<any> {
  return (await controlCall(a, 'GET', '/v1/subscription', undefined, signal)).json
}

/** 官方积分消费流水（`/v1/subscription/usage`，返回 `{ items: [{ created_at, consumed_amount, total_token }] }`，最近约 10 个小时桶）。 */
export async function subscriptionUsageOf(a: OfficeAceAccount, signal?: AbortSignal): Promise<any> {
  return (await controlCall(a, 'GET', '/v1/subscription/usage', undefined, signal)).json
}

/** 模型倍率：`model_name -> cost_coefficient`（如 0.18）。 */
export interface OfficeAceTokenRateTable {
  /** `model_name -> cost_coefficient` 顶层基准倍率。 */
  cost: Record<string, number>
  /** `model_name -> credit_cost_rules` 分时段规则（含夜间优惠等）。 */
  rules: Record<string, OfficeAceRateRule[]>
}

/** 拉取 `/v1/model-token-rates`，同时保留顶层基准倍率与 `credit_cost_rules` 分时段规则。 */
export async function modelTokenRates(a: OfficeAceAccount, signal?: AbortSignal): Promise<OfficeAceTokenRateTable> {
  const url = hostOf(a) + '/v1/model-token-rates'
  const headers = signV11({
    method: 'GET',
    url,
    credential: { accessKey: a.access, secretKey: a.secret, securityToken: a.securityToken, projectId: a.projectId },
    headers: { 'x-subscription-type': 'v2' },
  })
  const res = await fetch(url, { headers, signal: signal ?? AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`OfficeAce 倍率 HTTP ${res.status}`)
  const doc: any = await res.json().catch(() => ({}))
  const list: any[] = Array.isArray(doc?.models) ? doc.models : []
  const cost: Record<string, number> = {}
  const rules: Record<string, OfficeAceRateRule[]> = {}
  for (const m of list) {
    const name = String(m?.model_name ?? '').trim()
    if (name === '') continue
    const coef = Number(m?.cost_coefficient)
    if (Number.isFinite(coef)) cost[name] = coef
    const r = parseOfficeAceRateRules(m?.credit_cost_rules ?? m?.creditCostRules)
    if (r.length > 0) rules[name] = r
  }
  return { cost, rules }
}

export async function modelRates(a: OfficeAceAccount, signal?: AbortSignal): Promise<Record<string, number>> {
  return (await modelTokenRates(a, signal)).cost
}

/** 领取当日签到 / 新人礼（幂等 POST，返回更新后的订阅）。 */
export async function claimBonus(a: OfficeAceAccount, signal?: AbortSignal): Promise<ControlResult> {
  return controlCall(a, 'POST', '/v1/subscription/bonus/claim', '{}', signal)
}

/** 网关把 max_tokens 当作「推理 + 回答」总预算，推理模型会全花在思考上，给一点余量。 */
const TINY_MAX_TOKENS = 16
const THINKING_ALLOWANCE = 1024

/** 按 OfficeAce 网关的脾气修补 chat body（不改 stream，交给上游按原样流式返回）。 */
export function fitChatBody(body: string): string {
  let b: any
  try {
    b = JSON.parse(body)
  } catch {
    return body
  }
  if (b === null || typeof b !== 'object' || !Array.isArray(b.messages)) return body
  normalizeOfficeAceChatThinking(String(b.model ?? ''), b)
  const given = Number(b.max_tokens)
  if (Number.isFinite(given) && given >= TINY_MAX_TOKENS) b.max_tokens = given + THINKING_ALLOWANCE
  if (typeof b.temperature === 'number') b.temperature = Math.min(2, Math.max(0, b.temperature))
  if (typeof b.top_p === 'number') b.top_p = Math.min(1, Math.max(0, b.top_p))
  if (b.stream === true && b.stream_options === undefined) b.stream_options = { include_usage: true }
  return JSON.stringify(b)
}

/** 转发一次对话请求到账号网关（OpenAI 兼容 + Basic）。 */
export async function chatFetch(a: OfficeAceAccount, body: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrlOf(a)}/chat/completions`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: basicOf(a),
      'User-Agent': USER_AGENT,
    },
    body: fitChatBody(body),
    signal,
  })
}
