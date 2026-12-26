/**
 * 把 OfficeAce provider 注册进宿主：起 shim → 首轮模型发现 → 建 adapter →
 * `registerAdapter` + `registerConfigurableProviders`。与码道完全并列、互不影响。
 *
 * 接受一个**窄上下文**（只依赖 llm/logger/effect/get），既便于在真实宿主里调用，
 * 也便于脱离 DSH 的注册验证。
 *
 * @module dsh-codearts/officeace/register
 */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { CodeArtsCatalog } from '../catalog.ts'
import { createOfficeAceAdapter } from './adapter.ts'
import { partitionOfficeAceModels, toCatalogModels } from './catalog.ts'
import { getOfficeAceCreditCache, claimOfficeAceAccount, type OfficeAceCreditCache } from './credits.ts'
import { OFFICEACE_DISPLAY_NAME, OFFICEACE_PROVIDER, type OfficeAceAccount } from './protocol.ts'
import { hasOfficeAceNightDiscount, officeAceEffectiveRate, type OfficeAceRateRule } from './rates.ts'
import { createOfficeAceShim, type OfficeAceShim } from './shim.ts'
import { DEFAULT_OFFICEACE_MAX_CONCURRENT, OfficeAceConcurrencyLimiter } from './concurrency.ts'
import {
  readOfficeAceAccount,
  readOfficeAceAccounts,
  readOfficeAceAutoclaim,
  readOfficeAceModelsConfig,
  readOfficeAceSettings,
  readOfficeAceUnavailable,
  forgetOfficeAceUnavailable,
  touchOfficeAceUnavailable,
} from './store.ts'
import { localDateKey } from './usage.ts'
import { liveModels, modelTokenRates, type GatewayModel } from './upstream.ts'
import {
  createOfficeAceVisionProbeScheduler,
  loadProbedOfficeAceCapabilities,
  pingOfficeAceModelStatus,
  resolveOfficeAceSupportsImages,
  type OfficeAceVisionProbeScheduler,
} from './vision-probe.ts'
import { setProbedOfficeAceCapabilities } from './model-capabilities.ts'

export interface OfficeAceRegisterContext {
  llm: {
    registerAdapter(providers: string[], adapter: unknown): () => void
    registerConfigurableProviders(
      entries: Array<{
        provider: string
        displayName: string
        settingsNs: unknown
        settingsPath: string[]
        declared: boolean
      }>,
    ): () => void
  }
  emit?(event: string, ...args: unknown[]): void
  logger: { warn(...args: unknown[]): void; error(...args: unknown[]): void }
  effect(fn: () => () => void): void
  get(name: string): unknown
}

export interface RegisterOfficeAceOptions {
  settingsNs: unknown
  /** 测试可注入；默认读本地多账号库。 */
  accountProvider?: () => OfficeAceAccount | undefined
  resolveAttachments?: () => AttachmentStore | undefined
  /** 已启用模型白名单（undefined/空=全部）。 */
  enabledModels?: () => readonly string[] | undefined
  creditsCache?: OfficeAceCreditCache
}

export interface OfficeAceHandle {
  catalog: CodeArtsCatalog
  shim: OfficeAceShim
  concurrencyLimiter: OfficeAceConcurrencyLimiter
  refreshModels: () => Promise<void>
  /** 用当前缓存的上游模型与倍率 + 本地覆盖（窗口/输出上限/倍率开关）立即重建目录，不发网络请求。 */
  refreshLocal: () => void
  /** 官方费率表主模型目录（剔除不可用黑名单，用于设置卡片主模型勾选列表）。 */
  mainCatalog: () => ReturnType<typeof buildOfficeAceCatalog>
  /** 网关额外型号候选目录（不剔除黑名单，由路由标可用状态展示；倍率同样官方优先、自定义兜底）。 */
  extraCatalog: () => ReturnType<typeof buildOfficeAceCatalog>
  rates: () => Readonly<Record<string, number>>
  creditsCache: OfficeAceCreditCache
  release: () => void
}

function fmtRatio(r: number): string {
  return `x${Number(r.toFixed(4)).toFixed(2)}`
}

/**
 * 传给适配器 `filterEnabledModels` 的最终启用集合。
 * 目录本身只放「主模型 + 已勾选额外型号」，主模型未限制（undefined/空）时直接放行整份目录即可。
 */
export function resolveOfficeAceEffectiveEnabled(
  mainEnabled: readonly string[] | undefined,
  extraEnabled: readonly string[],
): string[] | undefined {
  if (mainEnabled === undefined || mainEnabled.length === 0) return undefined
  return Array.from(new Set([...mainEnabled, ...extraEnabled]))
}

/**
 * 把上游模型列表 + 倍率（含可选分时段规则）+ 本地覆盖映射成目录项。
 * 倍率优先级：官方费率表实时倍率 > 用户为未公布倍率型号填的 `extraRatios` > 不显示倍率（绝不写死非官方倍率）。
 */
