/**
 * 把账号网关 `/models` 返回映射成 DSH 的 `CodeArtsModelInfo`（复用码道的目录类型，
 * 这样 adapter/shim 的目录逻辑可共用）。OfficeAce 均为纯文本模型。
 *
 * @module dsh-codearts/officeace/catalog
 */

import type { CodeArtsModelInfo } from '../catalog.ts'
import type { GatewayModel } from './upstream.ts'

const DEFAULT_CONTEXT = 131_072
const DEFAULT_MAX_OUTPUT = 32_768

const BRAND_TOKENS: Record<string, string> = {
  glm: 'GLM',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  openpangu: 'OpenPangu',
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
    const context = Number(m.max_input_tokens ?? m.context_length ?? 0) || DEFAULT_CONTEXT
    const maxTokens = Number(m.max_output_tokens ?? 0) || DEFAULT_MAX_OUTPUT
    const item: CodeArtsModelInfo = {
      id: m.id,
      name: formatOfficeAceModelName(m.id, m.name),
      contextWindow: context,
      maxTokens,
      supportsImages: false,
    }
    const key = m.id.toLowerCase()
    const prev = byLowerId.get(key)
    // 同 id 大小写重复（如 glm-5.4 与 GLM-5.4）只保留上下文更大的一个
    if (prev === undefined || item.contextWindow > prev.contextWindow) byLowerId.set(key, item)
  }
  return Array.from(byLowerId.values())
}

/**
 * 官方果办「预置模型」白名单（`$t`）及其标准展示名映射（`fo`）。
 * 网关 `/models` 会下发大量内部渠道/实验型号（如 `glm-5.4`、`deepseek-v4.1-flash-0930`、`*-router`），
 * 官方软件只展示这份白名单与网关 `/models` 实际返回的交集。
 */
const OFFICEACE_PRESET_NAMES: Readonly<Record<string, string>> = {
  'glm-5': 'GLM-5',
  'glm-5.2': 'GLM-5.2',
  'glm-5.3': 'GLM-5.3',
  'glm-5.3-flash': 'GLM-5.3-Flash',
  'deepseek-v4-flash-0731': 'DeepSeek-V4-Flash-0731',
  'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4.1-flash-1017': 'DeepSeek-V4.1-Flash-1017',
  'kimi-k3': 'Kimi-K3',
  'kimi-k3.1-pro-highspeed': 'Kimi-K3.1-Pro-Highspeed',
  'openpangu-2.1-pro': 'openPangu-2.1-Pro',
}

const PRESET_DISPLAY_SET = new Set<string>(Object.values(OFFICEACE_PRESET_NAMES))
const PRESET_UPPER_IDS = new Set<string>(Object.keys(OFFICEACE_PRESET_NAMES).map((k) => k.toUpperCase()))
/** 别名归一（官方 `Ao`）。 */
const PRESET_ID_ALIASES: Readonly<Record<string, string>> = {
  'deepseek-v4-flash': 'deepseek-v4-flash-0731',
}
/** 官方 `uo` 锚点插入顺序。 */
const PRESET_ORDER_AFTER: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['GLM-5.3', ['GLM-5.2']],
  ['GLM-5.2', ['GLM-5.3-Flash', 'Kimi-K3', 'Kimi-K3.1-Pro-Highspeed']],
]
/** 官方 `po` 置尾型号顺序（官方 `Bt`）。 */
const PRESET_TAIL_NAMES = ['DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash-1017', 'openPangu-2.1-Pro'] as const

function stripWhitelistedZx(id: string): string {
  const t = id.trim()
  if (t.toLowerCase().endsWith('-zx') && PRESET_UPPER_IDS.has(t.slice(0, -3).toUpperCase())) {
    return t.slice(0, -3)
  }
  return t
}

function orderPresetModels(models: Array<{ displayName: string; id: string }>): void {
  for (const [anchor, followers] of PRESET_ORDER_AFTER) {
    const picked: Array<{ displayName: string; id: string }> = []
    for (const name of followers) {
      for (const m of models) {
        if (m.displayName === name && !picked.includes(m)) picked.push(m)
      }
    }
    if (picked.length === 0) continue
    const chosen = new Set(picked)
    const rest = models.filter((m) => !chosen.has(m))
    const anchorIdx = rest.findIndex((m) => m.displayName === anchor)
    if (anchorIdx < 0) continue
    rest.splice(anchorIdx + 1, 0, ...picked)
    models.splice(0, models.length, ...rest)
  }
  const tail: Array<{ displayName: string; id: string }> = []
  for (const name of PRESET_TAIL_NAMES) {
    for (const m of models) {
      if (m.displayName === name && !tail.includes(m)) tail.push(m)
    }
  }
  if (tail.length === 0) return
  const chosen = new Set(tail)
  const rest = models.filter((m) => !chosen.has(m))
  models.splice(0, models.length, ...rest, ...tail)
}

/**
 * 把网关 `/models` 列表收敛为官方果办预置模型列表（白名单 + `-zx` 归一 + 别名映射 +
 * 官方展示名 + 官方排序 + 按网关 id 去重，非 `-zx` 优先）。返回项的 `name` 即官方展示名，
 * `id` 为可直接发给上游聊天的网关 model id。
 */
export function toOfficeAcePresetModels(list: readonly GatewayModel[]): GatewayModel[] {
  const byId = new Map<string, GatewayModel & { isZx: boolean }>()
  for (const m of list) {
    if (m.status !== undefined && m.status !== 'active') continue
    const rawId = typeof m.id === 'string' ? m.id.trim() : ''
    if (rawId === '') continue
    const isZx = rawId.toLowerCase().endsWith('-zx')
    const stripped = stripWhitelistedZx(rawId)
    const aliasKey = stripped.toLowerCase().replace(/_/g, '-')
    const id = PRESET_ID_ALIASES[aliasKey] ?? stripped
    const displayName =
      OFFICEACE_PRESET_NAMES[id.toLowerCase()] ??
      (typeof m.name === 'string' && m.name.trim() !== '' ? m.name.trim() : id)
    if (!PRESET_DISPLAY_SET.has(displayName)) continue
    const item: GatewayModel & { isZx: boolean } = { ...m, id, name: displayName, isZx }
    const prev = byId.get(id)
    if (prev === undefined || (prev.isZx && !isZx)) byId.set(id, item)
  }
  const orderItems: Array<{ displayName: string; id: string }> = Array.from(byId.values()).map((m) => ({
    displayName: String(m.name),
    id: m.id,
  }))
  orderPresetModels(orderItems)
  return orderItems.map((entry) => {
    const item = byId.get(entry.id)!
    const copy: Partial<GatewayModel & { isZx: boolean }> = { ...item }
    delete copy.isZx
    return copy as GatewayModel
  })
}
