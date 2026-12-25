/**
 * 把账号网关 `/models` 返回映射成 DSH 的 `CodeArtsModelInfo`（复用码道的目录类型，
 * 这样 adapter/shim 的目录逻辑可共用）。上下文上限、思考档位与视觉能力对齐官方客户端能力表。
 *
 * @module dsh-codearts/officeace/catalog
 */

import type { CodeArtsModelInfo } from '../catalog.ts'
import { officeAceModelCapability, officeAceThinkingStrengths } from './model-capabilities.ts'
import type { GatewayModel } from './upstream.ts'

const DEFAULT_CONTEXT = 131_072
const DEFAULT_MAX_OUTPUT = 32_768

const BRAND_TOKENS: Record<string, string> = {
  glm: 'GLM',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  openpangu: 'openPangu',
  minimax: 'MiniMax',
  qwen: 'Qwen',
}

/** 把 `glm-5.3-flash` / `kimi-k3.1-pro-highspeed` 之类网关小写 id 美化成 `GLM-5.3-Flash` / `Kimi-K3.1-Pro-Highspeed`。 */
export function formatOfficeAceModelName(id: string, upstreamName?: string): string {
  if (upstreamName && upstreamName.trim() !== '' && upstreamName !== id) return upstreamName
  return id
    .split('-')
    .map((tok) => {
      const lower = tok.toLowerCase()
      if (BRAND_TOKENS[lower] !== undefined) return BRAND_TOKENS[lower]
      return tok.length === 0 ? tok : tok.charAt(0).toUpperCase() + tok.slice(1)
    })
    .join('-')
}

export function toCatalogModels(list: readonly GatewayModel[]): CodeArtsModelInfo[] {
  const byLowerId = new Map<string, CodeArtsModelInfo>()
  for (const m of list) {
    if (m.status !== undefined && m.status !== 'active') continue
    const cap = officeAceModelCapability(m.id)
    const gwContext = Number(m.max_input_tokens ?? m.context_length ?? 0) || 0
    const context = cap?.contextLength ?? (gwContext || DEFAULT_CONTEXT)
    const maxTokens = Number(m.max_output_tokens ?? 0) || cap?.maxOutputTokens || DEFAULT_MAX_OUTPUT
    const strengths = officeAceThinkingStrengths(m.id)
    const item: CodeArtsModelInfo = {
      id: m.id,
      name: formatOfficeAceModelName(m.id, m.name),
      contextWindow: context,
      maxTokens,
      supportsImages: cap?.supportsImages === true,
      ...(strengths !== undefined ? { thinking: { strengths, ...(cap?.defaultLevel ? { default: cap.defaultLevel } : {}) } } : {}),
    }
    const key = m.id.toLowerCase()
    const prev = byLowerId.get(key)
    // 同 id 大小写重复（如 glm-5.4 与 GLM-5.4）只保留上下文更大的一个
    if (prev === undefined || item.contextWindow > prev.contextWindow) byLowerId.set(key, item)
  }
  return Array.from(byLowerId.values())
}

/**
 * 不在官方费率表里、但出现在网关 `/models` 中的内部路由别名（`*-router`），不属于真实可直调型号。
 */
export function isOfficeAceExtraNoise(id: string): boolean {
  return /(?:^|-)router(?:$|-)/i.test(id)
}

/** 归一化网关 id：`-zx` 渠道后缀在去掉后缀后有官方倍率时归一；历史别名 `deepseek-v4-flash` 指向官方 `0731`。 */
function resolveOfficeAceModelId(rawId: string, rateSet: ReadonlySet<string>): { id: string; isZx: boolean } {
  const t = rawId.trim()
  const lower = t.toLowerCase()
  if (lower.endsWith('-zx') && rateSet.has(lower.slice(0, -3))) {
    return { id: t.slice(0, -3), isZx: true }
  }
  if (lower === 'deepseek-v4-flash' && rateSet.has('deepseek-v4-flash-0731')) {
    return { id: 'deepseek-v4-flash-0731', isZx: false }
  }
  return { id: t, isZx: false }
}

/**
 * 主模型池与额外候选池划分（不写死型号白名单）：
 *  - `main` = 同时出现在官方费率表 `model-token-rates` 和网关 `/models` 里的型号（官方后端一上架新预置自动跟进）。
 *  - `extra` = 网关 `/models` 下发、但不在官方费率表里的型号（剔除 `*-router` 内部路由），供用户在设置卡片里自行挑选。
 *
 * 两组内部都按小写 id 去重（`-zx` 与非 `-zx` 同时存在时优先非 `-zx`），`id` 保留可直接用于对话的网关 id。
 */
export function partitionOfficeAceModels(
  list: readonly GatewayModel[],
  rateCost: Readonly<Record<string, number>>,
): { main: GatewayModel[]; extra: GatewayModel[] } {
  const rateRank = new Map<string, number>()
  let rank = 0
  for (const [key, val] of Object.entries(rateCost)) {
    if (!Number.isFinite(val)) continue
    const k = key.trim().toLowerCase()
    if (k !== '' && !rateRank.has(k)) rateRank.set(k, rank++)
  }
  const rateSet = new Set(rateRank.keys())

  type Item = { model: GatewayModel; isZx: boolean; preferLowerId: boolean }
  const mainMap = new Map<string, Item>()
  const extraMap = new Map<string, Item>()

  for (const m of list) {
    if (m.status !== undefined && m.status !== 'active') continue
    const rawId = typeof m.id === 'string' ? m.id.trim() : ''
    if (rawId === '') continue
    const { id, isZx } = resolveOfficeAceModelId(rawId, rateSet)
    const key = id.toLowerCase()
    const isMain = rateSet.has(key)
    if (!isMain && isOfficeAceExtraNoise(id)) continue
    const ctx = Number(m.max_input_tokens ?? m.context_length ?? 0) || 0
    const cand: Item = { model: { ...m, id }, isZx, preferLowerId: rawId === key }
    const map = isMain ? mainMap : extraMap
    const prev = map.get(key)
    if (prev === undefined) {
      map.set(key, cand)
      continue
    }
    const prevCtx = Number(prev.model.max_input_tokens ?? prev.model.context_length ?? 0) || 0
    if ((prev.isZx && !isZx) || (prev.isZx === isZx && prev.preferLowerId === cand.preferLowerId && ctx > prevCtx) || (prev.isZx === isZx && !prev.preferLowerId && cand.preferLowerId)) {
      map.set(key, cand)
    }
  }

  const main = Array.from(mainMap.values()).map((x) => x.model)
  main.sort((a, b) => {
    const ra = rateRank.get(a.id.toLowerCase()) ?? Number.MAX_SAFE_INTEGER
    const rb = rateRank.get(b.id.toLowerCase()) ?? Number.MAX_SAFE_INTEGER
    return ra !== rb ? ra - rb : a.id.localeCompare(b.id)
  })
  const extra = Array.from(extraMap.values()).map((x) => x.model)
  extra.sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()))
  return { main, extra }
}
