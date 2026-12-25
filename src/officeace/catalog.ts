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
