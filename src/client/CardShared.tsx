/**
 * 码道与 OfficeAce（果办）共用的卡片展示组件与纯函数（A-lite 复用层）。
 *
 * 所有 className、DOM 结构、ARIA 属性与码道卡片保持一致，样式直接复用
 * `CodeArtsPluginCard.module.css`；两张卡只各自管数据请求与动作编排。
 *
 * 注意：本文件只允许 type-only 引用后端模块，不能引入 node:fs / node:crypto 等运行时依赖。
 */

import { useState } from 'react'
import { Button, Checkbox, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CodeArtsCreditSnapshot, CodeArtsWebUsage, CodeArtsWelfareState } from '../web-status.ts'
import { stripModelSuffixes } from '../catalog.ts'
import { latencyP95Label } from './latency-label.ts'
import styles from './CodeArtsPluginCard.module.css'

export type Translate = (key: string, params?: Record<string, string | number>) => string
export type CardTab = 'accounts' | 'models' | 'usage' | 'display'

export interface ModelChoice {
  id: string
  name: string
  enabled: boolean
  benefit?: boolean
  blocked?: boolean
  ratio?: string
  nightDiscount?: boolean
  supportsImages?: boolean
  invokeCount?: number
  error?: string
  contextWindow?: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
  maxTokens?: number
  maxTokensDiscovered?: number
  maxTokensOverride?: number
}

export interface ModelSelectionDoc {
  selection: {
    choices: ModelChoice[]
    restricted: boolean
    writable: boolean
  }
}

export interface ClaimResponse {
  ok?: boolean
  claimed?: boolean
  state?: CodeArtsWelfareState
  amount?: number
  message?: string
  results?: ({ id?: string } & Omit<ClaimResponse, 'results'>)[]
}

export type ModelTestResult = { ok: boolean; message: string; ms?: number }

export const GITHUB_REPO_URL = 'https://github.com/elegant01/dsh-codearts'
export const OFFICIAL_USAGE_URL = 'https://codearts.huaweicloud.com/portal/settings/personal-usage'
export const CLAIM_ALL = '*'

export function formatStored(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

export function formatClock(ts: number | undefined): string {
  if (ts === undefined || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/** 目录里的 name 自带「 · x0.18 · 福利」尾巴，这里已经用 Tag / modelMeta 表达了就别重复。 */
export function modelName(choice: ModelChoice): string {
  return stripModelSuffixes(choice.name)
}

/** 夜间/分时折扣小标：官方绿色 rgb(92,179,0) 的折扣签造型（自绘简化 SVG，仅 nightDiscount 型号渲染）。 */
export function NightDiscountBadge(): React.ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ marginRight: 4, verticalAlign: '-2px', flexShrink: 0 }}
    >
      <path
        d="M2.2 7.1V2.8c0-.33.27-.6.6-.6h4.3c.27 0 .53.11.72.3l5.7 5.7c.33.33.33.87 0 1.2l-4.3 4.3c-.33.33-.87.33-1.2 0l-5.7-5.7c-.19-.19-.3-.45-.3-.72Z"
        stroke="#5CB300"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <circle cx="5.5" cy="5.5" r="1.2" fill="#5CB300" />
    </svg>
  )
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)) : '0'
}

export function formatCredits(value: number): string {
  return Number.isFinite(value) ? new Intl.NumberFormat().format(Math.round(value)) : '0'
}

/** 果办积分有 0.01 级小数精度；码道默认仍走上面的整数口径，果办按需传 precise。 */
export function formatPreciseCredits(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Number(value.toFixed(2))
  return new Intl.NumberFormat(undefined, Number.isInteger(rounded) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(rounded)
}

export function exactCount(value: number): string {
  return formatCredits(value)
}

export function formatWindow(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1_048_576) return `${Math.round(tokens / 1_048_576)}M`
  if (tokens >= 1_024) return `${Math.round(tokens / 1_024)}K`
  return String(tokens)
}

export const WINDOW_STOPS = [
  8_192, 16_384, 32_768, 65_536, 131_072, 196_608, 262_144, 393_216,
  491_520, 524_288, 774_000, 1_048_576, 1_572_864, 2_097_152,
] as const

export const OUTPUT_STOPS = [
  1_024, 2_048, 4_096, 8_000, 8_192, 16_000, 16_384, 32_000, 32_768,
  65_536, 98_304, 131_072, 196_608, 262_144,
] as const

export function windowStopIndex(tokens: number | undefined): number {
  const fallback = WINDOW_STOPS.indexOf(1_048_576)
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return fallback
  let best = 0
  for (let i = 1; i < WINDOW_STOPS.length; i += 1) {
    if (Math.abs(WINDOW_STOPS[i] - tokens) < Math.abs(WINDOW_STOPS[best] - tokens)) best = i
  }
  return best
}

