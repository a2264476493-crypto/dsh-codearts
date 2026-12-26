/**
 * OfficeAce（华为云果办）设置卡片 —— A-lite 版：
 * 直接复用码道卡片的样式表（`CodeArtsPluginCard.module.css`）、本地化词条、`t` 函数，
 * 以及 `CardShared.tsx` 里的共享展示组件（账号卡外壳 / 积分额度块 / 模型行与窗口弹层 /
 * 用量热力图与横条 / TabPanel / RepoLink），数据契约对齐 `/api/officeace/*` 路由。
 *
 * 与码道的差异（均来自果办上游本身的能力边界）：
 *  - 无粘贴 Token、无上游排队、无套餐外积分包购买链接（并发步进器与码道同款外观，数字支持键盘输入）；
 *  - 账号启停 + 切换当前账号（`Switch` 启用 + `⋯` 菜单切 active / 重登 / 删号）；
 *  - 额度「套餐到期」标的是套餐有效期 `periodEnd`（不是每日重置），另有「临期积分」提示；
 *  - 每日自动签到默认关闭（与码道一致）。
 *
 * @module dsh-codearts/client/OfficeAceCard
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { Button, Checkbox, SegmentedTabs, StateDot, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab, StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CodeArtsCreditSnapshot, CodeArtsWebUsage } from '../web-status.ts'
import { CODEARTS_VERSION } from '../version.ts'
import {
  AccountCardView,
  CLAIM_ALL,
  ModelChoiceRow,
  ModelSpecControl,
  NightDiscountBadge,
  RepoLink,
  TabPanel,
  UsageSection,
  claimMessagesOf,
  formatClock,
  formatStored,
  outputDisplayText,
} from './CardShared.tsx'
import type { CardTab, ClaimResponse, ModelChoice, ModelSelectionDoc, ModelTestResult, Translate } from './CardShared.tsx'
import { OFFICEACE_DOCK_REFRESH_EVENT } from './OfficeAceCreditDock.tsx'
import { OFFICEACE_LOW_BALANCE_THRESHOLD, officeAceBalanceState } from './dock-line.ts'
import styles from './CodeArtsPluginCard.module.css'

const OFFICEACE_CONCURRENCY_API = '/api/officeace/concurrency'
/** 与后端 `MAX_OFFICEACE_CONCURRENT_CAP` 保持一致（客户端不引后端模块以免混入 node 依赖）。 */
const OA_MAX_CONCURRENCY_UI = 128

interface OfficeAceConcurrencyControlProps {
  value: number
  disabled: boolean
  groupLabel: string
  inputLabel: string
  lessLabel: string
  moreLabel: string
  onSave: (next: number) => void
}

/**
 * 果办并发步进器：外观与码道完全一致（− 数字 +），中间数字额外支持键盘直接输入。
 * 输入过程只改本地草稿，回车/失焦/上下方向键才提交，避免输入「24」时先把「2」保存上去。
 */
function sanitizeOaConcurrencyDraft(raw: string): string {
  // 兼容中文输入法全角数字（０-９），只保留 ASCII 数字，最多保留前 3 位（上限 128）。
  const half = raw.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  return half.replace(/[^\d]/g, '').slice(0, 3)
}

function OfficeAceConcurrencyControl(props: OfficeAceConcurrencyControlProps) {
  const { value, disabled, groupLabel, inputLabel, lessLabel, moreLabel, onSave } = props
  const [text, setText] = useState(() => String(value))
  const focusedRef = useRef(false)

  useEffect(() => {
    if (!focusedRef.current) setText(String(value))
  }, [value])

  const clamp = (n: number): number => Math.min(OA_MAX_CONCURRENCY_UI, Math.max(1, n))

  function commitText(): void {
    const parsed = Number.parseInt(text, 10)
    const next = Number.isFinite(parsed) ? clamp(parsed) : value
    setText(String(next))
    if (next !== value) onSave(next)
  }

  return (
    <span className={styles.concurrencyStepper} role="group" aria-label={groupLabel}>
      <button
        type="button"
        className={styles.concurrencyButton}
        aria-label={lessLabel}
        disabled={disabled || value <= 1}
        onClick={() => onSave(clamp(value - 1))}
      >
        −
      </button>
      <input
        type="number"
        min={1}
        max={OA_MAX_CONCURRENCY_UI}
        step={1}
        inputMode="numeric"
        className={styles.concurrencyValueInput}
        aria-label={inputLabel}
        disabled={disabled}
        value={text}
        onFocus={(e) => {
          focusedRef.current = true
          e.currentTarget.select()
        }}
        onChange={(e) => setText(sanitizeOaConcurrencyDraft(e.currentTarget.value))}
        onBlur={() => {
          focusedRef.current = false
          commitText()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commitText()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setText(String(value))
          }
        }}
      />
      <button
        type="button"
        className={styles.concurrencyButton}
        aria-label={moreLabel}
        disabled={disabled || value >= OA_MAX_CONCURRENCY_UI}
        onClick={() => onSave(clamp(value + 1))}
      >
        +
      </button>
    </span>
  )
}

const STATUS_API = '/api/officeace/status'
const ENABLED_MODELS_API = '/api/officeace/enabled-models'
const REFRESH_MODELS_API = '/api/officeace/refresh-models'
const TEST_MODEL_API = '/api/officeace/test-model'
const CONTEXT_WINDOW_API = '/api/officeace/context-window'
const MAX_TOKENS_API = '/api/officeace/max-tokens'
const LOGIN_API = '/api/officeace/login'
const LOGIN_STATUS_API = '/api/officeace/login-status'
const CLAIM_API = '/api/officeace/claim'
const ACCOUNTS_API = '/api/officeace/accounts'
const DOCK_API = '/api/officeace/dock'

/** 网关额外型号：不在官方费率表里，默认不放进外层模型选择器，由用户勾选。 */
interface ExtraModelChoice {
  id: string
  name: string
  ratio?: string
  nightDiscount?: boolean
  contextWindow: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
  maxTokens: number
  maxTokensDiscovered?: number
  maxTokensOverride?: number
  supportsImages: boolean
  thinking?: { strengths: string[]; default?: string }
  available: boolean
  unavailableReason?: string
  enabled: boolean
  officialRatio: boolean
  customRatio?: number
}

interface ExtraSelectionDoc {
  enabled: string[]
  ratios: Record<string, number>
  choices: ExtraModelChoice[]
}

type WindowModelTarget = {
  id: string
  contextWindow?: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
  maxTokens?: number
  maxTokensDiscovered?: number
  maxTokensOverride?: number
}

interface OfficeAceAccountRow {
  id: string
  name: string
  userName?: string
  label?: string
  active: boolean
  enabled: boolean
  baseUrl?: string
  expiresAt?: number
  refreshExpiresAt?: number
  storedAt?: number
}

interface OfficeAceUsageLedgerBucket {
  at: number
  credits: number
  tokens: number
}

interface OfficeAceUsageLedgerDay {
  date: string
  credits: number
  tokens: number
}

interface OfficeAceUsageLedger {
  fetchedAt: number
  todayCredits: number
  todayTokens: number
  days: OfficeAceUsageLedgerDay[]
  buckets: OfficeAceUsageLedgerBucket[]
}

type OfficeAceSnapshot = CodeArtsCreditSnapshot & {
  expiringAt?: number
  planExpireAt?: number
  usageLedger?: OfficeAceUsageLedger
}

interface OfficeAceCreditEntry {
  id: string
  credits?: OfficeAceSnapshot
  creditsError?: string
}

interface OfficeAceDockState {
  credits: boolean
  modelDetail: boolean
  autoClaim: boolean
  writable: boolean
}

interface OfficeAceAutoclaimSummary {
  date?: string
  ok?: boolean
  at?: number
  message?: string
  accounts?: Record<string, { date: string; ok: boolean; at: number; message?: string }>
}

interface OfficeAceStatus {
  signedIn: boolean
  status: string
  active: string | null
  uid?: string
  userName?: string
  models?: readonly { id: string; name: string; ratio?: string }[]
  modelCount?: number
  expiresAt?: number
  storedAt?: number
  lastAutoClaim?: OfficeAceAutoclaimSummary | null
  showDock?: boolean
  modelDetail?: boolean
  autoClaim?: boolean
  dock?: Partial<OfficeAceDockState> & { queue?: boolean; sidebar?: boolean }
  writable?: boolean
  accounts?: OfficeAceAccountRow[]
  creditsByAccount?: OfficeAceCreditEntry[]
  credits?: OfficeAceSnapshot
  creditsError?: string
  usage?: CodeArtsWebUsage
}

type StatusPhase = 'loading' | 'ok' | 'failed'

const oaLastTestResults: Record<string, ModelTestResult> = {}

