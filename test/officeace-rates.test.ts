import { describe, expect, it } from 'vitest'
import { stripModelSuffixes } from '../src/catalog.ts'
import { toOfficeAcePresetModels } from '../src/officeace/catalog.ts'
import {
  hasOfficeAceNightDiscount,
  officeAceEffectiveRate,
  parseOfficeAceRateRules,
  resolveActiveOfficeAceRateRule,
} from '../src/officeace/rates.ts'
import { buildOfficeAceCatalog } from '../src/officeace/register.ts'

const NIGHT_RULES = parseOfficeAceRateRules([
  {
    condition_type: 'time',
    credit_cost_coefficient: '0.7',
    condition_name: '日间时段',
    start_time: '08:00:00',
    end_time: '21:00:00',
  },
  {
    condition_type: 'time',
    credit_cost_coefficient: '0.49',
    condition_name: '夜间时段',
    start_time: '21:00:00',
    end_time: '08:00:00',
  },
])

describe('OfficeAce 分时段倍率（credit_cost_rules）', () => {
  it('兼容解析 snake_case 与 camelCase，丢弃残缺规则', () => {
    expect(NIGHT_RULES).toHaveLength(2)
    expect(NIGHT_RULES[1]).toMatchObject({ conditionType: 'time', creditCostCoefficient: '0.49' })
    const camel = parseOfficeAceRateRules([
      { conditionType: 'always', creditCostCoefficient: '3.25', conditionName: '默认规则' },
      { condition_type: 'time', credit_cost_coefficient: 0.12, start_time: '21:00:00', end_time: '08:00:00' },
      { conditionType: 'time' },
      null,
    ])
    expect(camel).toEqual([
      { conditionType: 'always', creditCostCoefficient: '3.25', conditionName: '默认规则' },
      { conditionType: 'time', creditCostCoefficient: '0.12', startTime: '21:00:00', endTime: '08:00:00' },
    ])
  })

  it('按北京时间左闭右开区间匹配日间/跨零点夜间规则，未命中回退基准倍率', () => {
    // 2026-12-25T14:00:00Z = 北京时间 22:00（夜间）
    expect(officeAceEffectiveRate(0.7, NIGHT_RULES, new Date('2026-12-25T14:00:00Z'))).toBe(0.49)
    // 2026-12-25T13:00:00Z = 北京时间 21:00 整（夜间起点，含）
    expect(officeAceEffectiveRate(0.7, NIGHT_RULES, new Date('2026-12-25T13:00:00Z'))).toBe(0.49)
    // 2026-12-25T12:59:59Z = 北京时间 20:59:59（仍属日间）
    expect(officeAceEffectiveRate(0.7, NIGHT_RULES, new Date('2026-12-25T12:59:59Z'))).toBe(0.7)
    // 2026-12-25T00:00:00Z = 北京时间 08:00 整（日间起点，含）
    expect(officeAceEffectiveRate(0.7, NIGHT_RULES, new Date('2026-12-25T00:00:00Z'))).toBe(0.7)
    // 2026-12-24T23:59:59Z = 北京时间 07:59:59（夜间末端，不含）
    expect(officeAceEffectiveRate(0.7, NIGHT_RULES, new Date('2026-12-24T23:59:59Z'))).toBe(0.49)
    // 无规则或自定义时区外规则未命中时回退基准倍率
    expect(officeAceEffectiveRate(2.38, undefined, new Date())).toBe(2.38)
    expect(officeAceEffectiveRate(undefined, [], new Date())).toBeUndefined()
    expect(resolveActiveOfficeAceRateRule(NIGHT_RULES, new Date('2026-12-25T14:00:00Z'))?.conditionName).toBe('夜间时段')
  })

  it('选择器倍率后缀使用当前生效倍率两位小数（对齐官方夜间 0.49 / 0.12）', () => {
    const list = toOfficeAcePresetModels([
      { id: 'glm-5.2' },
      { id: 'deepseek-v4.1-flash-1017' },
    ])
    const rates = { 'glm-5.2': 0.7, 'deepseek-v4.1-flash-1017': 0.18 }
    const rules = {
      'glm-5.2': NIGHT_RULES,
      'deepseek-v4.1-flash-1017': parseOfficeAceRateRules([
        { condition_type: 'time', credit_cost_coefficient: '0.18', start_time: '08:00:00', end_time: '21:00:00' },
        { condition_type: 'time', credit_cost_coefficient: '0.12', start_time: '21:00:00', end_time: '08:00:00' },
      ]),
    }
    const night = buildOfficeAceCatalog(list, rates, {}, {}, { rules, now: new Date('2026-12-25T14:00:00Z') })
    expect(night.map((m) => m.name)).toEqual(['GLM-5.2 🌿 · x0.49', 'DeepSeek-V4.1-Flash-1017 🌿 · x0.12'])
    const day = buildOfficeAceCatalog(list, rates, {}, {}, { rules, now: new Date('2026-12-25T04:00:00Z') })
    // 与官方一致：白天倍率切回日间价，夜间优惠标仍保留
    expect(day.map((m) => m.name)).toEqual(['GLM-5.2 🌿 · x0.70', 'DeepSeek-V4.1-Flash-1017 🌿 · x0.18'])
    expect(night.every((m) => m.nightDiscount === true)).toBe(true)
  })

  it('夜间优惠标记判定与官方 hasNightDiscount 一致，普通全天倍率不带绿叶', () => {
    expect(hasOfficeAceNightDiscount(NIGHT_RULES)).toBe(true)
    expect(hasOfficeAceNightDiscount(undefined)).toBe(false)
    expect(
      hasOfficeAceNightDiscount(parseOfficeAceRateRules([{ condition_type: 'always', credit_cost_coefficient: '0.79' }])),
    ).toBe(false)
    // 两条分时规则但系数相同不算优惠
    expect(
      hasOfficeAceNightDiscount(
        parseOfficeAceRateRules([
          { condition_type: 'time', credit_cost_coefficient: '0.5', start_time: '08:00:00', end_time: '20:00:00' },
          { condition_type: 'time', credit_cost_coefficient: '0.5', start_time: '20:00:00', end_time: '08:00:00' },
        ]),
      ),
    ).toBe(false)

    const list = toOfficeAcePresetModels([{ id: 'glm-5.3' }])
    const catalog = buildOfficeAceCatalog(list, { 'glm-5.3': 0.79 }, {}, {}, {
      rules: { 'glm-5.3': parseOfficeAceRateRules([{ condition_type: 'always', credit_cost_coefficient: '0.79' }]) },
      now: new Date('2026-12-25T14:00:00Z'),
    })
    expect(catalog[0]?.name).toBe('GLM-5.3 · x0.79')
    expect(catalog[0]?.nightDiscount).toBeUndefined()

    // 卡片层剥掉倍率与文字绿叶后得到干净模型名（与 routes.ts choiceList 同一规则）
    const stripCard = (n: string): string => (stripModelSuffixes(n) || n).replace(/\s*🌿\s*$/, '').trim()
    expect(stripCard('GLM-5.2 🌿 · x0.49')).toBe('GLM-5.2')
    expect(stripCard('GLM-5.3 · x0.79')).toBe('GLM-5.3')
  })
})

