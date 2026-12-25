/**
 * OfficeAce 模型思考强度、上下文窗口与视觉能力表，及请求体思考参数归一化。
 *
 * 来源：
 *  - 官方客户端内置模型能力表（`eC`：`levels` / `defaultLevel` / `supportsDisableReasoning`
 *    / `contextLength` / `supportsImageInput`）；
 *  - 网关 `/v2/chat/completions` 实测复核：GLM-5.3 系列拒绝 `thinking.type=disabled` 但接受
 *    `low/high/max`；视觉型号以实际图片请求结果为准（`glm-5.4` 网关虽返回 200 但未真正读图，标 false）。
 *
 * @module dsh-codearts/officeace/model-capabilities
 */

export interface OfficeAceModelCapability {
  /** 官方可选思考强度（从低到高）；空数组表示仅开关或无多级档位。 */
  levels: readonly string[]
  /** 官方默认思考强度（`defaultReasoningLevel`）。 */
  defaultLevel: string
  /** 是否支持 `thinking.type = 'disabled'` 关闭思考。 */
  supportsDisableReasoning: boolean
  /** 官方最大上下文窗口；未收录时回退网关 `/models` 的 `max_input_tokens` / `context_length`。 */
  contextLength?: number
  /** 网关校验确认的最大 `max_tokens`（仅在网关 `max_output_tokens` 为空时兜底，实测报错文案 [1,131072]）。 */
  maxOutputTokens?: number
  /** 是否支持图片输入（`supportsImageInput` 并经网关实测复核）。 */
  supportsImages: boolean
  /** 仅探测未知型号时标记：只发 `reasoning_effort` 不带 `thinking` 对象。 */
  effortOnly?: boolean
}

const LOW_HIGH_MAX = ['low', 'high', 'max'] as const
const HIGH_MAX = ['high', 'max'] as const

/** 键统一为去空白后的小写模型 id。 */
const CAPABILITIES: Record<string, OfficeAceModelCapability> = {
  'glm-5.3': { levels: LOW_HIGH_MAX, defaultLevel: 'low', supportsDisableReasoning: false, contextLength: 1_000_000, maxOutputTokens: 131_072, supportsImages: false },
  'glm-5.3-flash': { levels: LOW_HIGH_MAX, defaultLevel: 'low', supportsDisableReasoning: false, contextLength: 1_000_000, maxOutputTokens: 131_072, supportsImages: true },
  'glm-5.2': { levels: HIGH_MAX, defaultLevel: 'max', supportsDisableReasoning: true, contextLength: 196_608, maxOutputTokens: 131_072, supportsImages: false },
  'deepseek-v4.1-flash': { levels: LOW_HIGH_MAX, defaultLevel: 'high', supportsDisableReasoning: true, contextLength: 1_000_000, supportsImages: true },
  'deepseek-v4.1-flash-1017': { levels: LOW_HIGH_MAX, defaultLevel: 'high', supportsDisableReasoning: true, contextLength: 1_000_000, supportsImages: true },
  'deepseek-v4-flash-0731': { levels: LOW_HIGH_MAX, defaultLevel: 'high', supportsDisableReasoning: true, contextLength: 1_000_000, supportsImages: false },
  'kimi-k3': { levels: LOW_HIGH_MAX, defaultLevel: 'low', supportsDisableReasoning: false, contextLength: 1_000_000, supportsImages: true },
  'kimi-k3.1-pro-highspeed': { levels: LOW_HIGH_MAX, defaultLevel: 'low', supportsDisableReasoning: false, contextLength: 1_000_000, supportsImages: true },
  'openpangu-2.1-pro': { levels: [], defaultLevel: '', supportsDisableReasoning: true, contextLength: 512_000, supportsImages: false },
  // 网关额外型号（不在官方费率预置表）：实测网关报错文案明确支持 low/high/max 且不可关闭思考；
  // contextLength 留空以网关 /models 下发的 context_length 为准。
  'glm-5.4': { levels: LOW_HIGH_MAX, defaultLevel: 'low', supportsDisableReasoning: false, contextLength: undefined, maxOutputTokens: 131_072, supportsImages: false },
}

/** 归一化模型 key：小写、去掉 `:param` 后缀与 `-zx` 渠道后缀。 */
export function officeAceCapabilityKey(modelId: string): string {
  return modelId.trim().toLowerCase().replace(/:.*$/, '').replace(/-zx$/, '')
}

/** 自动实测回填的思考能力表（仅补静态表未收录的型号，官方已知型号永不覆盖）。 */
let PROBED_CAPS: Record<string, OfficeAceModelCapability> = {}

export function setProbedOfficeAceCapabilities(map: Readonly<Record<string, OfficeAceModelCapability>>): void {
  const next: Record<string, OfficeAceModelCapability> = {}
  for (const [k, v] of Object.entries(map)) {
    const key = officeAceCapabilityKey(k)
    if (CAPABILITIES[key] === undefined) next[key] = v
  }
  PROBED_CAPS = next
}

/** 只查静态官方表（探测调度用来判断是否需要为未知型号实测思考档位）。 */
export function officeAceStaticModelCapability(modelId: string): OfficeAceModelCapability | undefined {
  return CAPABILITIES[officeAceCapabilityKey(modelId)]
}

