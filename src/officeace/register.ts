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
import { toCatalogModels, toOfficeAcePresetModels } from './catalog.ts'
import { getOfficeAceCreditCache, claimOfficeAceAccount, type OfficeAceCreditCache } from './credits.ts'
import { OFFICEACE_DISPLAY_NAME, OFFICEACE_PROVIDER, type OfficeAceAccount } from './protocol.ts'
import { hasOfficeAceNightDiscount, officeAceEffectiveRate, type OfficeAceRateRule } from './rates.ts'
import { createOfficeAceShim, type OfficeAceShim } from './shim.ts'
import {
  readOfficeAceAccount,
  readOfficeAceAccounts,
  readOfficeAceAutoclaim,
  readOfficeAceSettings,
  readOfficeAceUnavailable,
} from './store.ts'
import { localDateKey } from './usage.ts'
import { liveModels, modelTokenRates, type GatewayModel } from './upstream.ts'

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
  refreshModels: () => Promise<void>
  /** 用当前缓存的上游模型与倍率 + 本地覆盖（窗口/输出上限/倍率开关）立即重建目录，不发网络请求。 */
  refreshLocal: () => void
  rates: () => Readonly<Record<string, number>>
  creditsCache: OfficeAceCreditCache
  release: () => void
}

function fmtRatio(r: number): string {
  return `x${Number(r.toFixed(4)).toFixed(2)}`
}

/** 把上游模型列表 + 倍率（含可选分时段规则）+ 本地覆盖映射成目录项。 */
export function buildOfficeAceCatalog(
  list: readonly GatewayModel[],
  rates: Readonly<Record<string, number>>,
  settings = readOfficeAceSettings(),
  unavailable: Readonly<Record<string, unknown>> = readOfficeAceUnavailable(),
  rateOptions?: { rules?: Readonly<Record<string, readonly OfficeAceRateRule[]>>; now?: Date },
) {
  // 对齐码道：选择器模型名固定带倍率后缀；底栏模型/倍率由 modelDetail 开关控制。
  const ctxOverrides = settings.contextWindowOverrides ?? {}
  const maxOverrides = settings.maxTokensOverrides ?? {}
  return toCatalogModels(list)
    .filter((m) => unavailable[m.id.trim().toLowerCase()] === undefined)
    .map((m) => {
    const baseName = m.name || m.id
    const rules = rateOptions?.rules?.[m.id] ?? rateOptions?.rules?.[m.name]
    const r = officeAceEffectiveRate(rates[m.id] ?? rates[m.name], rules, rateOptions?.now)
    const ratioText = r !== undefined && Number.isFinite(r) ? fmtRatio(r) : undefined
    // 对齐官方下拉：带夜间优惠的型号在模型名旁显示折扣标。宿主原生下拉只渲染纯文字，
    // 这里用绿叶符号代替 SVG 图标（放在倍率前，与官方「图标在名字后、倍率前」顺序一致）；
    // 插件卡片内则通过 nightDiscount 字段画真正的绿色折扣 SVG。
    const nightDiscount = hasOfficeAceNightDiscount(rules)
    const labelBase = nightDiscount ? `${baseName} 🌿` : baseName
    const ctxOv = ctxOverrides[m.id]
    const maxOv = maxOverrides[m.id]
    const contextWindow = ctxOv ?? m.contextWindow
    const maxTokens = maxOv ?? m.maxTokens
    return {
      ...m,
      name: ratioText !== undefined ? `${labelBase} · ${ratioText}` : labelBase,
      ...(ratioText === undefined ? {} : { ratio: ratioText }),
      ...(nightDiscount ? { nightDiscount: true } : {}),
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
  let lastList: GatewayModel[] = []
  let lastRates: Record<string, number> = {}
  let lastRules: Record<string, OfficeAceRateRule[]> = {}

  const applyCatalog = (): void => {
    catalog.set(buildOfficeAceCatalog(lastList, lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), { rules: lastRules }))
    try {
      ctx.emit?.('llm/models-updated', OFFICEACE_PROVIDER)
    } catch {
      /* 老宿主没有 emit 也无妨 */
    }
  }

  const loadModels = async (acct: OfficeAceAccount): Promise<void> => {
    // 只把官方预置模型放进目录（与官方软件「预置模型」下拉一致），剔除网关未进预置的型号。
    const freshList = toOfficeAcePresetModels(await liveModels(acct))
    let freshRates: Record<string, number> = lastRates
    let freshRules: Record<string, OfficeAceRateRule[]> = lastRules
    try {
      const table = await modelTokenRates(acct)
      freshRates = table.cost
      freshRules = table.rules
    } catch {
      /* 倍率拉不到沿用旧值 */
    }
    lastList = freshList
    lastRates = freshRates
    lastRules = freshRules
    applyCatalog()
  }
  const shim = createOfficeAceShim({
    getAccount: accountProvider,
    onModels: (list: GatewayModel[]) => {
      lastList = toOfficeAcePresetModels(list)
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
    ...(options.enabledModels === undefined ? {} : { enabledModels: options.enabledModels }),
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
  const release = (): void => {
    if (released) return
    released = true
    if (autoclaimTimer !== undefined) clearInterval(autoclaimTimer)
    if (rateRefreshTimer !== undefined) clearInterval(rateRefreshTimer)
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
      if (lastList.length === 0) return
      const next = buildOfficeAceCatalog(lastList, lastRates, readOfficeAceSettings(), readOfficeAceUnavailable(), {
        rules: lastRules,
      })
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
    refreshModels,
    refreshLocal: applyCatalog,
    rates: () => lastRates,
    creditsCache,
    release,
  }
}