export function buildOfficeAceCatalog(
  list: readonly GatewayModel[],
  rates: Readonly<Record<string, number>>,
  settings = readOfficeAceSettings(),
  unavailable: Readonly<Record<string, unknown>> = readOfficeAceUnavailable(),
  rateOptions?: {
    rules?: Readonly<Record<string, readonly OfficeAceRateRule[]>>
    extraRatios?: Readonly<Record<string, number>>
    now?: Date
  },
) {
  // 对齐码道：选择器模型名固定带倍率后缀；底栏模型/倍率由 modelDetail 开关控制。
  const ctxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(settings.contextWindowOverrides ?? {})) ctxOverrides[k.trim().toLowerCase()] = v
  const maxOverrides: Record<string, number> = {}
  for (const [k, v] of Object.entries(settings.maxTokensOverrides ?? {})) maxOverrides[k.trim().toLowerCase()] = v
  const ratesLower = new Map<string, number>()
  for (const [k, v] of Object.entries(rates)) ratesLower.set(k.toLowerCase(), v)
  const rulesLower = new Map<string, readonly OfficeAceRateRule[]>()
  for (const [k, v] of Object.entries(rateOptions?.rules ?? {})) rulesLower.set(k.toLowerCase(), v)
  const extraRatios = rateOptions?.extraRatios ?? {}

  const versionById = new Map<string, string | undefined>()
  for (const item of list) versionById.set(item.id.trim().toLowerCase(), item.version)

  return toCatalogModels(list)
    .filter((m) => unavailable[m.id.trim().toLowerCase()] === undefined)
    .map((m) => {
    const baseName = m.name || m.id
    const keyLower = m.id.trim().toLowerCase()
    const version = versionById.get(keyLower)
    const supportsImages = resolveOfficeAceSupportsImages(keyLower, version, m.supportsImages === true)
    const rules = rateOptions?.rules?.[m.id] ?? rateOptions?.rules?.[m.name] ?? rulesLower.get(keyLower)
    const officialBase = rates[m.id] ?? rates[m.name] ?? ratesLower.get(keyLower)
    const officialRate = officeAceEffectiveRate(officialBase, rules, rateOptions?.now)
    const customRate = extraRatios[keyLower]
    const r = officialRate !== undefined
      ? officialRate
      : (typeof customRate === 'number' && Number.isFinite(customRate) && customRate > 0 ? customRate : undefined)
    const ratioText = r !== undefined && Number.isFinite(r) ? fmtRatio(r) : undefined
    // 对齐官方下拉：带夜间优惠的型号在模型名旁显示折扣标。宿主原生下拉只渲染纯文字，
    // 这里用绿叶符号代替 SVG 图标（放在倍率前，与官方「图标在名字后、倍率前」顺序一致）；
    // 插件卡片内则通过 nightDiscount 字段画真正的绿色折扣 SVG。
    // 绿叶只依据官方 credit_cost_rules 判定，自定义估算倍率不冒领绿叶。
    const nightDiscount = hasOfficeAceNightDiscount(rules)
    const labelBase = nightDiscount ? `${baseName} 🌿` : baseName
    const ctxOv = ctxOverrides[keyLower]
    const maxOv = maxOverrides[keyLower]
    const contextWindow = ctxOv ?? m.contextWindow
    const maxTokens = maxOv ?? m.maxTokens
    return {
      ...m,
      name: ratioText !== undefined ? `${labelBase} · ${ratioText}` : labelBase,
      ...(ratioText === undefined ? {} : { ratio: ratioText }),
      ...(nightDiscount ? { nightDiscount: true } : {}),
      supportsImages,
      contextWindowKnown: true,
      ...(ctxOv !== undefined && ctxOv !== m.contextWindow ? { contextWindowDiscovered: m.contextWindow } : {}),
      contextWindow,
      ...(maxOv !== undefined && maxOv !== m.maxTokens ? { maxTokensDiscovered: m.maxTokens } : {}),
      maxTokens,
    }
  })
}

/**
 * 注册 officeace provider 并返回句柄（无账号时 catalog 为空、聊天回 not_signed_in；
 * 登录成功后 `refreshModels` 填充目录）。
 */