/** 积分消耗统一显示最多两位小数（35.172132 -> 35.17）；0 显示 0。 */
function formatConsumedCredits(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  return String(Math.round(n * 100) / 100)
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function windowTextOf(choice: WindowModelTarget, draft: string | undefined): string {
  if (draft !== undefined) return draft
  const value = choice.contextWindowOverride ?? choice.contextWindow
  return value === undefined ? '' : String(value)
}

function outputTextOf(choice: WindowModelTarget, drafts: Record<string, string>): string {
  const draft = drafts[choice.id]
  if (draft !== undefined) return draft
  return String(choice.maxTokensOverride ?? choice.maxTokens ?? '')
}

/** 额外型号能力小图标：与界面同色系单色线条，文字说明放在 title / aria-label。 */
function ImageCapabilityIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.6" y="2.2" width="8.8" height="7.6" rx="1.4" />
      <circle cx="4.2" cy="4.5" r="0.9" />
      <path d="M2.3 8.6l2.3-2.1 1.7 1.4 1.5-1.2 1.9 1.6" />
    </svg>
  )
}

function ThinkingCapabilityIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.2 6.9a2.8 2.8 0 114.2 0c-.5.5-.8 1-.8 1.5H5c0-.5-.3-1-.8-1.5z" />
      <path d="M4.9 10.1h2.2" />
    </svg>
  )
}

function formatExpireShort(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return ''
  try {
    const d = new Date(ts)
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  } catch {
    return ''
  }
}

function dockStateOf(status: OfficeAceStatus | null): OfficeAceDockState {
  return {
    credits: status?.dock?.credits ?? status?.showDock ?? true,
    modelDetail: status?.dock?.modelDetail ?? status?.modelDetail ?? true,
    autoClaim: status?.dock?.autoClaim ?? status?.autoClaim ?? false,
    writable: status?.writable !== false,
  }
}