export function outputStopIndex(tokens: number | undefined): number {
  const fallback = OUTPUT_STOPS.indexOf(65_536)
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return fallback
  let best = 0
  for (let i = 1; i < OUTPUT_STOPS.length; i += 1) {
    if (Math.abs(OUTPUT_STOPS[i] - tokens) < Math.abs(OUTPUT_STOPS[best] - tokens)) best = i
  }
  return best
}

export function windowDisplayText(choice: ModelChoice, drafts: Record<string, string>): string {
  const draft = drafts[choice.id]
  if (draft !== undefined) return draft
  const value = choice.contextWindowOverride ?? choice.contextWindow
  return value === undefined ? '' : String(value)
}

export function outputDisplayText(choice: ModelChoice, drafts: Record<string, string>): string {
  const draft = drafts[choice.id]
  if (draft !== undefined) return draft
  return String(choice.maxTokensOverride ?? choice.maxTokens ?? '')
}

export function positiveNumberOrUndefined(text: string): number | undefined {
  const parsed = Number(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export function claimText(data: ClaimResponse | null, t: Translate): string {
  if (data?.claimed === true) {
    return t('claimDone', { amount: formatCredits(data.amount ?? 0) })
  }
  if (data?.state === 'already') return t('claimAlready')
  if (data?.state === 'unavailable') return t('claimUnavailable')
  const message = typeof data?.message === 'string' && data.message !== '' ? data.message : 'request failed'
  return t('claimFailed', { message })
}

export function claimMessagesOf(
  data: ClaimResponse | null,
  accountIds: readonly string[],
  t: Translate,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (data === null) return out
  const results = data.results ?? []
  if (results.length > 0) {
    for (const result of results) {
      if (result.id !== undefined) out[result.id] = claimText(result, t)
    }
    return out
  }
  for (const id of accountIds) out[id] = claimText(data, t)
  return out
}

export function creditErrorText(message: string, t: Translate): string {
  switch (message) {
    case 'account needs sign-in':
    case 'no usable credential':
    case 'account not found':
    case 'account no longer stored':
      return t('creditsNeedSignIn')
    default:
      return message
  }
}

/** 一个 Tab 面板；未选中的用 hidden 留在 DOM 里，草稿和滚动位置都别丢。 */
export function TabPanel({
  id,
  labelledBy,
  active,
  className,
  children,
}: {
  id: string
  labelledBy: string
  active: boolean
  className?: string
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      hidden={!active}
      tabIndex={0}
      className={[styles.tabPanel, className].filter(Boolean).join(' ')}
    >
      {children}
    </div>
  )
}

function GitHubGlyph(): React.ReactElement {
  return (
    <svg className={styles.repoMark} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M9 18c-4.51 2-5-2-7-2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function StarGlyph(): React.ReactElement {
  return (
    <svg className={styles.repoStar} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M12 2.6l2.95 5.98 6.6.96-4.78 4.66 1.13 6.57L12 17.67l-5.9 3.1 1.13-6.57L2.45 9.54l6.6-.96L12 2.6z"
        fill="currentColor"
      />
    </svg>
  )
}

/** 卡片右上角 GitHub 求 Star 胶囊（与码道一致）。 */
export function RepoLink({ t }: { t: Translate }): React.ReactElement {
  return (
    <a className={styles.repoLink} href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" title={GITHUB_REPO_URL}>
      <GitHubGlyph />
      {t('repoStar')}
      <StarGlyph />
    </a>
  )
}

/** 账号卡里的积分块：大字余额 + 总额/已用 + 临期徽章 + 进度条 + 到期/更新时间。 */
export function CreditQuotaBlock({
  c,
  t,
  formatPeriod,
  extraMeta,
  precise = false,
}: {
  c?: CodeArtsCreditSnapshot['credits']
  t: Translate
  formatPeriod?: (date: string) => string
  extraMeta?: React.ReactNode
  precise?: boolean
}): React.ReactElement {
  const fmtCredits = precise ? formatPreciseCredits : formatCredits
  const usedRatio =
    c !== undefined && c.total.total > 0 ? Math.min(100, Math.max(0, (c.total.used / c.total.total) * 100)) : 0
  const expiring = c?.total.expiring ?? 0
  const updated = formatClock(c?.fetchedAt)
  return (
    <div className={styles.quotaBlock}>
      <div className={styles.quotaRow}>
        <span className={styles.quotaMain}>
          <strong className={styles.quotaValue}>{c !== undefined ? fmtCredits(c.total.remain) : '—'}</strong>
          {c !== undefined && (
            <span className={styles.quotaLabel}>
              {t('creditsTotal', { total: fmtCredits(c.total.total) })}
              {' · '}
              {t('creditsUsed', { used: fmtCredits(c.total.used) })}
            </span>
          )}
        </span>
        {expiring > 0 && (
          <span className={styles.expireBadge}>
            {t('creditsExpiringLabel')} {fmtCredits(expiring)}
          </span>
        )}
      </div>
      {c !== undefined && (
        <span className={styles.quotaProgress} aria-label={`${fmtCredits(c.total.used)} / ${fmtCredits(c.total.total)}`}>
          <span style={{ width: `${usedRatio}%` }} />
        </span>
      )}
      <div className={styles.quotaMeta}>
        {c?.periodEnd !== undefined && (
          <span>{formatPeriod !== undefined ? formatPeriod(c.periodEnd) : t('creditsReset', { date: c.periodEnd })}</span>
        )}
        {extraMeta}
        {updated !== '' && <span>{t('creditsUpdated', { time: updated })}</span>}
      </div>
    </div>
  )
}

export interface AccountCardViewProps {
  index: number
  name: string
  avatarText?: string
  titleTags?: React.ReactNode
  planName?: string
  switchChecked: boolean
  switchDisabled?: boolean
  onSwitch: (checked: boolean) => void
  credit?: { credits?: CodeArtsCreditSnapshot; creditsError?: string } | undefined
  todayRequests?: number
  todayFailures?: number
  kvExtra?: React.ReactNode
  claiming?: boolean
  claimedToday?: boolean
  onClaim: () => void
  accountLine?: string
  claimResult?: string
  actionsSlot: React.ReactNode
  formatPeriod?: (date: string) => string
  extraQuotaMeta?: React.ReactNode
  preciseCredits?: boolean
  t: Translate
}

/**
 * 码道 / 果办共用的账号卡外壳：头像+名字+标签+启用开关 / 额度块 / 今日用量 kv + 右侧扩展 /
 * 分隔线 / 今日已领大按钮 + 动作槽 / 到期元信息 / 签到结果提示。
 */
export function AccountCardView(props: AccountCardViewProps): React.ReactElement {
  const {
    index, name, avatarText, titleTags, planName, switchChecked, switchDisabled, onSwitch,
    credit, todayRequests = 0, todayFailures = 0, kvExtra, claiming = false, claimedToday = false, onClaim, accountLine = '',
    claimResult, actionsSlot, formatPeriod, extraQuotaMeta, preciseCredits = false, t,
  } = props
  const snapshot = credit?.credits
  const c = snapshot?.credits
  const claimAmount = snapshot?.welfare?.amount ?? 0
  return (
    <div className={styles.accItem}>
      <div className={styles.accLine}>
        <span className={styles.avatar} data-tone={index % 4} aria-hidden="true">
          {avatarText ?? Array.from(name)[0] ?? '*'}
        </span>
        <div className={styles.accWho}>
          <span className={styles.accountNameRow}>
            <span className={styles.accountName}>{name}</span>
            {titleTags}
          </span>
          {c !== undefined && (
            <span className={styles.accountTags}>
              {planName !== undefined && planName !== '' && <Tag tone="outline">{planName}</Tag>}
            </span>
          )}
        </div>
        <span className={styles.accountToggle} title={t('accountEnabled')}>
          <Switch
            className={styles.accountSwitch}
            checked={switchChecked}
            disabled={switchDisabled}
            label={`${name} ${t('accountEnabled')}`}
            onChange={onSwitch}
          />
        </span>
      </div>
      <div className={styles.accDetail}>
        <div className={styles.accDetailPad}>
          {credit !== undefined && <CreditQuotaBlock c={c} t={t} formatPeriod={formatPeriod} extraMeta={extraQuotaMeta} precise={preciseCredits} />}
          <div className={styles.kv}>
            <span>{t('accountToday', { n: formatCount(todayRequests), failed: formatCount(todayFailures) })}</span>
            {kvExtra}
          </div>
          <div className={styles.divider} />
          {credit !== undefined && (
            <>
              {c === undefined && (
                <p className={styles.creditHint}>
                  {t('creditsUnavailable', { message: creditErrorText(credit.creditsError ?? '', t) })}
                </p>
              )}
              <div className={styles.detailFoot}>
                <Button
                  className={styles.accountActionButton}
                  variant="primary"
                  size="sm"
                  disabled={claiming || claimedToday}
                  onClick={onClaim}
                >
                  {claiming ? t('claimPending') : claimedToday ? t('claimButtonDone') : t('claimButton')}
                </Button>
                <span className={styles.detailActions}>{actionsSlot}</span>
              </div>
              {accountLine !== '' && <span className={styles.accountLineMeta}>{accountLine}</span>}
              <p className={styles.creditHint}>
                {claimResult ?? (claimAmount > 0 ? t('claimHintAmount', { amount: formatCredits(claimAmount) }) : t('claimHint'))}
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export interface ModelChoiceRowProps {
  choice: ModelChoice
  checked: boolean
  writable: boolean
  savingModels: boolean
  windowOpen: boolean
  windowText: string
  outputText: string
  windowSaving: boolean
  outputSaving: boolean
  modelBusy?: boolean
  testingId: string | null
  result?: ModelTestResult
  onCheck: (on: boolean) => void
  onWindowOpen: () => void
  onRequestClose: () => void
  /** Esc 取消：丢弃草稿并收起弹层（不提交），不再冒泡去关掉设置弹窗。 */
  onCancel?: () => void
  onWindowDraft: (value: string) => void
  onWindowCommit: (raw: string) => void
  onOutputDraft: (value: string) => void
  onOutputCommit: (raw: string) => void
  onTest: () => void
  t: Translate
}

export interface ModelSpecFields {
  id: string
  contextWindow?: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
  maxTokens?: number
  maxTokensDiscovered?: number
  maxTokensOverride?: number
}

export interface ModelSpecControlProps {
  label: string
  spec: ModelSpecFields
  writable: boolean
  windowOpen: boolean
  windowText: string
  outputText: string
  windowSaving: boolean
  outputSaving: boolean
  onWindowOpen: () => void
  onRequestClose: () => void
  /** Esc 取消：丢弃草稿并收起弹层（不提交）。缺省时仅阻止 Esc 冒泡关窗。 */
  onCancel?: () => void
  onWindowDraft: (value: string) => void
  onWindowCommit: (raw: string) => void
  onOutputDraft: (value: string) => void
  onOutputCommit: (raw: string) => void
  t: Translate
  /** 紧凑规格文案（额外型号密集列表用）：只显示「上下文 · 输出」，弹层与 title 不变。 */
  compact?: boolean
}

/**
 * 模型规格按钮 + 上下文/输出上限弹层（码道主列表与果办额外型号行共用）。
 * 保持与旧 ModelChoiceRow 内联实现完全相同的 DOM 结构与样式类。
 */
export function ModelSpecControl(props: ModelSpecControlProps): React.ReactElement {
  const {
    label, spec, writable, windowOpen, windowText, outputText,
    windowSaving, outputSaving, onWindowOpen, onRequestClose, onCancel,
    onWindowDraft, onWindowCommit, onOutputDraft, onOutputCommit, t, compact = false,
  } = props
  const winNum = positiveNumberOrUndefined(windowText)
  const outNum = positiveNumberOrUndefined(outputText)
  return (
    <span className={styles.windowAnchor} data-window-anchor>
      <button
        type="button"
        className={[
          styles.windowButton,
          windowOpen ? styles.windowButtonOpen : '',
          spec.contextWindowOverride === undefined && spec.maxTokensOverride === undefined ? '' : styles.windowButtonSet,
        ].filter(Boolean).join(' ')}
        aria-expanded={windowOpen}
        aria-label={t('modelWindowLabel', { model: label })}
        title={t('modelWindowTitle', {
          model: label,
          value: formatWindow(spec.contextWindowDiscovered ?? spec.contextWindow),
        })}
        onClick={onWindowOpen}
      >
        {compact
          ? `${formatWindow(winNum)} · ${formatWindow(spec.maxTokens)}`
          : t('modelSpec', { context: formatWindow(winNum), output: formatWindow(spec.maxTokens) })}
        <span className={styles.windowCaret} aria-hidden="true">▾</span>
      </button>
      <div
        className={styles.windowPopover}
        role="group"
        aria-label={t('modelWindowLabel', { model: label })}
        aria-hidden={!windowOpen}
        inert={!windowOpen}
      >
        <div className={styles.windowPopoverInner}>
          <div className={styles.windowPopoverBody}>
            <div className={styles.windowPopoverHead}>
              <span>{t('modelWindowHeading')}</span>
              <span className={styles.windowPopoverValue}>{windowText || '—'}</span>
            </div>
            <input
              type="range"
              className={styles.windowRange}
              style={{ '--range-fill': `${(windowStopIndex(winNum) / (WINDOW_STOPS.length - 1)) * 100}%` } as React.CSSProperties}
              min={0}
              max={WINDOW_STOPS.length - 1}
              step={1}
              value={windowStopIndex(winNum)}
              aria-label={t('modelWindowLabel', { model: label })}
              disabled={!writable || windowSaving}
              onChange={e => onWindowDraft(String(WINDOW_STOPS[Number(e.target.value)] ?? ''))}
              onPointerUp={e => onWindowCommit(String(WINDOW_STOPS[Number(e.currentTarget.value)] ?? ''))}
              onKeyUp={e => onWindowCommit(String(WINDOW_STOPS[Number(e.currentTarget.value)] ?? ''))}
            />
            <div className={styles.windowPopoverRow}>
              <input
                type="number"
                className={spec.contextWindowOverride === undefined ? styles.windowInput : `${styles.windowInput} ${styles.windowInputSet}`}
                value={windowText}
                min={1}
                step={1024}
                inputMode="numeric"
                placeholder={t('modelWindowFollow')}
                aria-label={t('modelWindowLabel', { model: label })}
                disabled={!writable || windowSaving}
                onChange={e => onWindowDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    onRequestClose()
                  } else if (e.key === 'Escape') {
                    // Esc 只取消规格编辑：阻止冒泡，别把整个设置弹窗关掉；也不提交草稿。
                    e.preventDefault()
                    e.stopPropagation()
                    onCancel?.()
                  }
                }}
              />
              <span className={styles.windowUnit}>tokens</span>
            </div>
            <p className={styles.windowHint}>
              {t('modelWindowHint', { value: formatWindow(spec.contextWindowDiscovered ?? spec.contextWindow) })}
            </p>
            <div className={styles.windowSection}>
              <div className={styles.windowPopoverHead}>
                <span>{t('modelOutputHeading')}</span>
                <span className={styles.windowPopoverValue}>{outputText || '—'}</span>
              </div>
              <input
                type="range"
                className={styles.windowRange}
                style={{ '--range-fill': `${(outputStopIndex(outNum) / (OUTPUT_STOPS.length - 1)) * 100}%` } as React.CSSProperties}
                min={0}
                max={OUTPUT_STOPS.length - 1}
                step={1}
                value={outputStopIndex(outNum)}
                aria-label={t('modelOutputLabel', { model: label })}
                disabled={!writable || outputSaving}
                onChange={e => onOutputDraft(String(OUTPUT_STOPS[Number(e.target.value)] ?? ''))}
                onPointerUp={e => onOutputCommit(String(OUTPUT_STOPS[Number(e.currentTarget.value)] ?? ''))}
                onKeyUp={e => onOutputCommit(String(OUTPUT_STOPS[Number(e.currentTarget.value)] ?? ''))}
              />
              <div className={styles.windowPopoverRow}>
                <input
                  type="number"
                  className={spec.maxTokensOverride === undefined ? styles.windowInput : `${styles.windowInput} ${styles.windowInputSet}`}
                  value={outputText}
                  min={1}
                  step={1024}
                  inputMode="numeric"
                  placeholder={t('modelWindowFollow')}
                  aria-label={t('modelOutputLabel', { model: label })}
                  disabled={!writable || outputSaving}
                  onChange={e => onOutputDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      onRequestClose()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      onCancel?.()
                    }
                  }}
                />
                <span className={styles.windowUnit}>tokens</span>
              </div>
              <p className={styles.windowHint}>
                {t('modelOutputHint', { value: formatWindow(spec.maxTokensDiscovered ?? spec.maxTokens) })}
              </p>
            </div>
          </div>
        </div>
      </div>
    </span>
  )
}

/** 模型选择行：勾选 + 窗口/输出上限弹层 + 倍率/识图 + 实测按钮，码道与果办逐像素一致。 */
export function ModelChoiceRow(props: ModelChoiceRowProps): React.ReactElement {
  const {
    choice, checked, writable, savingModels, windowOpen, windowText, outputText,
    windowSaving, outputSaving, modelBusy, testingId, result,
    onCheck, onWindowOpen, onRequestClose, onCancel, onWindowDraft, onWindowCommit,
    onOutputDraft, onOutputCommit, onTest, t,
  } = props
  const label = modelName(choice)
  return (
    <div className={[styles.choiceRow, windowOpen ? styles.choiceRowOpen : ''].filter(Boolean).join(' ')}>
      <Checkbox
        className={`${styles.check} ${styles.modelCheck}`}
        checked={checked}
        disabled={!writable || savingModels}
        onChange={onCheck}
        label={label}
      />
      <ModelSpecControl
        label={label}
        spec={choice}
        writable={writable}
        windowOpen={windowOpen}
        windowText={windowText}
        outputText={outputText}
        windowSaving={windowSaving}
        outputSaving={outputSaving}
        onWindowOpen={onWindowOpen}
        onRequestClose={onRequestClose}
        onCancel={onCancel}
        onWindowDraft={onWindowDraft}
        onWindowCommit={onWindowCommit}
        onOutputDraft={onOutputDraft}
        onOutputCommit={onOutputCommit}
        t={t}
      />
      <span className={styles.choiceInfo}>
        {modelBusy === true && <Tag tone="warning">{t('modelBusyNow')}</Tag>}
        {choice.benefit === true && (
          <Tag tone={choice.blocked === true ? 'warning' : 'success'}>
            {choice.blocked === true ? t('benefitBlocked') : t('benefit')}
          </Tag>
        )}
        {choice.error !== undefined && (
          <span title={choice.error} style={{ cursor: 'help' }}>
            <Tag tone="warning">{t('modelError')}</Tag>
          </span>
        )}
        {result !== undefined && (
          <span title={result.ms === undefined ? result.message : `${result.message}（${result.ms} ms）`}>
            <Tag tone={result.ok ? 'success' : 'warning'}>{result.ok ? t('testOk') : t('testFailed')}</Tag>
          </span>
        )}
        {(choice.ratio !== undefined || choice.supportsImages === true || choice.invokeCount !== undefined || choice.nightDiscount === true) && (
          <span
            className={styles.modelMeta}
            title={choice.nightDiscount === true ? '夜间优惠（该型号有分时段折扣）' : undefined}
          >
            {choice.nightDiscount === true && <NightDiscountBadge />}
            {[
              choice.ratio,
              choice.supportsImages === true ? t('modelImages') : undefined,
              choice.invokeCount !== undefined ? t('modelInvoked', { n: choice.invokeCount }) : undefined,
            ].filter(Boolean).join(' · ')}
          </span>
        )}
      </span>
      <span className={styles.choiceActions}>
        {checked && (
          <Button variant="outline" size="sm" disabled={testingId !== null} onClick={onTest}>
            {testingId === choice.id ? t('testingModel') : t('testModel')}
          </Button>
        )}
      </span>
    </div>
  )
}

/** 一条用量条的数据：模型和账号共用同一套渲染。 */
interface UsageBarRow {
  id: string
  label: string
  totals: CodeArtsWebUsage['today']
}

function hitPercentOf(totals: CodeArtsWebUsage['today']): number | undefined {
  const cached = totals.cachedTokens ?? 0
  if (cached <= 0 || totals.promptTokens <= 0) return undefined
  return Math.min(100, Math.round((cached / totals.promptTokens) * 100))
}

function UsageTipBody({
  label,
  totals,
  t,
}: {
  label: string
  totals: CodeArtsWebUsage['today']
  t: Translate
}): React.ReactElement {
  const cached = totals.cachedTokens
  const pct = hitPercentOf(totals)
  return (
    <>
      <div className={styles.usageTipName}>{label}</div>
      <div className={styles.usageTipSep} />
      <div className={styles.usageTipRow}>
        <span>{t('usageTipInput')}</span><span>{exactCount(totals.promptTokens)}</span>
      </div>
      <div className={styles.usageTipRow}>
        <span>{t('usageTipOutput')}</span><span>{exactCount(totals.completionTokens)}</span>
      </div>
      {(totals.reasoningTokens ?? 0) > 0 && (
        <div className={styles.usageTipRow}>
          <span>{t('usageTipReasoning')}</span><span>{exactCount(totals.reasoningTokens ?? 0)}</span>
        </div>
      )}
      <div className={styles.usageTipRow}>
        <span>{t('usageTipCached')}</span>
        <span>{cached === undefined ? t('usageTipNoCache') : exactCount(cached)}</span>
      </div>
      <div className={styles.usageTipSep} />
      <div className={styles.usageTipRow}>
        <span>{t('usageTipRequests')}</span>
        <span>{t('usageRequestCount', { n: formatCount(totals.requests) })}</span>
      </div>
      {pct !== undefined && (
        <div className={styles.usageTipRow}>
          <span>{t('usageTipHit')}</span><span>{pct}%</span>
        </div>
      )}
    </>
  )
}

function tipPointStyle(point: { x: number; y: number }): React.CSSProperties {
  const width = 230
  const height = 190
  const viewWidth = typeof window === 'undefined' ? 0 : window.innerWidth
  const viewHeight = typeof window === 'undefined' ? 0 : window.innerHeight
  const left = viewWidth > 0 && point.x + 16 + width > viewWidth ? point.x - 16 - width : point.x + 16
  const top = viewHeight > 0 && point.y + 16 + height > viewHeight ? point.y - 16 - height : point.y + 16
  return { left: Math.max(8, left), top: Math.max(8, top) }
}

function UsageBars({ rows, t }: { rows: readonly UsageBarRow[]; t: Translate }): React.ReactElement | null {
  const [hovered, setHovered] = useState<string | null>(null)
  const tokenMode = rows.some(row => row.totals.totalTokens > 0)
  const valueOf = (row: UsageBarRow): number => (tokenMode ? row.totals.totalTokens : row.totals.requests)
  const sum = rows.reduce((total, row) => total + valueOf(row), 0)
  const top = [...rows].sort((a, b) => valueOf(b) - valueOf(a)).slice(0, 5)
  if (top.length === 0) return null
  return (
    <div className={styles.modelChart}>
      {top.map(row => {
        const value = valueOf(row)
        const share = sum > 0 ? (value / sum) * 100 : 0
        const totals = row.totals
        const detail = [
          t('usageRequests', { n: formatCount(totals.requests) }),
          t('usageTokens', { prompt: formatTokens(totals.promptTokens), completion: formatTokens(totals.completionTokens) }),
        ].join(' · ')
        return (
          <div
            key={row.id}
            className={styles.modelRow}
            title={`${row.label} · ${detail}`}
            onMouseEnter={() => setHovered(row.id)}
            onMouseLeave={() => setHovered(prev => (prev === row.id ? null : prev))}
          >
            <span className={styles.modelName}>{row.label}</span>
            <span className={styles.modelTrack}>
              <span className={styles.modelFill} style={{ width: `${value > 0 ? Math.max(share, 1.5) : 0}%` }} />
            </span>
            <span className={styles.modelTokens}>{tokenMode ? formatTokens(value) : formatCount(value)}</span>
            <span className={styles.modelShare}>{share.toFixed(1)}%</span>
            <span className={styles.modelRequests}>{t('usageRequestCount', { n: formatCount(totals.requests) })}</span>
            {hovered === row.id && (
              <div className={styles.usageTip} role="tooltip">
                <UsageTipBody label={row.label} totals={totals} t={t} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function toneOf(volume: number, max: number): string {
  if (volume <= 0 || max <= 0) return 'empty'
  const ratio = volume / max
  if (ratio < 0.15) return 'lv1'
  if (ratio < 0.35) return 'lv2'
  if (ratio < 0.6) return 'lv3'
  if (ratio < 0.85) return 'lv4'
  return 'lv5'
}

function weekdayOf(date: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return (new Date(year, month - 1, day).getDay() + 6) % 7
}

function UsageHeat({ days, t }: { days: readonly { date: string; totals: CodeArtsWebUsage['today'] }[]; t: Translate }): React.ReactElement {
  const [hovered, setHovered] = useState<string | null>(null)
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const last = days.at(-1)
  const month = last?.date.slice(0, 7) ?? ''
  const inMonth = days.filter(day => day.date.startsWith(month))
  const max = inMonth.reduce((peak, day) => Math.max(peak, day.totals.totalTokens), 0)
  const [year, monthNo] = month.split('-').map(Number) as [number, number]
  const span =
    month === ''
      ? []
      : Array.from({ length: new Date(year, monthNo, 0).getDate() }, (_, index) => {
          const day = index + 1
          const date = `${month}-${String(day).padStart(2, '0')}`
          const found = inMonth.find(entry => entry.date === date)
          return { date, day, totals: found?.totals, future: last !== undefined && date > last.date }
        })
  const offset = month === '' ? 0 : weekdayOf(`${month}-01`)
  const shown = span.find(entry => entry.date === hovered)
  return (
    <>
      <div className={styles.heatLegend}>
        <span>{t('usageHeatLess')}</span>
        {['lv1', 'lv2', 'lv3', 'lv4', 'lv5'].map(tone => (
          <span key={tone} className={styles.heatLegendChip} data-tone={tone} />
        ))}
        <span>{t('usageHeatMore')}</span>
      </div>
      <div className={styles.heatGrid}>
        {t('usageHeatWeekdays').split(' ').map(label => (
          <span key={label} className={styles.heatWeekday}>{label}</span>
        ))}
        {Array.from({ length: offset }, (_, index) => (
          <span key={`pad-${String(index)}`} className={styles.heatCell} data-tone="pad" />
        ))}
        {span.map(entry => {
          const tone = entry.future ? 'out' : entry.totals === undefined ? 'empty' : toneOf(entry.totals.totalTokens, max)
          return (
            <span
              key={entry.date}
              className={styles.heatCell}
              data-tone={tone}
              data-today={entry.date === last?.date ? 'true' : undefined}
              onMouseEnter={
                entry.totals === undefined
                  ? undefined
                  : event => {
                      setHovered(entry.date)
                      setPoint({ x: event.clientX, y: event.clientY })
                    }
              }
              onMouseLeave={entry.totals === undefined ? undefined : () => setHovered(null)}
            >
              {entry.day}
            </span>
          )
        })}
      </div>
      {shown?.totals !== undefined && point !== null && (
        <div className={styles.usageTip} data-float="true" role="tooltip" style={tipPointStyle(point)}>
          <UsageTipBody label={shown.date} totals={shown.totals} t={t} />
        </div>
      )}
      <p className={styles.trendTip}>{t('usageTrendHint')}</p>
    </>
  )
}

function UsageHours({
  hours,
  t,
}: {
  hours: readonly { hour: number; totals: CodeArtsWebUsage['today'] }[]
  t: Translate
}): React.ReactElement {
  const [hovered, setHovered] = useState<number | null>(null)
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const max = hours.reduce((peak, hour) => Math.max(peak, hour.totals.totalTokens), 0)
  const shown = hovered === null ? undefined : hours.find(entry => entry.hour === hovered)
  return (
    <>
      <div className={styles.heatHours}>
        {hours.map(entry => (
          <span
            key={entry.hour}
            className={styles.heatHourCell}
            data-tone={toneOf(entry.totals.totalTokens, max)}
            onMouseEnter={event => {
              setHovered(entry.hour)
              setPoint({ x: event.clientX, y: event.clientY })
            }}
            onMouseLeave={() => setHovered(null)}
          />
        ))}
      </div>
      <div className={styles.heatAxis}>
        {hours.map(entry => (
          <span key={entry.hour} className={styles.heatAxisSlot}>
            {entry.hour % 6 === 0 ? entry.hour : ''}
          </span>
        ))}
      </div>
      {shown !== undefined && point !== null && (
        <div className={styles.usageTip} data-float="true" role="tooltip" style={tipPointStyle(point)}>
          <UsageTipBody label={`${String(shown.hour).padStart(2, '0')}:00`} totals={shown.totals} t={t} />
        </div>
      )}
      <p className={styles.trendTip}>{t('usageTrendHint')}</p>
    </>
  )
}

/** 用量区块（码道 / 果办共用）：指标行 + 当月热力图 + 24 小时分布 + 按账号 / 按模型横条。 */
export function UsageSection({
  usage,
  accounts,
  t,
  officialUsageUrl = OFFICIAL_USAGE_URL,
}: {
  usage: CodeArtsWebUsage
  accounts: readonly { id: string; label?: string; userName?: string }[]
  t: Translate
  officialUsageUrl?: string
}): React.ReactElement {
  const stateLabel: Record<CodeArtsWebUsage['slots'][number]['state'], string> = {
    ok: t('usageStateOk'),
    capped: t('usageStateCapped'),
    cooling: t('usageStateCooling'),
    disabled: t('usageStateDisabled'),
  }
  const nameOf = new Map(accounts.map(account => [account.id, account.label?.trim() || account.userName?.trim() || account.id]))
  const accountRows: UsageBarRow[] = Object.entries(usage.byAccountToday).map(([id, totals]) => ({
    id,
    label: nameOf.get(id) ?? id,
    totals,
  }))
  const modelRows: UsageBarRow[] = usage.byModelToday.map(entry => ({
    id: entry.id,
    label: entry.id.split(' · ')[0],
    totals: entry.totals,
  }))
  const today = usage.today
  const failures = usage.failuresToday ?? { total: 0, byKind: {} }
  const hasUsage = usage.allTime.requests > 0 || today.requests > 0 || failures.total > 0
  const hit = hitPercentOf(today)
  const attempts = today.requests + failures.total
  const failRate = attempts > 0 ? Math.round((failures.total / attempts) * 100) : undefined
  const latency = usage.latencyToday ?? { samples: 0, overflow: false }
  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionLabel}>{t('usageTitle')}</span>
        <span className={styles.count}>
          {t('usageRange', { today: formatCount(today.requests), last30: formatCount(usage.last30.requests) })}
        </span>
      </div>

      {!hasUsage ? (
        <p className={styles.hint}>{t('usageEmpty')}</p>
      ) : (
        <>
          <p className={styles.statLine}>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatTokens')}</span>
              <span className={styles.statValue}>{formatTokens(today.totalTokens)}</span>
              <span className={styles.statSub}>
                {t('usageStatIn', { n: formatTokens(today.promptTokens) })}
                {(today.reasoningTokens ?? 0) > 0 ? ` · ${t('usageStatThinking', { n: formatTokens(today.reasoningTokens ?? 0) })}` : ''}
              </span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatHit')}</span>
              <span className={styles.statValue}>{hit === undefined ? '—' : `${hit}%`}</span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatRequests')}</span>
              <span className={styles.statValue}>{formatCount(today.requests)}</span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatFailures')}</span>
              <span className={styles.statValue}>{failRate === undefined ? '—' : `${failRate}%`}</span>
              <span className={styles.statSub}>{t('usageStatFailureCount', { n: formatCount(failures.total) })}</span>
            </span>
            <span className={styles.statItem}>
              <span className={styles.statLabel}>{t('usageStatLatency')}</span>
              <span className={styles.statValue}>{latencyP95Label(latency)}</span>
              <span className={styles.statSub}>
                {latency.p50 === undefined
                  ? t('usageStatLatencyEmpty')
                  : t('usageStatLatencyDetail', { p50: formatCount(latency.p50), n: formatCount(latency.samples) })}
              </span>
            </span>
          </p>

          {(usage.recentDays ?? []).length > 0 && (
            <>
              <p className={styles.hint}>{t('usageTrendWeek')}</p>
              <UsageHeat days={usage.recentDays ?? []} t={t} />
            </>
          )}
          {(usage.todayByHour ?? []).length > 0 && (
            <>
              <p className={styles.hint}>{t('usageTrendHour')}</p>
              {(usage.todayByHour ?? []).some(entry => entry.totals.requests > 0) ? (
                <UsageHours hours={usage.todayByHour ?? []} t={t} />
              ) : (
                <p className={styles.trendTip}>{t('usageTrendHourEmpty')}</p>
              )}
            </>
          )}

          {accounts.length > 1 && accountRows.length > 0 && (
            <>
              <p className={styles.hint}>{t('usageByAccount')}</p>
              <UsageBars rows={accountRows} t={t} />
            </>
          )}
          {modelRows.length > 0 && (
            <>
              <p className={styles.hint}>{t('usageByModel')}</p>
              <UsageBars rows={modelRows} t={t} />
            </>
          )}
        </>
      )}

      {(usage.slots ?? []).length > 0 && (
        <>
          <p className={styles.hint}>{t('usageSlots')}</p>
          {(usage.slots ?? []).map(slot => (
            <div key={slot.id} className={styles.choiceRow}>
              <span className={styles.name}>{`${slot.active}/${slot.max}`}</span>
              {slot.state === 'ok' ? <Tag tone="success">{stateLabel.ok}</Tag> : <Tag>{stateLabel[slot.state]}</Tag>}
            </div>
          ))}
        </>
      )}

      {officialUsageUrl !== '' && (
        <p className={styles.hint}>
          {t('usageNoQuota')}{' '}
          <a className={styles.link} href={officialUsageUrl} target="_blank" rel="noreferrer">
            {officialUsageUrl}
          </a>
        </p>
      )}
    </div>
  )
}
