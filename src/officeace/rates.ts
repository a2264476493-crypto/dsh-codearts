/**
 * OfficeAce 模型积分消耗系数（倍率）的分时段规则解析与当前生效值计算。
 *
 * 与官方果办客户端 `credit_cost_rules` 契约对齐：
 *  - 规则数组按顺序先匹配先得；`condition_type === "always"` 恒匹配，`"time"` 匹配每日时间窗；
 *  - 时间按 `time_zone`（缺省 `Asia/Shanghai`）解释，区间为左闭右开 `[start, end)`，
 *    `start === end` 视为全天，`start > end` 视为跨零点窗口；
 *  - 没有匹配规则时回退到顶层 `cost_coefficient` 基准倍率。
 *
 * @module dsh-codearts/officeace/rates
 */

export interface OfficeAceRateRule {
  conditionType: string
  creditCostCoefficient: string
  conditionName?: string
  startTime?: string
  endTime?: string
  timeZone?: string
}

const DEFAULT_TIME_ZONE = 'Asia/Shanghai'
const HHMMSS = /^\d{2}:\d{2}:\d{2}$/

function pickStr(obj: Record<string, unknown>, snake: string, camel: string): string | undefined {
  const v = obj[snake] ?? obj[camel]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** 兼容上游 snake_case（`credit_cost_rules` 内字段）与 camelCase 两种形态。 */
export function parseOfficeAceRateRules(raw: unknown): OfficeAceRateRule[] {
  if (!Array.isArray(raw)) return []
  const out: OfficeAceRateRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const conditionType = pickStr(obj, 'condition_type', 'conditionType')
    // 上游接口有时下发数字（如 0.18），有时下发字符串，统一转成字符串保留数值。
    const coefRaw = obj.credit_cost_coefficient ?? obj.creditCostCoefficient
    const creditCostCoefficient =
      typeof coefRaw === 'number' && Number.isFinite(coefRaw) ? String(coefRaw) : pickStr(obj, 'credit_cost_coefficient', 'creditCostCoefficient')
    if (!conditionType || !creditCostCoefficient) continue
    const conditionName = pickStr(obj, 'condition_name', 'conditionName')
    const startTime = pickStr(obj, 'start_time', 'startTime')
    const endTime = pickStr(obj, 'end_time', 'endTime')
    const timeZone = pickStr(obj, 'time_zone', 'timeZone')
    out.push({
      conditionType,
      creditCostCoefficient,
      ...(conditionName ? { conditionName } : {}),
      ...(startTime ? { startTime } : {}),
      ...(endTime ? { endTime } : {}),
      ...(timeZone ? { timeZone } : {}),
    })
  }
  return out
}

/** 把 `now` 投影到指定时区的当天秒数（`HH:MM:SS`），时区非法或时间格式异常返回 undefined。 */
export function wallClockSeconds(timeZone: string, now: Date): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || DEFAULT_TIME_ZONE,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(now)
    const get = (type: string): string | undefined => parts.find((p) => p.type === type)?.value
    const text = `${get('hour') ?? ''}:${get('minute') ?? ''}:${get('second') ?? ''}`
    if (!HHMMSS.test(text)) return undefined
    const [h, m, s] = text.split(':').map(Number)
    return h! * 3600 + m! * 60 + s!
  } catch {
    return undefined
  }
}

function parseClock(value: string | undefined): number | undefined {
  if (!value || !HHMMSS.test(value)) return undefined
  const [h, m, s] = value.split(':').map(Number)
  return h! * 3600 + m! * 60 + s!
}

export function matchesOfficeAceRateRule(rule: OfficeAceRateRule, now: Date): boolean {
  if (rule.conditionType === 'always') return true
  if (rule.conditionType !== 'time') return false
  const start = parseClock(rule.startTime)
  const end = parseClock(rule.endTime)
  if (start === undefined || end === undefined) return false
  const sec = wallClockSeconds(rule.timeZone || DEFAULT_TIME_ZONE, now)
  if (sec === undefined) return false
  if (start === end) return true
  if (start < end) return sec >= start && sec < end
  return sec >= start || sec < end
}

/** 按官方语义取第一条命中的规则（数组顺序即优先级）。 */
export function resolveActiveOfficeAceRateRule(
  rules: readonly OfficeAceRateRule[] | undefined,
  now: Date = new Date(),
): OfficeAceRateRule | undefined {
  if (!Array.isArray(rules) || rules.length === 0) return undefined
  return rules.find((rule) => matchesOfficeAceRateRule(rule, now))
}

/** 当前实际生效倍率：优先命中分时段规则的系数，否则回退顶层基准倍率；均不可得返回 undefined。 */
export function officeAceEffectiveRate(
  base: number | undefined,
  rules?: readonly OfficeAceRateRule[],
  now: Date = new Date(),
): number | undefined {
  const active = resolveActiveOfficeAceRateRule(rules, now)
  if (active !== undefined) {
    const coef = Number(active.creditCostCoefficient)
    if (Number.isFinite(coef)) return coef
  }
  return base !== undefined && Number.isFinite(base) ? base : undefined
}

/**
 * 是否存在夜间/分时段折扣（对齐官方客户端 `rf` 里的 `hasNightDiscount`）：
 * 分时规则至少 2 条、且最低系数严格小于最高系数（能找到夜间最低档规则）。
 * 与当前时刻无关，因此该标记与官方一样全天显示。
 */
export function hasOfficeAceNightDiscount(rules: readonly OfficeAceRateRule[] | undefined): boolean {
  if (!Array.isArray(rules)) return false
  const values = rules
    .filter((rule) => rule.conditionType === 'time')
    .map((rule) => Number(rule.creditCostCoefficient))
    .filter((n) => Number.isFinite(n))
  if (values.length < 2) return false
  return Math.min(...values) < Math.max(...values)
}