describe('OfficeAce 官方预置模型清单（与官方软件预置下拉一致）', () => {
  it('只保留官方白名单交集、剔除未进预置型号并按官方名称与顺序输出', () => {
    const raw = [
      { id: 'openpangu-2.1-pro' },
      { id: 'glm-5.3' },
      { id: 'glm-5.2' },
      { id: 'kimi-k3' },
      { id: 'kimi-k3.1-pro-highspeed' },
      { id: 'glm-5.3-flash' },
      { id: 'glm-5.4', context_length: 1_000_000 },
      { id: 'GLM-5.4' },
      { id: 'deepseek-v4-flash-0731' },
      { id: 'deepseek-v4.1-flash-0930' },
      { id: 'glm-5.2-router' },
      { id: 'deepseek-v4.1-flash' },
      { id: 'deepseek-v4.1-flash-1017' },
      { id: 'deepseek-v4.1-flash-1017-zx' },
    ]
    const preset = toOfficeAcePresetModels(raw)
    expect(preset.map((m) => m.id)).toEqual([
      'glm-5.3',
      'glm-5.2',
      'glm-5.3-flash',
      'kimi-k3',
      'kimi-k3.1-pro-highspeed',
      'deepseek-v4-flash-0731',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
      'openpangu-2.1-pro',
    ])
    expect(preset.map((m) => m.name)).toEqual([
      'GLM-5.3',
      'GLM-5.2',
      'GLM-5.3-Flash',
      'Kimi-K3',
      'Kimi-K3.1-Pro-Highspeed',
      'DeepSeek-V4-Flash-0731',
      'DeepSeek-V4.1-Flash',
      'DeepSeek-V4.1-Flash-1017',
      'openPangu-2.1-Pro',
    ])
  })
})
