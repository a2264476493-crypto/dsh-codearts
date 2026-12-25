import { describe, expect, it } from 'vitest'
import { stripModelSuffixes } from '../src/catalog.ts'
import { partitionOfficeAceModels } from '../src/officeace/catalog.ts'
import {
  hasOfficeAceNightDiscount,
  officeAceEffectiveRate,
  parseOfficeAceRateRules,
  resolveActiveOfficeAceRateRule,
} from '../src/officeace/rates.ts'
import { buildOfficeAceCatalog, resolveOfficeAceEffectiveEnabled } from '../src/officeace/register.ts'
import { buildOfficeAceExtraSelectionPayload } from '../src/officeace/routes.ts'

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
    const rates = { 'glm-5.2': 0.7, 'deepseek-v4.1-flash-1017': 0.18 }
    const list = partitionOfficeAceModels([
      { id: 'glm-5.2' },
      { id: 'deepseek-v4.1-flash-1017' },
    ], rates).main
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

    const list = partitionOfficeAceModels([{ id: 'glm-5.3' }], { 'glm-5.3': 0.79 }).main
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

describe('OfficeAce 费率表驱动模型名单与网关额外型号', () => {
  it('主列表 = 费率表 ∩ 网关 /models（不写死白名单），非费率型号进 extra 且过滤 -router 与大小写重复', () => {
    const raw = [
      { id: 'openpangu-2.1-pro' },
      { id: 'glm-5.3' },
      { id: 'glm-5.2' },
      { id: 'glm-5.4', context_length: 1_000_000 },
      { id: 'GLM-5.4' },
      { id: 'deepseek-v4-flash-0731' },
      { id: 'deepseek-v4.1-flash-0930' },
      { id: 'glm-5.2-router' },
      { id: 'deepseek-v4.1-flash' },
      { id: 'deepseek-v4.1-flash-1017' },
      { id: 'deepseek-v4.1-flash-1017-zx' },
    ]
    // 官方费率表新增一个全新型号 future-model-x 时，只要网关也下发就自动进 main；费率表里的退役型号 glm-5.1 不在网关则不出现。
    const rates = {
      'glm-5.3': 0.79,
      'glm-5.2': 0.7,
      'deepseek-v4-flash-0731': 0.27,
      'deepseek-v4.1-flash': 0.18,
      'deepseek-v4.1-flash-1017': 0.18,
      'openpangu-2.1-pro': 0.07,
      'glm-5.1': 0.67,
    }
    const { main, extra } = partitionOfficeAceModels(raw, rates)
    expect(main.map((m) => m.id)).toEqual([
      'glm-5.3',
      'glm-5.2',
      'deepseek-v4-flash-0731',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
      'openpangu-2.1-pro',
    ])
    expect(extra.map((m) => m.id)).toEqual(['deepseek-v4.1-flash-0930', 'glm-5.4'])
    expect(extra.map((m) => m.id)).not.toContain('glm-5.2-router')
    // 未来上架新型号时自动进主列表
    const future = partitionOfficeAceModels([{ id: 'brand-new-1' }], { 'brand-new-1': 1.2 })
    expect(future.main.map((m) => m.id)).toEqual(['brand-new-1'])
    expect(future.extra).toHaveLength(0)
  })

  it('`-zx` 与历史别名归一只针对有官方费率的型号', () => {
    const { main, extra } = partitionOfficeAceModels(
      [{ id: 'glm-5.3-zx' }, { id: 'glm-5.3' }, { id: 'deepseek-v4-flash' }, { id: 'glm-5.4-zx' }],
      { 'glm-5.3': 0.79, 'deepseek-v4-flash-0731': 0.27 },
    )
    expect(main.map((m) => m.id)).toEqual(['glm-5.3', 'deepseek-v4-flash-0731'])
    expect(extra.map((m) => m.id)).toEqual(['glm-5.4-zx'])
  })

  it('额外型号倍率：自定义倍率兜底，官方费率表一旦公布立即覆盖自定义倍率且不冒领绿叶', () => {
    const item = [{ id: 'glm-5.4' }]
    const customOnly = buildOfficeAceCatalog(item, {}, {}, {}, { extraRatios: { 'glm-5.4': 0.49 } })
    expect(customOnly.map((m) => m.name)).toEqual(['GLM-5.4 · x0.49'])
    expect(customOnly[0]?.nightDiscount).toBeUndefined()

    // 源码不写死 0.49：不给自定义倍率就不显示倍率
    const noRatio = buildOfficeAceCatalog(item, {}, {}, {}, {})
    expect(noRatio.map((m) => m.name)).toEqual(['GLM-5.4'])

    // 官方后续公布 glm-5.4 倍率（含大小写不同与分时规则）时，永远优先官方值
    const officialLater = buildOfficeAceCatalog(
      item,
      { 'GLM-5.4': 0.66 },
      {},
      {},
      { rules: { 'glm-5.4': NIGHT_RULES }, extraRatios: { 'glm-5.4': 0.49 }, now: new Date('2026-12-25T14:00:00Z') },
    )
    expect(officialLater.map((m) => m.name)).toEqual(['GLM-5.4 🌿 · x0.49']) // 夜间时段官方 0.49
    const officialDay = buildOfficeAceCatalog(
      item,
      { 'GLM-5.4': 0.66 },
      {},
      {},
      { rules: { 'glm-5.4': NIGHT_RULES }, extraRatios: { 'glm-5.4': 0.12 }, now: new Date('2026-12-25T04:00:00Z') },
    )
    expect(officialDay.map((m) => m.name)).toEqual(['GLM-5.4 🌿 · x0.70']) // 日间时段官方 0.70，自定义 0.12 被忽略
  })

  it('适配器启用过滤不会误滤已勾选额外型号；额外型号行展示可用状态', () => {
    expect(resolveOfficeAceEffectiveEnabled(undefined, ['glm-5.4'])).toBeUndefined()
    expect(resolveOfficeAceEffectiveEnabled([], ['glm-5.4'])).toBeUndefined()
    expect(resolveOfficeAceEffectiveEnabled(['glm-5.3'], ['glm-5.4'])).toEqual(['glm-5.3', 'glm-5.4'])

    const items = [
      { id: 'glm-5.4', name: 'GLM-5.4 · x0.49', ratio: 'x0.49', contextWindow: 200_000, maxTokens: 8192, supportsImages: false },
      { id: 'broken-x', name: 'broken-x', contextWindow: 32_000, maxTokens: 4096, supportsImages: false },
    ]
    const payload = buildOfficeAceExtraSelectionPayload(
      items,
      ['glm-5.4', 'broken-x'],
      { 'glm-5.4': 0.49 },
      { 'broken-x': { id: 'broken-x', reason: 'ModelArts.81009 not exist', at: 1 } },
      { 'glm-5.3': 0.79 },
    )
    expect(payload.choices[0]).toMatchObject({ id: 'glm-5.4', name: 'GLM-5.4', available: true, enabled: true, officialRatio: false, customRatio: 0.49, ratio: 'x0.49' })
    expect(payload.choices[1]).toMatchObject({ id: 'broken-x', available: false, enabled: false, unavailableReason: 'ModelArts.81009 not exist' })

    const promoted = buildOfficeAceExtraSelectionPayload(items, ['glm-5.4'], {}, {}, { 'glm-5.4': 0.66 })
    expect(promoted.choices[0]?.officialRatio).toBe(true)
  })
})
