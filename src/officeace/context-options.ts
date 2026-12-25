/**
 * 果办模型菜单「上下文」子菜单的纯计算逻辑（与 UI 解耦，便于单测）。
 *
 * 对齐官方客户端规则：固定池 `[300K, 600K]` 中小于模型最大窗口的档位 + 模型最大窗口；
 * 小窗口模型（如 192K）补充 64K/128K 以便压缩积分消耗。始终保留「默认」项清除用户覆盖。
 *
 * @module dsh-codearts/officeace/context-options
 */

export const OFFICEACE_CONTEXT_PANE_KEY = 'officeace-context'

export interface OfficeAceContextOption {
  key: string
  label: string
  /** `null` 表示恢复模型默认（清除 contextWindowOverride）。 */
  window: number | null
}

/** 把上下文 token 数格式化为人类好读的档位文字（优先十进制 1M / 300K，其次 192K）。 */
export function formatOfficeAceContextLabel(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`
  if (value >= 1_048_576 && value % 1_048_576 === 0) return `${value / 1_048_576}M`
  if (value >= 10_000 && value % 1000 === 0 && value % 1024 !== 0) return `${value / 1000}K`
  const k = Math.round(value / 1024)
  return `${k}K`
}

/** 根据模型最大上下文上限生成可选档位（默认 + 官方同款池 + 上限）。 */
export function buildOfficeAceContextOptions(maxContext: number): OfficeAceContextOption[] {
  const max = Math.floor(Number.isFinite(maxContext) && maxContext > 0 ? maxContext : 131_072)
  const pool = max >= 600_000 ? [300_000, 600_000] : [65_536, 131_072]
  const values = [...pool.filter((v) => v < max && v >= 32_768), max]
  const seen = new Set<number>()
  const out: OfficeAceContextOption[] = [{ key: 'default', label: '默认', window: null }]
  for (const v of values) {
    if (seen.has(v)) continue
    seen.add(v)
    out.push({ key: `ctx:${v}`, label: formatOfficeAceContextLabel(v), window: v })
  }
  return out
}