function usageOrEmpty(usage: CodeArtsWebUsage | undefined): CodeArtsWebUsage {
  const emptyTotals = { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
  return {
    today: usage?.today ?? emptyTotals,
    allTime: usage?.allTime ?? emptyTotals,
    last30: usage?.last30 ?? emptyTotals,
    byModelToday: usage?.byModelToday ?? [],
    byAccountToday: usage?.byAccountToday ?? {},
    days: usage?.days ?? 0,
    recentDays: usage?.recentDays ?? [],
    todayByHour: usage?.todayByHour ?? [],
    failuresToday: usage?.failuresToday ?? { total: 0, byKind: {} },
    failuresByAccountToday: usage?.failuresByAccountToday ?? {},
    latencyToday: usage?.latencyToday ?? { samples: 0, overflow: false },
    slots: [],
  } as unknown as CodeArtsWebUsage
}

export function OfficeAceCard({ t }: { t: Translate }): React.ReactElement {
  const [status, setStatus] = useState<OfficeAceStatus | null>(null)
  const [statusPhase, setStatusPhase] = useState<StatusPhase>('loading')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)

  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const [loginPending, setLoginPending] = useState(false)
  const [reloginId, setReloginId] = useState<string | null>(null)
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const ledgerSectionRef = useRef<HTMLDivElement | null>(null)
  /** 「查看积分明细 →」点击后置位，切到用量页并等渲染就绪后再滚动定位（替代脆弱的 50ms setTimeout）。 */
  const [pendingLedgerScroll, setPendingLedgerScroll] = useState(false)
  /** 时间基准：每 30s 拨动一次，强制重渲染基于时间的文案（STS/登录有效期等），无需靠数据刷新。 */
  const [nowTs, setNowTs] = useState<number>(() => Date.now())

  const [selection, setSelection] = useState<ModelSelectionDoc['selection'] | null>(null)
  const [draft, setDraft] = useState<string[]>([])
  const [savingModels, setSavingModels] = useState(false)
  const [savedModels, setSavedModels] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null)
  const [modelError, setModelError] = useState<string | null>(null)

  const [windowOpenFor, setWindowOpenFor] = useState<string | null>(null)
  const [windowDrafts, setWindowDrafts] = useState<Record<string, string>>({})
  const [outputDrafts, setOutputDrafts] = useState<Record<string, string>>({})
  const [windowSaving, setWindowSaving] = useState<string | null>(null)
  const [outputSaving, setOutputSaving] = useState<string | null>(null)
  const [windowError, setWindowError] = useState<string | null>(null)
  const windowCommitInFlight = useRef<Set<string>>(new Set())
  const outputCommitInFlight = useRef<Set<string>>(new Set())

  const [testingId, setTestingId] = useState<string | null>(null)
  const [auditingModels, setAuditingModels] = useState(false)
  const [auditMsg, setAuditMsg] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>(() => ({ ...oaLastTestResults }))
  const [extraDoc, setExtraDoc] = useState<ExtraSelectionDoc | null>(null)
  const [extraOpen, setExtraOpen] = useState(false)
  const [extraDraft, setExtraDraft] = useState<string[]>([])
  const [extraRatioDraft, setExtraRatioDraft] = useState<Record<string, string>>({})
  const [savingExtra, setSavingExtra] = useState(false)
  const [auditingExtra, setAuditingExtra] = useState(false)

  const [claimingId, setClaimingId] = useState<string | null>(null)
  const [claimResults, setClaimResults] = useState<Record<string, string>>({})
  const [claimedIds, setClaimedIds] = useState<Record<string, boolean>>({})
  const [flagBusy, setFlagBusy] = useState<string | null>(null)
  const [accountMenuFor, setAccountMenuFor] = useState<string | null>(null)
  const [labelEditingFor, setLabelEditingFor] = useState<string | null>(null)
  const [labelDraft, setLabelDraft] = useState('')
  const [labelSaving, setLabelSaving] = useState(false)
  // 果办自己的并发上限状态（本地 state，不共用码道 concurrency-store，避免两卡同时打开串值）。
  const [concurrencyDefault, setConcurrencyDefault] = useState(4)
  const [concurrencyCaps, setConcurrencyCaps] = useState<Record<string, number>>({})
  /** 本地并发实时快照（GET /api/officeace/concurrency）：各号在飞数与等待队列。 */
  const [concurrencyActive, setConcurrencyActive] = useState<Record<string, number>>({})
  const [concurrencyWaiting, setConcurrencyWaiting] = useState(0)
  const [concurrencyCooling, setConcurrencyCooling] = useState<string[]>([])
  const [concurrencyCoolingDetails, setConcurrencyCoolingDetails] = useState<Record<string, { kind: string; remainingMs: number }>>({})
  const [concurrencySavingId, setConcurrencySavingId] = useState<string | null>(null)
  const [concurrencyError, setConcurrencyError] = useState<string | null>(null)

  const [dockState, setDockState] = useState<OfficeAceDockState>(() => dockStateOf(null))
  const [dockSavingKeys, setDockSavingKeys] = useState<Set<string>>(new Set())
  const [dockError, setDockError] = useState<string | null>(null)

  const [tab, setTab] = useState<CardTab>('accounts')
  const reactId = useId()
  const tabId = (key: CardTab): string => `officeace-tab-${key}-${reactId}`
  const panelId = (key: CardTab): string => `officeace-panel-${key}-${reactId}`

  const stopPolling = useCallback((): void => {
    if (pollTimer.current !== null) {
      clearInterval(pollTimer.current)
      pollTimer.current = null
    }
  }, [])

  useEffect(() => stopPolling, [stopPolling])

  // 菜单 / 窗口弹层点外部收起（与码道同一套 data-* 标记规则）
  useEffect(() => {
    if (accountMenuFor === null) return
    function onPointerDown(event: MouseEvent): void {
      const target = event.target
      if (target instanceof Element && target.closest('[data-account-menu]') !== null) return
      setAccountMenuFor(null)
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setAccountMenuFor(null)
    }
    document.addEventListener('click', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [accountMenuFor])

  const applyExtraDoc = useCallback((extra: ExtraSelectionDoc | undefined): void => {
    if (extra === undefined || !Array.isArray(extra.choices)) return
    setExtraDoc(extra)
    setExtraDraft(extra.choices.filter(c => c.enabled).map(c => c.id))
    const ratioMap: Record<string, string> = {}
    for (const [k, v] of Object.entries(extra.ratios ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) ratioMap[k] = String(v)
    }
    setExtraRatioDraft(ratioMap)
  }, [])

  const loadSelection = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(ENABLED_MODELS_API, { headers: { Accept: 'application/json' } })
      if (!res.ok) return
      const data = (await res.json()) as ModelSelectionDoc & { selection?: ModelSelectionDoc['selection']; extra?: ExtraSelectionDoc }
      applyExtraDoc(data.extra)
      const sel = data.selection
      if (sel !== undefined && Array.isArray(sel.choices)) {
        setSelection(sel)
        setDraft(sel.choices.filter(c => c.enabled).map(c => c.id))
        setSavedModels(true)
      }
    } catch {
      /* 模型清单暂时读不到不影响账号页 */
    }
  }, [applyExtraDoc])

  interface OfficeAceConcurrencySnapshot {
    default?: number
    caps?: Record<string, number>
    active?: Record<string, number>
    waiting?: number
    cooling?: string[]
    coolingDetails?: { id?: string; kind?: string; remainingMs?: number }[]
  }
  const applyConcurrencySnapshot = (data: OfficeAceConcurrencySnapshot): void => {
    if (typeof data.default === 'number') setConcurrencyDefault(data.default)
    if (data.caps && typeof data.caps === 'object') setConcurrencyCaps({ ...data.caps })
    if (data.active && typeof data.active === 'object') {
      const active: Record<string, number> = {}
      for (const [id, n] of Object.entries(data.active)) {
        if (typeof n === 'number' && Number.isFinite(n) && n > 0) active[id] = Math.floor(n)
      }
      setConcurrencyActive(active)
    }
    if (typeof data.waiting === 'number' && Number.isFinite(data.waiting)) {
      setConcurrencyWaiting(Math.max(0, Math.floor(data.waiting)))
    }
    if (Array.isArray(data.cooling)) {
      setConcurrencyCooling(data.cooling.filter((id): id is string => typeof id === 'string'))
    }
    const details: Record<string, { kind: string; remainingMs: number }> = {}
    if (Array.isArray(data.coolingDetails)) {
      for (const entry of data.coolingDetails) {
        if (typeof entry?.id !== 'string' || entry.id === '') continue
        details[entry.id] = {
          kind: typeof entry.kind === 'string' ? entry.kind : 'rate',
          remainingMs: typeof entry.remainingMs === 'number' && Number.isFinite(entry.remainingMs)
            ? Math.max(0, entry.remainingMs)
            : 0,
        }
      }
    }
    setConcurrencyCoolingDetails(details)
  }
  const refreshConcurrency = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(OFFICEACE_CONCURRENCY_API, { headers: { Accept: 'application/json' } })
      if (!res.ok) return
      applyConcurrencySnapshot((await res.json()) as OfficeAceConcurrencySnapshot)
    } catch {
      /* 老后端没有这条路由时保持默认 4 */
    }
  }, [])

  const saveAccountConcurrency = useCallback(async (accountId: string, next: number): Promise<void> => {
    const previous = concurrencyCaps
    const before = previous[accountId] ?? concurrencyDefault
    if (before === next || concurrencySavingId !== null) return
    setConcurrencyCaps({ ...previous, [accountId]: next })
    setConcurrencySavingId(accountId)
    setConcurrencyError(null)
    try {
      const res = await fetch(OFFICEACE_CONCURRENCY_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: accountId, value: next }),
      })
      const data = (await res.json().catch(() => ({}))) as OfficeAceConcurrencySnapshot & { error?: string }
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      applyConcurrencySnapshot(data)
    } catch (error: unknown) {
      setConcurrencyCaps(previous)
      setConcurrencyError(error instanceof Error ? error.message : String(error))
    } finally {
      setConcurrencySavingId(null)
    }
  }, [concurrencyCaps, concurrencyDefault, concurrencySavingId])

  
  const refresh = useCallback(async (force = false): Promise<void> => {
    try {
      const res = await fetch(force ? `${STATUS_API}?force=1` : STATUS_API, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as OfficeAceStatus
      setStatus(data)
      setDockState(dockStateOf(data))
      setStatusPhase('ok')
      setLoadError(null)
    } catch (error) {
      setStatusPhase('failed')
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void refresh(false)
    void loadSelection()
    void refreshConcurrency()
  }, [refresh, loadSelection, refreshConcurrency])

  // 顺手刷新：并发在飞数 / 本地等待队列是实时状态，卡片打开期间每 3 秒轻量轮询本机路由。
  useEffect(() => {
    const timer = window.setInterval(() => void refreshConcurrency(), 3_000)
    return () => window.clearInterval(timer)
  }, [refreshConcurrency])

  // 积分 / 用量本地账本定期刷新（只读缓存，不触发上游 force）
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(false), 60_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  // 基于时间的文案（STS/登录有效期）每 30s 拨动时间基准，过期后自动切换文案，不依赖数据刷新。
  useEffect(() => {
    const timer = window.setInterval(() => setNowTs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // 切回浏览器标签页立即刷新一次状态（后台标签的定时器可能被节流，回来时补一次）。
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void refresh(false)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

  // 收起窗口弹层前先提交尚未落库的草稿
  const closeWindow = useCallback((): void => {
    const id = windowOpenFor
    setWindowOpenFor(null)
    if (id === null) return
    const choice: WindowModelTarget | undefined =
      (selection?.choices ?? []).find(entry => entry.id === id)
      ?? (extraDoc?.choices ?? []).find(entry => entry.id === id)
    if (choice === undefined) return
    const winDraft = windowDrafts[id]
    if (winDraft !== undefined) void commitWindow(choice, winDraft)
    const outDraft = outputDrafts[id]
    if (outDraft !== undefined) void commitOutput(choice, outDraft)
  }, [windowOpenFor, selection, extraDoc, windowDrafts, outputDrafts])

  // Esc 取消：丢弃未提交的规格草稿并收起弹层（不提交、不冒泡去关掉整个设置弹窗）。
  const cancelWindow = useCallback((): void => {
    const id = windowOpenFor
    setWindowOpenFor(null)
    if (id === null) return
    clearDraftOf(setWindowDrafts, id)
    clearDraftOf(setOutputDrafts, id)
  }, [windowOpenFor])

  useEffect(() => {
    if (windowOpenFor === null) return
    function onPointerDown(event: MouseEvent): void {
      const target = event.target
      if (target instanceof Element && target.closest('[data-window-anchor]') !== null) return
      closeWindow()
    }
    document.addEventListener('click', onPointerDown)
    return () => document.removeEventListener('click', onPointerDown)
  }, [windowOpenFor, closeWindow])

  async function startOAuthLogin(targetId?: string): Promise<void> {
    setBusy(true)
    setMsg(null)
    setLoginPending(true)
    if (targetId !== undefined) setReloginId(targetId)
    const finish = (): void => {
      stopPolling()
      setLoginUrl(null)
      setLoginPending(false)
      setReloginId(null)
    }
    try {
      const res = await fetch(LOGIN_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(targetId === undefined ? {} : { account: targetId }),
      })
      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string; id?: string; sessionId?: string }
      if (!res.ok || typeof data.url !== 'string') {
        setMsg(data.error ?? `HTTP ${res.status}`)
        finish()
        return
      }
      setLoginUrl(data.url)
      if (typeof window !== 'undefined') window.open(data.url, '_blank')
      const sessionId = String(data.sessionId ?? data.id ?? '')
      const startedAt = Date.now()
      stopPolling()
      pollTimer.current = setInterval(() => {
        void (async (): Promise<void> => {
          if (Date.now() - startedAt > 5 * 60_000) {
            finish()
            setMsg(t('loginFailed'))
            return
          }
          try {
            const r = await fetch(`${LOGIN_STATUS_API}?id=${encodeURIComponent(sessionId)}`, {
              headers: { Accept: 'application/json' },
            })
            const st = (await r.json().catch(() => ({ status: 'pending' }))) as {
              status?: string
              error?: string
              conflict?: boolean
            }
            if (r.status === 404 || st.status === 'unknown') {
              finish()
              await refresh(false)
              await loadSelection()
              return
            }
            if (st.status === 'ok') {
              finish()
              if (st.conflict === true) setMsg(t('reloginOtherAccount'))
              await refresh(false)
              await loadSelection()
              return
            }
            if (st.status === 'error') {
              finish()
              setMsg(typeof st.error === 'string' && st.error !== '' ? st.error : t('loginFailed'))
            }
          } catch {
            /* 单次轮询网络抖动忽略，下个周期再试 */
          }
        })()
      }, 2000)
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
      finish()
    } finally {
      setBusy(false)
    }
  }

  async function postJson(url: string, body: unknown, method = 'POST'): Promise<Response> {
    return fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async function setAccountEnabled(id: string, enabled: boolean): Promise<void> {
    setFlagBusy(id)
    setMsg(null)
    try {
      const res = await postJson(ACCOUNTS_API, { id, enabled })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      await refresh(false)
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setFlagBusy(null)
    }
  }

  async function saveAccountLabel(id: string): Promise<void> {
    if (labelSaving) return
    setLabelSaving(true)
    setMsg(null)
    try {
      const res = await postJson(ACCOUNTS_API, { id, action: 'meta', label: labelDraft.trim() })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      setLabelEditingFor(null)
      setLabelDraft('')
      await refresh(false)
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setLabelSaving(false)
    }
  }

  async function switchActiveAccount(id: string): Promise<void> {
    setFlagBusy(id)
    setMsg(null)
    try {
      const res = await postJson(ACCOUNTS_API, { id, action: 'switch' })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      await refresh(true)
      await loadSelection()
      // 后端切号后后台重拉倍率，2 秒后再同步一次最新目录
      setTimeout(() => {
        void refresh(false)
        void loadSelection()
      }, 2000)
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setFlagBusy(null)
    }
  }

  async function removeAccount(id: string): Promise<void> {
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch(`${ACCOUNTS_API}?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      await refresh(true)
      await loadSelection()
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  async function claim(targetId?: string): Promise<void> {
    const key = targetId ?? CLAIM_ALL
    setClaimingId(key)
    try {
      const res = await postJson(CLAIM_API, targetId === undefined ? {} : { id: targetId })
      const data = (await res.json().catch(() => ({}))) as ClaimResponse
      if (!res.ok && targetId === undefined) {
        setMsg(data.message ?? `HTTP ${res.status}`)
      }
      const accountIds = (status?.accounts ?? []).map(a => a.id)
      const messages = claimMessagesOf(data, targetId === undefined ? accountIds : [targetId], t)
      setClaimResults(prev => ({ ...prev, ...messages }))
      const updates: Record<string, boolean> = {}
      for (const result of data.results ?? []) {
        if (result.id === undefined) continue
        if (result.claimed === true || result.state === 'already') updates[result.id] = true
      }
      if (targetId !== undefined && (data.claimed === true || data.state === 'already')) updates[targetId] = true
      setClaimedIds(prev => ({ ...prev, ...updates }))
      await refresh(false)
    } catch (error) {
      setMsg(error instanceof Error ? error.message : String(error))
    } finally {
      setClaimingId(null)
    }
  }

  // ---- 模型勾选与窗口/输出上限 ----
  const all = selection?.choices.length ?? 0
  const wire = draft.length === all ? [] : draft
  const savedIds = selection?.choices.filter(c => c.enabled).map(c => c.id) ?? []
  const dirty = savedIds.length !== draft.length || savedIds.some(id => !draft.includes(id))

  function setModel(id: string, on: boolean): void {
    setSavedModels(false)
    setModelError(null)
    setDraft(current => (on ? [...current, id] : current.filter(e => e !== id)))
  }

  async function saveModels(): Promise<void> {
    // [] 在语义上等于「全部启用」，0 个勾选时不允许直接落盘。
    if (draft.length === 0) {
      setModelError(t('oaKeepOneModel'))
      return
    }
    setSavingModels(true)
    setModelError(null)
    try {
      const res = await postJson(ENABLED_MODELS_API, { enabledModels: wire })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error ?? `HTTP ${res.status}`)
      }
      const data = (await res.json()) as ModelSelectionDoc
      setSelection(data.selection)
      setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
      setSavedModels(true)
    } catch (error) {
      setModelError(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingModels(false)
    }
  }

  async function refreshCatalog(): Promise<void> {
    setRefreshing(true)
    setRefreshMsg(null)
    try {
      const res = await postJson(REFRESH_MODELS_API, {})
      const data = (await res.json().catch(() => ({}))) as { selection?: ModelSelectionDoc['selection']; models?: number; message?: string; error?: string; extra?: ExtraSelectionDoc }
      if (!res.ok) throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`)
      applyExtraDoc(data.extra)
      if (data.selection !== undefined) {
        setSelection(data.selection)
        setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
        setSavedModels(true)
      }
      setRefreshMsg(t('oaRefreshed', { n: data.models ?? data.selection?.choices.length ?? 0 }))
    } catch (error) {
      setRefreshMsg(t('refreshFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setRefreshing(false)
    }
  }

  function clearDraftOf(setter: Dispatch<SetStateAction<Record<string, string>>>, id: string): void {
    setter(current => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
  }

  async function commitWindow(choice: WindowModelTarget, raw: string): Promise<void> {
    if (windowCommitInFlight.current.has(choice.id)) return
    const base = choice.contextWindowDiscovered ?? choice.contextWindow
    const text = raw.trim()
    let target: number | null = null
    if (text !== '') {
      const parsed = Math.floor(Number(text))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        clearDraftOf(setWindowDrafts, choice.id)
        return
      }
      target = base !== undefined && parsed === base ? null : parsed
    }
    const before = choice.contextWindowOverride ?? null
    if (target === before) {
      clearDraftOf(setWindowDrafts, choice.id)
      return
    }
    windowCommitInFlight.current.add(choice.id)
    setWindowSaving(choice.id)
    setWindowError(null)
    try {
      const res = await postJson(CONTEXT_WINDOW_API, { id: choice.id, window: target })
      const data = (await res.json().catch(() => null)) as (ModelSelectionDoc & { error?: string; extra?: ExtraSelectionDoc }) | null
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      if (data !== null && data.selection !== undefined) setSelection(data.selection)
      if (data !== null && data.extra !== undefined) setExtraDoc(data.extra)
    } catch (error) {
      setWindowError(error instanceof Error ? error.message : String(error))
    } finally {
      clearDraftOf(setWindowDrafts, choice.id)
      windowCommitInFlight.current.delete(choice.id)
      setWindowSaving(null)
    }
  }

  async function commitOutput(choice: WindowModelTarget, raw: string): Promise<void> {
    if (outputCommitInFlight.current.has(choice.id)) return
    const base = choice.maxTokensDiscovered ?? choice.maxTokens
    const text = raw.trim()
    let target: number | null = null
    if (text !== '') {
      const parsed = Math.floor(Number(text))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        clearDraftOf(setOutputDrafts, choice.id)
        return
      }
      target = base !== undefined && parsed === base ? null : parsed
    }
    const before = choice.maxTokensOverride ?? null
    if (target === before) {
      clearDraftOf(setOutputDrafts, choice.id)
      return
    }
    outputCommitInFlight.current.add(choice.id)
    setOutputSaving(choice.id)
    setWindowError(null)
    try {
      const res = await postJson(MAX_TOKENS_API, { id: choice.id, tokens: target })
      const data = (await res.json().catch(() => null)) as (ModelSelectionDoc & { error?: string; extra?: ExtraSelectionDoc }) | null
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      if (data !== null && data.selection !== undefined) setSelection(data.selection)
      if (data !== null && data.extra !== undefined) setExtraDoc(data.extra)
    } catch (error) {
      setWindowError(error instanceof Error ? error.message : String(error))
    } finally {
      clearDraftOf(setOutputDrafts, choice.id)
      outputCommitInFlight.current.delete(choice.id)
      setOutputSaving(null)
    }
  }

  function setExtraEnabled(id: string, on: boolean): void {
    setExtraDraft(current => (on ? (current.includes(id) ? current : [...current, id]) : current.filter(e => e !== id)))
  }

  async function saveExtra(): Promise<void> {
    setSavingExtra(true)
    setModelError(null)
    try {
      const ratios: Record<string, number> = {}
      for (const [k, raw] of Object.entries(extraRatioDraft)) {
        const num = Number(raw)
        if (raw.trim() !== '' && Number.isFinite(num) && num > 0 && num <= 100) ratios[k] = num
      }
      // 只提交当前候选里的勾选，避免把已下架旧 id 留在配置里。
      const candidateSet = new Set((extraDoc?.choices ?? []).map(c => c.id))
      const payloadIds = extraDraft.filter(id => candidateSet.has(id))
      const res = await postJson(ENABLED_MODELS_API, { extraEnabled: payloadIds, extraRatios: ratios })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; selection?: ModelSelectionDoc['selection']; extra?: ExtraSelectionDoc }
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      if (data.selection !== undefined) {
        setSelection(data.selection)
        setDraft(data.selection.choices.filter(c => c.enabled).map(c => c.id))
        setSavedModels(true)
      }
      applyExtraDoc(data.extra)
      void refresh(false)
    } catch (error) {
      setModelError(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingExtra(false)
    }
  }

  async function testExtraModel(id: string): Promise<void> {
    // testModel 写入后端不可用黑名单；随后重新拉 selection，让「不可用」标签立即反映结果。
    await testModel(id)
    await loadSelection()
  }

  async function auditExtra(): Promise<void> {
    if (extraDoc === null || auditingExtra) return
    setAuditingExtra(true)
    try {
      for (const c of extraDoc.choices) {
        await testModel(c.id)
        await loadSelection()
      }
    } finally {
      setAuditingExtra(false)
    }
  }

  function recordTest(id: string, result: ModelTestResult): void {
    oaLastTestResults[id] = result
    setTestResults(current => ({ ...current, [id]: result }))
  }

  async function testModel(id: string): Promise<void> {
    setTestingId(id)
    delete oaLastTestResults[id]
    setTestResults(current => {
      const next = { ...current }
      delete next[id]
      return next
    })
    try {
      const res = await postJson(TEST_MODEL_API, { id })
      const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string; ms?: number } | null
      if (!res.ok) throw new Error(data?.message ?? `HTTP ${res.status}`)
      recordTest(id, { ok: data?.ok === true, message: data?.message ?? '', ...(data?.ms === undefined ? {} : { ms: data.ms }) })
    } catch (error) {
      recordTest(id, { ok: false, message: error instanceof Error ? error.message : String(error) })
    } finally {
      setTestingId(null)
    }
  }

  /**
   * 批量实测网关返回的「active」模型：明确 404/401 的由后端直接写入持久化不可用黑名单并刷新目录，
   * 实测结束后重读选择集，这些型号从卡片列表和模型选择器里一并消失（429/超时不误杀）。
   */
  async function auditModels(): Promise<void> {
    if (selection === null || auditingModels || selection.choices.length === 0) return
    setAuditingModels(true)
    setAuditMsg(null)
    setModelError(null)
    const targets = [...selection.choices]
    let okCount = 0
    let deadCount = 0
    try {
      // 串行逐测，避免并发触发上游每分钟限流造成误报
      for (const choice of targets) {
        setTestingId(choice.id)
        try {
          const res = await postJson(TEST_MODEL_API, { id: choice.id })
          const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string; ms?: number; unavailable?: boolean } | null
          const message = data?.message ?? (res.ok ? '' : `HTTP ${res.status}`)
          const ok = res.ok && data?.ok === true
          recordTest(choice.id, { ok, message, ...(data?.ms === undefined ? {} : { ms: data.ms }) })
          if (ok) okCount += 1
          else if (data?.unavailable === true || (res.ok && /HTTP (401|404)|does not exist|does not have access|ModelArts\.81009/i.test(message))) deadCount += 1
        } catch (error) {
          recordTest(choice.id, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      }
      await loadSelection()
      await refresh(false)
      setAuditMsg(t('oaAuditDone', { ok: okCount, dead: deadCount }))
    } finally {
      setTestingId(null)
      setAuditingModels(false)
    }
  }

  type OfficeAceDockToggleKey = 'credits' | 'modelDetail' | 'autoClaim'

  async function toggleDock(key: OfficeAceDockToggleKey, on: boolean): Promise<void> {
    setDockState(prev => ({ ...prev, [key]: on }))
    setDockSavingKeys(prev => new Set(prev).add(key))
    setDockError(null)
    try {
      const body: Record<string, boolean> = key === 'credits' ? { credits: on } : { [key]: on }
      const res = await postJson(DOCK_API, body)
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        dock?: Partial<OfficeAceDockState>
      }
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      if (data.dock !== undefined) {
        const nextDock = data.dock
        setDockState(prev => ({
          ...prev,
          ...nextDock,
          credits: nextDock.credits ?? on,
        }))
      }
      // 通知底部/工具行果办积分条立即重读 flags（不碰码道全局 dock-store）
      window.dispatchEvent(new CustomEvent(OFFICEACE_DOCK_REFRESH_EVENT))
    } catch (error) {
      setDockError(error instanceof Error ? error.message : String(error))
      await refresh(false)
    } finally {
      setDockSavingKeys(prev => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  const signedIn = status?.status === 'signed-in' || (status?.signedIn === true && (status?.accounts?.length ?? 0) > 0)
  const expired = status?.status === 'expired'
  const loading = statusPhase === 'loading'
  const failed = statusPhase === 'failed' && status === null
  const accounts = status?.accounts ?? []

  const dotState: StateDotState = !loading && signedIn ? 'done' : !loading && expired ? 'warning' : 'idle'
  const statusText = loading
    ? t('statusLoading')
    : failed
      ? t('statusUnavailable')
      : signedIn
        ? t('statusSignedIn')
        : expired
          ? t('statusExpired')
          : t('statusSignedOut')
  const meta = status?.storedAt !== undefined ? t('storedMetaNoLabel', { time: formatStored(status.storedAt) }) : ''
  const descText = loading ? t('descLoading') : failed ? null : signedIn ? t('oaDescSignedIn') : t('oaDescSignedOut')

  const creditFor = (id: string): OfficeAceCreditEntry | undefined => {
    const entries = status?.creditsByAccount ?? []
    const entry = entries.find(item => item.id === id)
    if (entry !== undefined) return entry
    if (entries.length === 0 && accounts.length === 1 && (status?.credits !== undefined || status?.creditsError !== undefined)) {
      return { id, ...(status.credits === undefined ? {} : { credits: status.credits }), ...(status.creditsError === undefined ? {} : { creditsError: status.creditsError }) }
    }
    return undefined
  }

  const ledgerAccounts = accounts
    .map(account => ({ account, ledger: creditFor(account.id)?.credits?.usageLedger }))
    .filter((entry): entry is { account: OfficeAceAccountRow; ledger: OfficeAceUsageLedger } => entry.ledger !== undefined)

  // 「查看积分明细 →」：切到用量页后，等 DOM 提交（双层 rAF）再滚到官方明细区块；数据未就绪有兜底 timer。
  useEffect(() => {
    if (!pendingLedgerScroll || tab !== 'usage') return
    let raf1 = 0
    let raf2 = 0
    let fallback = 0
    const doScroll = (): boolean => {
      const el = ledgerSectionRef.current
      if (el === null) return false
      el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      setPendingLedgerScroll(false)
      return true
    }
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (!doScroll()) fallback = window.setTimeout(() => { doScroll() }, 400)
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      window.clearTimeout(fallback)
    }
  }, [pendingLedgerScroll, tab, statusPhase, ledgerAccounts.length])

  const extraSelectableIds = (extraDoc?.choices ?? []).filter(c => c.available).map(c => c.id)
  const extraAllSelected = extraSelectableIds.length > 0 && extraSelectableIds.every(id => extraDraft.includes(id))

  const tabItems: Record<CardTab, SegmentedTab<CardTab>> = {
    accounts: {
      value: 'accounts',
      label: t('tabAccounts', { n: accounts.length }),
      id: tabId('accounts'),
      panelId: panelId('accounts'),
    },
    models: {
      value: 'models',
      label: t('tabModels', { n: draft.length, total: all }),
      id: tabId('models'),
      panelId: panelId('models'),
    },
    usage: {
      value: 'usage',
      label: t('tabUsage'),
      id: tabId('usage'),
      panelId: panelId('usage'),
    },
    display: {
      value: 'display',
      label: t('tabDisplay'),
      id: tabId('display'),
      panelId: panelId('display'),
    },
  }
  const tabs: readonly [SegmentedTab<CardTab>, ...SegmentedTab<CardTab>[]] = [
    tabItems.accounts, tabItems.models, tabItems.usage, tabItems.display,
  ]
  const activeTab: CardTab = tabs.some(item => item.value === tab) ? tab : 'accounts'

  const accountLineOf = (account: OfficeAceAccountRow): string => {
    const primary: string[] = []
    const stored = formatStored(account.storedAt)
    if (stored !== '') primary.push(t('oaAccountStored', { time: stored }))
    const loginExp = account.refreshExpiresAt
    if (typeof loginExp === 'number' && Number.isFinite(loginExp) && loginExp > 0) {
      primary.push(loginExp <= nowTs
        ? t('oaAccountLoginExpired', { time: formatStored(loginExp) })
        : t('oaAccountLoginValidUntil', { time: formatStored(loginExp) }))
    }
    const lines: string[] = []
    if (primary.length > 0) lines.push(primary.join(' · '))
    const stsExp = account.expiresAt
    if (typeof stsExp === 'number' && Number.isFinite(stsExp) && stsExp > 0) {
      lines.push(stsExp <= nowTs
        ? t('oaAccountStsExpired', { time: formatStored(stsExp) })
        : t('oaAccountStsExpires', { time: formatStored(stsExp) }))
    }
    return lines.join('\n')
  }

  const coolingLabelOf = (kind: string | undefined): string => {
    if (kind === 'rpm') return t('oaAccountCoolingRpm')
    if (kind === 'rps') return t('oaAccountCoolingRps')
    if (kind === 'concurrency') return t('oaAccountCoolingConcurrency')
    if (kind === 'rate') return t('oaAccountCoolingRate')
    return t('oaAccountCooling')
  }

  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <div className={styles.headText}>
          <span className={styles.nameRow}>
            <span className={styles.name}>{t('oaCardTitle')}</span>
            <span className={styles.version}>v{CODEARTS_VERSION}</span>
          </span>
          <span className={styles.statusLine}>
            <StateDot state={dotState} />
            {statusText}
          </span>
          {meta !== '' && <span className={styles.meta}>{meta}</span>}
          {descText !== null && <span className={styles.desc}>{descText}</span>}
        </div>
        <div className={styles.headerAside}>
          <RepoLink t={t} />
          <Button variant="outline" size="sm" disabled={busy || loading} onClick={() => { void refresh(true); void loadSelection() }}>
            {t('refresh')}
          </Button>
        </div>
      </div>

      <div className={styles.body}>
        {failed ? (
          <div className={styles.section}>
            <p className={styles.error}>{t('loadFailed', { message: loadError ?? '' })}</p>
            <div className={styles.actions}>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void refresh(true)}>
                {t('retry')}
              </Button>
            </div>
          </div>
        ) : loading ? (
          <div className={styles.skeleton} aria-busy="true" aria-label={t('statusLoading')}>
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
          </div>
        ) : signedIn ? (
          <>
            <SegmentedTabs
              size="sm"
              className={styles.tabs}
              items={tabs}
              value={activeTab}
              onChange={(value) => setTab(value as CardTab)}
              label={t('tabsLabel')}
            />

            <TabPanel id={panelId('accounts')} labelledBy={tabId('accounts')} active={activeTab === 'accounts'}>
              <div className={styles.section}>
                <div className={`${styles.listHead} ${styles.listHeadEnd}`}>
                  <span className={styles.listOps}>
                    <Button variant="primary" size="sm" disabled={busy || loginPending} onClick={() => void startOAuthLogin()}>
                      {loginPending && reloginId === null ? t('signingIn') : t('addAccount')}
                    </Button>
                  </span>
                </div>

                {loginUrl !== null && (
                  <p className={styles.hint}>
                    {t('openManually')}{' '}
                    <a className={styles.link} href={loginUrl} target="_blank" rel="noreferrer">{loginUrl}</a>
                  </p>
                )}

                {concurrencyWaiting > 0 && (
                  <p className={styles.hint}>{t('oaConcurrencyWaiting', { count: concurrencyWaiting })}</p>
                )}

                <div className={styles.accList}>
                  {accounts.map((account, accountIndex) => {
                    const credit = creditFor(account.id)
                    const snapshot = credit?.credits
                    const c = snapshot?.credits
                    const planExpireAt = snapshot?.planExpireAt
                    const expiringAt = snapshot?.expiringAt
                    const ledger = snapshot?.usageLedger
                    const balanceState = officeAceBalanceState(c?.total.remain)
                    const lowBalance = balanceState === 'low'
                    const exhausted = balanceState === 'exhausted'
                    const claimedToday = claimedIds[account.id] === true || snapshot?.welfare?.claimedToday === true
                    const activeNow = concurrencyActive[account.id] ?? 0
                    const capNow = concurrencyCaps[account.id] ?? concurrencyDefault
                    const coolingDetail = concurrencyCoolingDetails[account.id]
                    const coolingNow = coolingDetail !== undefined || concurrencyCooling.includes(account.id)
                    const coolingLabel = coolingLabelOf(coolingDetail?.kind)
                    const coolingHint = coolingNow && coolingDetail !== undefined && coolingDetail.remainingMs > 0
                      ? t('oaAccountCoolingHint', {
                        reason: coolingLabel,
                        seconds: String(Math.max(1, Math.ceil(coolingDetail.remainingMs / 1000))),
                        active: activeNow,
                        cap: capNow,
                      })
                      : t('oaAccountConcurrencyLiveHint', { active: activeNow, cap: capNow })
                    const loginExpired = typeof account.refreshExpiresAt === 'number'
                      && Number.isFinite(account.refreshExpiresAt)
                      && account.refreshExpiresAt > 0
                      && account.refreshExpiresAt <= nowTs
                    return (
                      <AccountCardView
                        key={account.id}
                        index={accountIndex}
                        name={account.name || account.id}
                        titleTags={(account.active || loginExpired || exhausted) ? (
                          <>
                            {account.active && <Tag tone="success">{t('oaCurrentAccount')}</Tag>}
                            {loginExpired && <Tag tone="warning">{t('oaAccountLoginExpiredTag')}</Tag>}
                            {exhausted && <Tag tone="warning">{t('creditsDockExhausted')}</Tag>}
                          </>
                        ) : undefined}
                        planName={c?.planName}
                        preciseCredits
                        switchChecked={account.enabled}
                        switchDisabled={busy || flagBusy === account.id}
                        onSwitch={next => void setAccountEnabled(account.id, next)}
                        credit={credit}
                        todayRequests={status?.usage?.byAccountToday?.[account.id]?.requests ?? 0}
                        todayFailures={status?.usage?.failuresByAccountToday?.[account.id] ?? 0}
                        kvExtra={
                          <>
                            <span className={styles.accountConcurrencyInline}>
                              <span className={styles.accountConcurrencyLabel}>{t('concurrencyLabel')}</span>
                              <Tooltip label={t('oaConcurrencyHint')} side="top" portal maxWidth={300}>
                                <span className={styles.concurrencyTip} tabIndex={0}>?</span>
                              </Tooltip>
                              <OfficeAceConcurrencyControl
                                value={concurrencyCaps[account.id] ?? concurrencyDefault}
                                disabled={concurrencySavingId !== null}
                                groupLabel={`${account.name || account.id} ${t('concurrencyLabel')}`}
                                inputLabel={`${account.name || account.id} ${t('concurrencyLabel')}`}
                                lessLabel={t('concurrencyLess')}
                                moreLabel={t('concurrencyMore')}
                                onSave={next => void saveAccountConcurrency(account.id, next)}
                              />
                              <Tooltip
                                label={coolingHint}
                                side="top"
                                portal
                                maxWidth={280}
                              >
                                <span
                                  tabIndex={0}
                                  className={coolingNow
                                    ? styles.concurrencyCoolingTag
                                    : activeNow >= capNow
                                      ? styles.concurrencyMeterFull
                                      : styles.concurrencyMeter}
                                >
                                  {coolingNow
                                    ? coolingLabel
                                    : t('oaAccountConcurrencyLive', { active: activeNow, cap: capNow })}
                                </span>
                              </Tooltip>
                            </span>
                            {!account.active && (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy || flagBusy === account.id}
                                onClick={() => void switchActiveAccount(account.id)}
                              >
                                {t('oaMakeActive')}
                              </Button>
                            )}
                          </>
                        }
                        claiming={claimingId === account.id || claimingId === CLAIM_ALL}
                        claimedToday={claimedToday}
                        onClaim={() => void claim(account.id)}
                        accountLine={accountLineOf(account)}
                        claimResult={claimResults[account.id]}
                        formatPeriod={date => t('oaPlanExpire', { date: planExpireAt !== undefined ? formatStored(planExpireAt).split(' ')[0] : date })}
                        extraQuotaMeta={
                          <>
                            {exhausted && (
                              <span style={{ color: 'var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary))' }}>
                                {t('oaBalanceExhaustedInline')}
                              </span>
                            )}
                            {lowBalance && (
                              <span style={{ color: 'var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary))' }}>
                                {t('oaLowBalanceInline', { threshold: String(OFFICEACE_LOW_BALANCE_THRESHOLD) })}
                              </span>
                            )}
                            {(c?.total.expiring ?? 0) > 0 && expiringAt !== undefined ? (
                              <span>{t('oaBonusExpireAt', { time: formatExpireShort(expiringAt) || formatStored(expiringAt) })}</span>
                            ) : null}
                            {ledger !== undefined && ledger.todayCredits > 0 && (
                              <span>{t('oaTodayCreditsUsed', { credits: formatConsumedCredits(ledger.todayCredits) })}</span>
                            )}
                          </>
                        }
                        actionsSlot={
                          labelEditingFor === account.id ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <input
                                type="text"
                                className={styles.windowInput}
                                style={{ width: 132, flex: 'none' }}
                                maxLength={40}
                                autoFocus
                                placeholder={t('oaLabelPlaceholder')}
                                aria-label={t('oaEditLabel')}
                                value={labelDraft}
                                disabled={labelSaving}
                                onChange={(e) => setLabelDraft(e.currentTarget.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    void saveAccountLabel(account.id)
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault()
                                    e.stopPropagation()
                                    setLabelEditingFor(null)
                                    setLabelDraft('')
                                  }
                                }}
                              />
                              <Button variant="primary" size="sm" disabled={labelSaving} onClick={() => void saveAccountLabel(account.id)}>
                                {labelSaving ? t('saving') : t('oaLabelSave')}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={labelSaving}
                                onClick={() => {
                                  setLabelEditingFor(null)
                                  setLabelDraft('')
                                }}
                              >
                                {t('oaLabelCancel')}
                              </Button>
                            </span>
                          ) : (
                          <>
                            <Button
                              className={styles.accountActionButton}
                              variant="outline"
                              size="sm"
                              disabled={busy || loginPending || flagBusy === account.id}
                              onClick={() => void startOAuthLogin(account.id)}
                            >
                              {reloginId === account.id && loginPending ? t('reloginPending') : t('accountRelogin')}
                            </Button>
                            <span className={styles.accountMenuAnchor} data-account-menu>
                              <Button
                                className={styles.accountActionButton}
                                variant="outline"
                                size="sm"
                                aria-expanded={accountMenuFor === account.id}
                                aria-label={t('accountMore')}
                                disabled={busy || loginPending || flagBusy === account.id}
                                onClick={() => setAccountMenuFor(current => (current === account.id ? null : account.id))}
                              >
                                ⋯
                              </Button>
                              {accountMenuFor === account.id && (
                                <div className={styles.accountMenu} role="menu">
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className={styles.accountMenuItem}
                                    onClick={() => {
                                      setAccountMenuFor(null)
                                      setLabelDraft(account.label ?? '')
                                      setLabelEditingFor(account.id)
                                    }}
                                  >
                                    {t('oaEditLabel')}
                                  </button>
                                  {!account.active && (
                                    <button
                                      type="button"
                                      role="menuitem"
                                      className={styles.accountMenuItem}
                                      onClick={() => {
                                        setAccountMenuFor(null)
                                        void switchActiveAccount(account.id)
                                      }}
                                    >
                                      {t('oaMakeActive')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className={styles.accountMenuItem}
                                    onClick={() => {
                                      setAccountMenuFor(null)
                                      setTab('usage')
                                      setPendingLedgerScroll(true)
                                    }}
                                  >
                                    {t('creditsDetailLink')}
                                  </button>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className={`${styles.accountMenuItem} ${styles.danger}`}
                                    onClick={() => {
                                      setAccountMenuFor(null)
                                      void removeAccount(account.id)
                                    }}
                                  >
                                    {t('accountRemove')}
                                  </button>
                                </div>
                              )}
                            </span>
                          </>
                          )
                        }
                        t={t}
                      />
                    )
                  })}
                </div>
                {accounts.length > 1 && (
                  <div className={styles.claimAllRow}>
                    <Button variant="outline" size="sm" disabled={claimingId !== null} onClick={() => void claim()}>
                      {claimingId === CLAIM_ALL ? t('claimPending') : t('claimAll')}
                    </Button>
                  </div>
                )}
              </div>
              {concurrencyError !== null && <p className={styles.error}>{concurrencyError}</p>}
            </TabPanel>

            <TabPanel id={panelId('models')} labelledBy={tabId('models')} active={activeTab === 'models'}>
              {selection !== null ? (
                <div className={styles.section}>
                  <div className={styles.listHead}>
                    <span className={styles.listTitle}>
                      {t('modelsTitle')} · {t('selectedCount', { n: draft.length, total: all })}
                    </span>
                    <span className={styles.listOps}>
                      <Button variant="outline" size="sm" disabled={refreshing || auditingModels} onClick={() => void refreshCatalog()}>
                        {refreshing ? t('refreshing') : t('refreshModels')}
                      </Button>
                      {selection.writable && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={auditingModels || refreshing || draft.length === 0}
                            onClick={() => void auditModels()}
                          >
                            {auditingModels ? t('oaAuditRunning') : t('oaAuditModels')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={draft.length === all || savingModels || auditingModels}
                            onClick={() => {
                              setSavedModels(false)
                              setModelError(null)
                              setDraft(selection.choices.map(c => c.id))
                            }}
                          >
                            {t('selectAll')}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={draft.length === 0 || !dirty || savingModels || auditingModels}
                            onClick={() => void saveModels()}
                          >
                            {savingModels ? t('saving') : savedModels && !dirty ? t('saved') : t('saveModels')}
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                  <p className={styles.hint}>
                    {draft.length === 0
                      ? t('oaKeepOneModel')
                      : selection.restricted
                        ? t('optionalModelsHint')
                        : t('optionalModelsAllHint')}
                  </p>
                  <p className={styles.hint}>{t('oaAuditHint')}</p>
                  {refreshMsg !== null && <p className={styles.hint}>{refreshMsg}</p>}
                  {auditMsg !== null && <p className={styles.hint}>{auditMsg}</p>}
                  <div className={styles.modelChoices}>
                    {selection.choices.map(choice => (
                      <ModelChoiceRow
                        key={choice.id}
                        choice={choice}
                        checked={draft.includes(choice.id)}
                        writable={selection.writable}
                        savingModels={savingModels}
                        windowOpen={windowOpenFor === choice.id}
                        windowText={
                          windowDrafts[choice.id] !== undefined
                            ? windowDrafts[choice.id]
                            : choice.contextWindowOverride !== undefined
                              ? String(choice.contextWindowOverride)
                              : choice.contextWindow === undefined ? '' : String(choice.contextWindow)
                        }
                        outputText={outputDisplayText(choice, outputDrafts)}
                        windowSaving={windowSaving === choice.id}
                        outputSaving={outputSaving === choice.id}
                        testingId={testingId}
                        result={testResults[choice.id]}
                        onCheck={on => setModel(choice.id, on)}
                        onWindowOpen={() => {
                          if (windowOpenFor === choice.id) {
                            closeWindow()
                            return
                          }
                          if (windowOpenFor !== null) closeWindow()
                          setWindowOpenFor(choice.id)
                        }}
                        onRequestClose={() => closeWindow()}
                        onCancel={() => cancelWindow()}
                        onWindowDraft={value => setWindowDrafts(current => ({ ...current, [choice.id]: value }))}
                        onWindowCommit={raw => void commitWindow(choice, raw)}
                        onOutputDraft={value => setOutputDrafts(current => ({ ...current, [choice.id]: value }))}
                        onOutputCommit={raw => void commitOutput(choice, raw)}
                        onTest={() => void testModel(choice.id)}
                        t={t}
                      />
                    ))}
                  </div>
                  {extraDoc !== null && extraDoc.choices.length > 0 && (
                    <>
                      <div className={styles.groupHead}>
                        <span className={styles.groupLabel}>{t('oaExtraTitle')}</span>
                        <span className={styles.hint} style={{ margin: 0 }}>
                          {t('oaExtraCount', { n: extraDraft.length, total: extraDoc.choices.length })}
                        </span>
                        <span style={{ marginLeft: 'auto' }}>
                          <Button
                            variant="outline"
                            size="sm"
                            aria-expanded={extraOpen}
                            onClick={() => setExtraOpen(v => !v)}
                          >
                            {extraOpen ? t('oaExtraCollapse') : t('oaExtraExpand')}
                          </Button>
                        </span>
                      </div>
                      {extraOpen && (
                        <div className={styles.section} style={{ marginTop: 8 }}>
                          <p className={styles.hint}>{t('oaExtraHint')}</p>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={auditingExtra || testingId !== null}
                              onClick={() => void auditExtra()}
                            >
                              {auditingExtra ? t('oaAuditRunning') : t('oaAuditModels')}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={auditingExtra || savingExtra || !selection.writable || extraAllSelected || extraSelectableIds.length === 0}
                              onClick={() => setExtraDraft(extraSelectableIds)}
                            >
                              {t('selectAll')}
                            </Button>
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={savingExtra || !selection.writable}
                              onClick={() => void saveExtra()}
                            >
                              {savingExtra ? t('saving') : t('saveModels')}
                            </Button>
                          </div>
                          <div className={styles.modelChoices}>
                            {extraDoc.choices.map((c) => {
                              const result = testResults[c.id]
                              const choiceWindowOpen = windowOpenFor === c.id
                              const imagesLabel = c.supportsImages ? t('modelImages') : undefined
                              const thinkingLevels = c.thinking?.strengths ?? []
                              const thinkingTitle = thinkingLevels.length > 0
                                ? t('oaExtraThinkingTitle', {
                                    levels: thinkingLevels.join(' / '),
                                    default: c.thinking?.default ?? '—',
                                  })
                                : undefined
                              return (
                                <div
                                  className={[styles.choiceRow, styles.extraChoiceRow, choiceWindowOpen ? styles.choiceRowOpen : ''].filter(Boolean).join(' ')}
                                  key={c.id}
                                  title={c.name}
                                >
                                  <Checkbox
                                    className={`${styles.check} ${styles.modelCheck}`}
                                    checked={extraDraft.includes(c.id)}
                                    disabled={!c.available || !selection.writable || savingExtra}
                                    onChange={(on: boolean) => setExtraEnabled(c.id, on)}
                                    label={c.name}
                                  />
                                  <ModelSpecControl
                                    label={c.name}
                                    spec={c}
                                    writable={selection.writable}
                                    windowOpen={choiceWindowOpen}
                                    windowText={windowTextOf(c, windowDrafts[c.id])}
                                    outputText={outputTextOf(c, outputDrafts)}
                                    windowSaving={windowSaving === c.id}
                                    outputSaving={outputSaving === c.id}
                                    onWindowOpen={() => {
                                      if (choiceWindowOpen) {
                                        closeWindow()
                                        return
                                      }
                                      if (windowOpenFor !== null) closeWindow()
                                      setWindowOpenFor(c.id)
                                    }}
                                    onRequestClose={() => closeWindow()}
                                    onCancel={() => cancelWindow()}
                                    onWindowDraft={value => setWindowDrafts(current => ({ ...current, [c.id]: value }))}
                                    onWindowCommit={raw => void commitWindow(c, raw)}
                                    onOutputDraft={value => setOutputDrafts(current => ({ ...current, [c.id]: value }))}
                                    onOutputCommit={raw => void commitOutput(c, raw)}
                                    t={t}
                                    compact
                                  />
                                  <span className={styles.choiceInfo}>
                                    {result !== undefined ? (
                                      <span title={result.ms === undefined ? result.message : `${result.message}（${result.ms} ms）`}>
                                        <Tag tone={result.ok ? 'success' : 'warning'}>{result.ok ? t('testOk') : t('testFailed')}</Tag>
                                      </span>
                                    ) : (!c.available && (
                                      <span title={c.unavailableReason ?? t('oaExtraStatusUnavailable')}>
                                        <Tag tone="warning">{t('oaExtraStatusUnavailable')}</Tag>
                                      </span>
                                    ))}
                                    {imagesLabel !== undefined && (
                                      <span
                                        className={`${styles.modelMeta} ${styles.metaIcon}`}
                                        title={imagesLabel}
                                        aria-label={imagesLabel}
                                        role="img"
                                      >
                                        <ImageCapabilityIcon />
                                      </span>
                                    )}
                                    {thinkingLevels.length > 0 && (
                                      <span
                                        className={`${styles.modelMeta} ${styles.metaIcon}`}
                                        title={thinkingTitle}
                                        aria-label={thinkingTitle}
                                        role="img"
                                      >
                                        <ThinkingCapabilityIcon />
                                      </span>
                                    )}
                                    {c.officialRatio && c.ratio !== undefined ? (
                                      <span
                                        className={styles.modelMeta}
                                        title={c.nightDiscount === true ? '夜间优惠（该型号有分时段折扣）' : undefined}
                                      >
                                        {c.nightDiscount === true && <NightDiscountBadge />}
                                        {c.ratio}
                                      </span>
                                    ) : (
                                      <input
                                        type="number"
                                        className={`${styles.windowInput} ${styles.extraRatioInput}`}
                                        min="0.01"
                                        max="100"
                                        step="0.01"
                                        inputMode="decimal"
                                        title={t('oaExtraCustomRatioTitle')}
                                        aria-label={`${c.name} ${t('oaExtraCustomRatioTitle')}`}
                                        placeholder={t('oaExtraCustomRatioPlaceholder')}
                                        value={extraRatioDraft[c.id.trim().toLowerCase()] ?? ''}
                                        disabled={!selection.writable || savingExtra}
                                        onChange={(e) => {
                                          const val = e.currentTarget.value
                                          const key = c.id.trim().toLowerCase()
                                          setExtraRatioDraft(cur => ({ ...cur, [key]: val }))
                                        }}
                                      />
                                    )}
                                  </span>
                                  <span className={styles.choiceActions}>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      disabled={testingId !== null || auditingExtra}
                                      onClick={() => void testExtraModel(c.id)}
                                    >
                                      {testingId === c.id ? t('testingModel') : t('testModel')}
                                    </Button>
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  {modelError !== null && <p className={styles.error}>{modelError}</p>}
                  {windowError !== null && <p className={styles.error}>{windowError}</p>}
                </div>
              ) : (
                <div className={styles.section}>
                  <p className={styles.hint}>{t('descLoading')}</p>
                  <Button variant="outline" size="sm" onClick={() => void loadSelection()}>{t('retry')}</Button>
                </div>
              )}
            </TabPanel>

            <TabPanel id={panelId('usage')} labelledBy={tabId('usage')} active={activeTab === 'usage'}>
              <UsageSection
                usage={usageOrEmpty(status?.usage)}
                accounts={accounts}
                officialUsageUrl=""
                t={t}
              />
              <div className={styles.section} style={{ marginTop: 12 }} ref={ledgerSectionRef}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{t('oaLedgerTitle')}</span>
                  {ledgerAccounts.length > 0 && (
                    <span className={styles.count}>
                      {t('oaLedgerUpdated', { time: formatClock(ledgerAccounts[0].ledger.fetchedAt) })}
                    </span>
                  )}
                </div>
                <p className={styles.hint}>{t('oaLedgerHint')}</p>
                {ledgerAccounts.length === 0 ? (
                  <p className={styles.hint}>{t('oaLedgerEmpty')}</p>
                ) : (
                  ledgerAccounts.map(({ account, ledger }) => (
                    <div key={account.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
                      {accounts.length > 1 && <span className={styles.name}>{account.name || account.id}</span>}
                      <span className={styles.statLine}>
                        <span className={styles.statItem}>
                          <span className={styles.statLabel}>{t('oaLedgerTodayLabel')}</span>
                          <span className={styles.statValue}>{formatConsumedCredits(ledger.todayCredits)}</span>
                          <span className={styles.statSub}>{t('oaLedgerTokens', { n: formatCompactTokens(ledger.todayTokens) })}</span>
                        </span>
                      </span>
                      {ledger.days.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          {ledger.days.map(day => (
                            <div
                              key={day.date}
                              style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, lineHeight: '18px' }}
                            >
                              <span>{day.date}</span>
                              <span>{t('oaLedgerDayRow', { credits: formatConsumedCredits(day.credits), tokens: formatCompactTokens(day.tokens) })}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
                <p className={styles.hint}>{t('oaLedgerSourceHint')}</p>
              </div>
            </TabPanel>

            <TabPanel id={panelId('display')} labelledBy={tabId('display')} active={activeTab === 'display'}>
              <div className={`${styles.groupHead} ${styles.groupHeadFirst}`}>
                <span className={styles.groupLabel}>{t('displayGroupUi')}</span>
              </div>
                <div className={styles.section}>
                  <div className={styles.sectionHead}>
                    <span className={styles.sectionLabel}>{t('displayTitle')}</span>
                  </div>
                  <p className={styles.hint}>{t('oaDisplayHint')}</p>
                  <div className={styles.choices}>
                    <div className={styles.choiceRow}>
                      <Checkbox
                        className={styles.check}
                        checked={dockState.credits}
                        disabled={!dockState.writable || dockSavingKeys.has('credits')}
                        onChange={on => void toggleDock('credits', on)}
                        label={t('displayCreditsToggle')}
                      />
                    </div>
                    <div className={styles.choiceRow}>
                      <Checkbox
                        className={styles.check}
                        checked={dockState.modelDetail}
                        disabled={!dockState.writable || dockSavingKeys.has('modelDetail')}
                        onChange={on => void toggleDock('modelDetail', on)}
                        label={t('oaModelDetailToggle')}
                      />
                    </div>
                  </div>
                </div>

              <div className={styles.groupHead}>
                <span className={styles.groupLabel}>{t('oaAutoClaimTitle')}</span>
              </div>
                <div className={styles.section}>
                  <div className={styles.sectionHead}>
                    <span className={styles.sectionLabel}>{t('displayAutoClaimTitle')}</span>
                  </div>
                  <p className={styles.hint}>{t('oaAutoClaimHint')}</p>
                  <div className={styles.choices}>
                    <div className={styles.choiceRow}>
                      <Checkbox
                        className={styles.check}
                        checked={dockState.autoClaim}
                        disabled={!dockState.writable || dockSavingKeys.has('autoClaim')}
                        onChange={on => void toggleDock('autoClaim', on)}
                        label={t('oaAutoClaimToggle')}
                      />
                    </div>
                  </div>
                  {status?.lastAutoClaim?.at !== undefined && (
                    <p className={styles.hint}>
                      {t('oaAutoClaimLast', {
                        time: formatStored(status.lastAutoClaim.at),
                        state: status.lastAutoClaim.ok === true ? t('oaAutoClaimLastOk') : t('oaAutoClaimLastFail'),
                      })}
                    </p>
                  )}
                  {!dockState.writable && <p className={styles.hint}>{t('displayNotWritable')}</p>}
                  {dockError !== null && <p className={styles.error}>{t('displayFailed', { message: dockError })}</p>}
                </div>
            </TabPanel>
          </>
        ) : (
          <div className={styles.section}>
            {expired && <p className={styles.hint}>{t('expiredHint')}</p>}
            <div className={styles.actions}>
              <Button variant="primary" disabled={busy || loginPending} onClick={() => void startOAuthLogin()}>
                {loginPending ? t('signingIn') : t('signIn')}
              </Button>
            </div>
            {loginUrl !== null && (
              <p className={styles.hint}>
                {t('openManually')}{' '}
                <a className={styles.link} href={loginUrl} target="_blank" rel="noreferrer">{loginUrl}</a>
              </p>
            )}
          </div>
        )}
        {msg !== null && <p className={styles.error}>{msg}</p>}
      </div>
    </div>
  )
}