/** 查询模型能力表（静态官方表优先，其次自动实测表；都没有返回 undefined）。 */
export function officeAceModelCapability(modelId: string): OfficeAceModelCapability | undefined {
  const key = officeAceCapabilityKey(modelId)
  return CAPABILITIES[key] ?? PROBED_CAPS[key]
}

/** 官方规则：Kimi-K3 家族只传顶层 `reasoning_effort`，不带 `thinking` 对象。 */
export function isOfficeAceEffortOnlyReasoning(modelId: string): boolean {
  const cap = officeAceModelCapability(modelId)
  if (cap?.effortOnly === true) return true
  return /(?:^|[^a-z0-9])kimi[-_]?k3(?:$|[^0-9])/i.test(officeAceCapabilityKey(modelId))
}

/** 目录里的可选强度列表（`CodeArtsModelThinking.strengths`），含允许关闭时的 `off`。 */
export function officeAceThinkingStrengths(modelId: string): readonly string[] | undefined {
  const cap = officeAceModelCapability(modelId)
  if (cap === undefined || cap.levels.length === 0) return undefined
  return cap.supportsDisableReasoning ? ['off', ...cap.levels] : [...cap.levels]
}

const CANONICAL_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** 把 DSH 其他档位（如 medium/minimal）收敛到该模型最近的官方支持档位，平距取较低档。 */
export function nearestOfficeAceEffort(requested: string, levels: readonly string[]): string {
  const rIdx = CANONICAL_EFFORT_ORDER.indexOf(requested as (typeof CANONICAL_EFFORT_ORDER)[number])
  if (rIdx < 0) return levels[0] ?? ''
  let best = levels[0] ?? ''
  let bestDist = Number.POSITIVE_INFINITY
  for (const lv of levels) {
    const idx = CANONICAL_EFFORT_ORDER.indexOf(lv as (typeof CANONICAL_EFFORT_ORDER)[number])
    const d = idx < 0 ? Number.POSITIVE_INFINITY : Math.abs(idx - rIdx)
    if (d < bestDist) {
      bestDist = d
      best = lv
    }
  }
  return best
}

/**
 * 按 OfficeAce 官方请求格式归一化 chat body 的思考字段（原地修改 `b`）：
 *  - 支持多级档位的模型：发 `thinking: { type: 'enabled' }` + `reasoning_effort`（Kimi-K3 只发后者）；
 *  - 未显式指定档位时落到官方默认档位（如 GLM-5.3 `low`、GLM-5.2 `max`）；
 *  - `off` / `none` / `thinking.type=disabled`：模型允许关闭则发 `thinking: { type: 'disabled' }`，
 *    不允许关闭（如 GLM-5.3）则退回默认开启档位而不是让网关 400；
 *  - 仅支持开关的模型（如 openPangu-2.1-Pro）不发送 `reasoning_effort`。
 */
export function normalizeOfficeAceChatThinking(modelId: string, b: Record<string, unknown>): void {
  const rawEffort = typeof b.reasoning_effort === 'string' ? b.reasoning_effort.trim().toLowerCase() : undefined
  const thinkingObj = b.thinking !== null && typeof b.thinking === 'object'
    ? (b.thinking as { type?: unknown })
    : undefined
  const explicitOff = rawEffort === 'off' || rawEffort === 'none' || rawEffort === 'disabled'
    || thinkingObj?.type === 'disabled' || b.enable_thinking === false
  const explicitOn = thinkingObj?.type === 'enabled' || b.enable_thinking === true
    || (rawEffort !== undefined && !['off', 'none', 'disabled'].includes(rawEffort))

  delete b.enable_thinking
  const cap = officeAceModelCapability(modelId)
  const effortOnly = isOfficeAceEffortOnlyReasoning(modelId)

  if (cap !== undefined && cap.levels.length > 0) {
    if (explicitOff && cap.supportsDisableReasoning) {
      if (effortOnly) delete b.thinking
      else b.thinking = { type: 'disabled' }
      delete b.reasoning_effort
      return
    }
    let effort = rawEffort !== undefined && cap.levels.includes(rawEffort) ? rawEffort : undefined
    if (effort === undefined && rawEffort !== undefined && !explicitOff) {
      effort = nearestOfficeAceEffort(rawEffort, cap.levels)
    }
    if (effort === undefined) effort = cap.defaultLevel || cap.levels[0]
    b.reasoning_effort = effort
    if (effortOnly) delete b.thinking
    else b.thinking = { type: 'enabled' }
    return
  }

  if (cap !== undefined) {
    // 仅开关型模型（openpangu-2.1-pro）：官方无多级 effort 参数
    if (explicitOff) b.thinking = { type: 'disabled' }
    else if (explicitOn) b.thinking = { type: 'enabled' }
    delete b.reasoning_effort
    return
  }

  // 未收录的额外型号：仅把网关不识别的 off 系列映射成标准关闭格式，其余原样透传
  if (explicitOff) {
    b.thinking = { type: 'disabled' }
    delete b.reasoning_effort
  }
}