export async function registerOfficeAce(
  ctx: OfficeAceRegisterContext,
  options: RegisterOfficeAceOptions,
): Promise<OfficeAceHandle> {
  const accountProvider = options.accountProvider ?? readOfficeAceAccount
  const account = accountProvider()
  const creditsCache = options.creditsCache ?? getOfficeAceCreditCache()

  const catalog = new CodeArtsCatalog()
  let lastRawList: GatewayModel[] = []
  let lastMainList: GatewayModel[] = []
  let lastExtraList: GatewayModel[] = []
  let lastRates: Record<string, number> = {}
  let lastRules: Record<string, OfficeAceRateRule[]> = {}

  const computeOuterList = (): GatewayModel[] => {
    const cfg = readOfficeAceModelsConfig()
    const extraSet = new Set(cfg.extraEnabled.map((x) => x.trim().toLowerCase()))
    return [...lastMainList, ...lastExtraList.filter((m) => extraSet.has(m.id.trim().toLowerCase()))]
  }

  const computeCatalog = () => {
    const cfg = readOfficeAceModelsConfig()
    return buildOfficeAceCatalog(computeOuterList(), lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), {
      rules: lastRules,
      extraRatios: cfg.extraRatios,
    })
  }

  let visionScheduler: OfficeAceVisionProbeScheduler | undefined

  const applyCatalog = (): void => {
    try {
      setProbedOfficeAceCapabilities(loadProbedOfficeAceCapabilities())
    } catch {
      /* 忽略缓存读取异常 */
    }
    catalog.set(computeCatalog())
    try {
      ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
    } catch {
      /* 老宿主没有 emit 也无妨 */
    }
    // 后台补缺视觉实测缓存（只针对外层已启用型号，命中缓存零网络开销）。
    try {
      visionScheduler?.schedule(computeOuterList())
    } catch {
      /* 探测调度失败不影响目录 */
    }
  }

  visionScheduler = createOfficeAceVisionProbeScheduler({
    getAccount: () => accountProvider(),
    onUpdated: () => applyCatalog(),
  })

  const applyRawModels = (rawList: readonly GatewayModel[], rates: Record<string, number>): void => {
    lastRawList = [...rawList]
    lastRates = rates
    const part = partitionOfficeAceModels(lastRawList, lastRates)
    lastMainList = part.main
    lastExtraList = part.extra
  }

  const loadModels = async (acct: OfficeAceAccount): Promise<void> => {
    // 主模型列表 = 官方费率表 ∩ 网关 /models（不写死型号白名单），额外型号留给用户自选。
    const freshRaw = await liveModels(acct)
    let freshRates: Record<string, number> = lastRates
    let freshRules: Record<string, OfficeAceRateRule[]> = lastRules
    let ratesOk = Object.keys(lastRates).length > 0
    try {
      const table = await modelTokenRates(acct)
      if (Object.keys(table.cost).length > 0) {
        freshRates = table.cost
        ratesOk = true
      }
      freshRules = table.rules
    } catch {
      /* 倍率拉不到沿用旧值 */
    }
    // 首次连费率表都没拉到时不清空目录，等下次刷新；已有主列表则沿用旧列表。
    if (ratesOk || Object.keys(lastRates).length === 0) {
      applyRawModels(freshRaw, freshRates)
    }
    lastRules = freshRules
    applyCatalog()
  }
  const concurrencyLimiter = new OfficeAceConcurrencyLimiter({
    getDefaultCap: () => readOfficeAceSettings().maxConcurrentPerAccount ?? DEFAULT_OFFICEACE_MAX_CONCURRENT,
    getOverrides: () => readOfficeAceSettings().maxConcurrentOverrides ?? {},
  })
  const shim = createOfficeAceShim({
    limiter: concurrencyLimiter,
    getAccount: accountProvider,
    onModels: (list: GatewayModel[]) => {
      if (Object.keys(lastRates).length > 0) applyRawModels(list, lastRates)
      else {
        lastRawList = [...list]
        const part = partitionOfficeAceModels(lastRawList, lastRates)
        lastMainList = part.main
        lastExtraList = part.extra
      }
      applyCatalog()
    },
    logger: ctx.logger,
  })
  await shim.ready
  if (account !== undefined) {
    try {
      await loadModels(account)
    } catch (error: unknown) {
      ctx.logger.warn('dsh-codearts: officeace 首轮模型发现失败', error)
    }
  }

  const oa = createOfficeAceAdapter({
    shim,
    catalog,
    enabledModels: () => resolveOfficeAceEffectiveEnabled(options.enabledModels?.(), readOfficeAceModelsConfig().extraEnabled),
    ...(options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments }),
  })
  const releaseAdapter = ctx.llm.registerAdapter([OFFICEACE_PROVIDER], oa.adapter)
  const releaseDirectory = ctx.llm.registerConfigurableProviders([
    {
      provider: OFFICEACE_PROVIDER,
      displayName: OFFICEACE_DISPLAY_NAME,
      settingsNs: options.settingsNs,
      settingsPath: [],
      declared: false,
    },
  ])

  let released = false
  let autoclaimTimer: ReturnType<typeof setInterval> | undefined
  let rateRefreshTimer: ReturnType<typeof setInterval> | undefined
  let blacklistRecheckTimer: ReturnType<typeof setInterval> | undefined
  let blacklistInitialTimer: ReturnType<typeof setTimeout> | undefined
  const release = (): void => {
    if (released) return
    released = true
    if (autoclaimTimer !== undefined) clearInterval(autoclaimTimer)
    if (rateRefreshTimer !== undefined) clearInterval(rateRefreshTimer)
    if (blacklistRecheckTimer !== undefined) clearInterval(blacklistRecheckTimer)
    if (blacklistInitialTimer !== undefined) clearTimeout(blacklistInitialTimer)
    try {
      visionScheduler?.dispose()
    } catch {
      /* ignore */
    }
    try {
      releaseAdapter()
    } catch {
      /* ignore */
    }
    try {
      releaseDirectory()
    } catch {
      /* ignore */
    }
    void shim.close()
  }
  // 黑名单自动复测：启动 90s 后首测，之后每 15 分钟挑一个进黑名单满 24h 的型号做一次 16-token 小探测；
  // 若华为后续放开权限/修复路由导致其恢复 200，自动移出黑名单并刷新目录，无需手动点恢复。
  try {
    const runRecheck = (): void => {
      if (released) return
      const account = accountProvider()
      if (account === undefined) return
      const map = readOfficeAceUnavailable()
      const due = Object.values(map)
        .filter((e) => Date.now() - (e.at ?? 0) >= 24 * 3600_000)
        .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))[0]
      if (due === undefined) return
      touchOfficeAceUnavailable(due.id)
      void pingOfficeAceModelStatus(account, due.id)
        .then((status) => {
          if (status === 200) {
            forgetOfficeAceUnavailable(due.id)
            applyCatalog()
          }
        })
        .catch(() => {})
    }
    blacklistRecheckTimer = setInterval(runRecheck, 15 * 60_000)
    ;(blacklistRecheckTimer as { unref?: () => void }).unref?.()
    blacklistInitialTimer = setTimeout(runRecheck, 90_000)
    ;(blacklistInitialTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  try {
    ctx.effect(() => () => release())
  } catch {
    release()
  }
  const refreshModels = async (): Promise<void> => {
    const a = accountProvider()
    if (a === undefined) return
    try {
      await loadModels(a)
    } catch (error: unknown) {
      ctx.logger.warn('dsh-codearts: officeace 刷新模型失败', error)
    }
  }

  // 每日自动签到：逐启用账号幂等签到（已领上游会返回空 bonus_skus，不报错），失败只记结果。
  const runAutoclaim = async (): Promise<void> => {
    if (readOfficeAceSettings().autoClaim !== true) return
    const day = localDateKey()
    const record = readOfficeAceAutoclaim()
    const all = readOfficeAceAccounts().filter((a) => a.enabled !== false)
    const targets = all.length > 0 ? all : accountProvider() !== undefined ? [accountProvider()!] : []
    for (const acct of targets) {
      const id = acct.uid || acct.baseUrl || 'officeace'
      const doneToday =
        record?.accounts?.[id]?.date === day ||
        (record?.accounts === undefined && record?.date === day && acct.uid === accountProvider()?.uid)
      if (doneToday) continue
      await claimOfficeAceAccount(acct, creditsCache)
    }
  }
  try {
    void runAutoclaim()
    autoclaimTimer = setInterval(() => void runAutoclaim(), 60_000)
    ;(autoclaimTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  // 分时倍率按当前时刻匹配（官方同样每 30s 重算一次）：只在跨时段导致标签变化时才重建并通知宿主，
  // 平时 30s 空转不产生任何网络请求或宿主事件。
  try {
    rateRefreshTimer = setInterval(() => {
      if (lastMainList.length === 0 && lastExtraList.length === 0) return
      const next = computeCatalog()
      const cur = catalog.current()
      const sigOf = (list: ReadonlyArray<{ id: string; name: string }>): string =>
        list.map((m) => `${m.id}\0${m.name}`).join('\n')
      if (sigOf(next) !== sigOf(cur)) {
        catalog.set(next)
        try {
          ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
        } catch {
          /* ignore */
        }
      }
    }, 30_000)
    ;(rateRefreshTimer as { unref?: () => void }).unref?.()
  } catch {
    /* ignore */
  }

  return {
    catalog,
    shim,
    concurrencyLimiter,
    refreshModels,
    refreshLocal: applyCatalog,
    mainCatalog: () =>
      buildOfficeAceCatalog(lastMainList, lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), {
        rules: lastRules,
        extraRatios: readOfficeAceModelsConfig().extraRatios,
      }),
    extraCatalog: () =>
      buildOfficeAceCatalog(lastExtraList, lastRates, readOfficeAceSettings(), {}, {
        rules: lastRules,
        extraRatios: readOfficeAceModelsConfig().extraRatios,
      }),
    rates: () => lastRates,
    creditsCache,
    release,
  }
}
