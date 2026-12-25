/**
 * 输入框模型菜单里的「上下文」入口（与「推理等级」同级的子菜单）。
 *
 * 使用宿主官方插槽 `conversation.input.model.options` + `conversation.input.model.pane`：
 * 仅在当前会话模型属于 `officeace` 渠道时渲染；选中档位后写回插件已有的
 * `contextWindowOverrides`（`/api/officeace/context-window`），后端发 `llm/models-updated`
 * 让宿主目录与 pi-ai `contextWindow` 立即生效，同时作为上下文预算/历史压缩上限（与官方滑块一致）。
 *
 * @module dsh-codearts/client/OfficeAceContextMenu
 */

import { useEffect, useId, useState, type CSSProperties, type ReactElement } from 'react'
import {
  OFFICEACE_CONTEXT_PANE_KEY,
  buildOfficeAceContextOptions,
  formatOfficeAceContextLabel,
  type OfficeAceContextOption,
} from '../officeace/context-options.ts'
import { OFFICEACE_PROVIDER } from '../officeace/protocol.ts'

const CONTEXT_SELECTION_EVENT = 'dsh-codearts:officeace-context-changed'
const STYLE_ID = 'dsh-codearts-officeace-context-style'

const MENU_CSS = `
.dsh-oa-ctx-cell{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;font-weight:400;line-height:20px;text-align:start;cursor:pointer}
.dsh-oa-ctx-cell:disabled{opacity:.5;cursor:default}
.dsh-oa-ctx-cell:focus-visible,.dsh-oa-ctx-option:focus-visible{outline:none;background:var(--dsw-alias-interactive-bg-hover)}
@media (hover:hover){.dsh-oa-ctx-cell:not(:disabled):hover,.dsh-oa-ctx-option:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-oa-ctx-label{flex:0 0 auto;white-space:nowrap}
.dsh-oa-ctx-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;color:var(--dsw-alias-label-tertiary)}
.dsh-oa-ctx-option{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:auto;min-width:100%;min-height:34px;padding:5px 7px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:inherit;font-family:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer}
.dsh-oa-ctx-option:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}
.dsh-oa-ctx-copy{display:flex;flex:1;flex-direction:column;min-width:0;overflow:hidden;color:inherit;font-size:13px;line-height:18px;white-space:nowrap;text-overflow:ellipsis}
.dsh-oa-ctx-check{display:grid;place-items:center;flex:0 0 14px;color:var(--dsw-alias-label-primary)}
.dsh-oa-ctx-form{display:flex;align-items:center;gap:6px;padding:6px 8px}
.dsh-oa-ctx-input{flex:1;min-width:0;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.3));border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-elevated, transparent);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px}
.dsh-oa-ctx-apply{height:28px;padding:0 10px;border:0;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}
.dsh-oa-ctx-hint{margin:0;padding:2px 8px 6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
`

function ensureMenuStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
  const el = document.createElement('style')
  el.id = STYLE_ID
  el.textContent = MENU_CSS
  document.head.appendChild(el)
}

function ChevronIcon(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flex: 'none', color: 'var(--dsw-alias-label-tertiary)' }}>
      <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CheckIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 8.5L6.2 11.7L13 4.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

interface ChoiceWindow {
  id: string
  contextWindow?: number
  contextWindowDiscovered?: number
  contextWindowOverride?: number
}

export interface OfficeAceContextMenuProps {
  locked?: boolean
  openPane?: (pane: { key: string; title?: string }) => void
  dismiss?: () => void
  useProjection?: (key: string) => unknown
}

function readModelSelection(props: OfficeAceContextMenuProps): { provider?: string; model?: string } | undefined {
  if (typeof props.useProjection !== 'function') return undefined
  const sel = props.useProjection('modelSelection') as
    | { next?: { provider?: string; model?: string }; lastUsed?: { provider?: string; model?: string } }
    | undefined
  return sel?.next ?? sel?.lastUsed
}

function useChoiceWindow(modelId: string | undefined, active: boolean): ChoiceWindow | undefined {
  const [choice, setChoice] = useState<ChoiceWindow | undefined>(undefined)

  useEffect(() => {
    if (!active || modelId === undefined || modelId === '') {
      setChoice(undefined)
      return
    }
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const res = await fetch('/api/officeace/models-selection', {
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        })
        if (!res.ok) return
        const data = (await res.json()) as {
          selection?: { choices?: ChoiceWindow[] }
          choices?: ChoiceWindow[]
          extra?: { choices?: ChoiceWindow[] }
        }
        const mainList = data.selection?.choices ?? data.choices ?? []
        const list = [...mainList, ...(data.extra?.choices ?? [])]
        const lower = modelId.toLowerCase()
        const found = list.find((c) => c.id === modelId) ?? list.find((c) => c.id.toLowerCase() === lower)
        if (alive) setChoice(found)
      } catch {
        /* 拉不到就不显示入口 */
      }
    }
    void load()
    const onChanged = (): void => void load()
    window.addEventListener(CONTEXT_SELECTION_EVENT, onChanged)
    return () => {
      alive = false
      window.removeEventListener(CONTEXT_SELECTION_EVENT, onChanged)
    }
  }, [modelId, active])

  return choice
}

/** 根菜单行：「上下文  [当前值]  ›」，点击进入 `officeace-context` 子页。 */
export function OfficeAceContextToggle(props: OfficeAceContextMenuProps): ReactElement | null {
  ensureMenuStyle()
  const cur = readModelSelection(props)
  const active = cur?.provider === OFFICEACE_PROVIDER && typeof cur.model === 'string' && cur.model !== ''
  const choice = useChoiceWindow(active ? cur?.model : undefined, active)
  if (!active) return null

  const labelValue = choice?.contextWindow !== undefined ? formatOfficeAceContextLabel(choice.contextWindow) : ''
  return (
    <button
      type="button"
      role="menuitem"
      className="dsh-oa-ctx-cell"
      data-model-menu-pane={OFFICEACE_CONTEXT_PANE_KEY}
      disabled={props.locked === true}
      onClick={() => props.openPane?.({ key: OFFICEACE_CONTEXT_PANE_KEY, title: '上下文' })}
    >
      <span className="dsh-oa-ctx-label">上下文</span>
      <span className="dsh-oa-ctx-value">{labelValue}</span>
      <ChevronIcon />
    </button>
  )
}

/** 子页：单选档位列表 + 自定义 K tokens 输入（与推理等级同款勾选样式）。 */
export function OfficeAceContextPane(props: OfficeAceContextMenuProps): ReactElement | null {
  ensureMenuStyle()
  const cur = readModelSelection(props)
  const active = cur?.provider === OFFICEACE_PROVIDER && typeof cur.model === 'string' && cur.model !== ''
  const modelId = active ? (cur?.model as string) : undefined
  const choice = useChoiceWindow(modelId, active)
  const [pending, setPending] = useState(false)
  const [customK, setCustomK] = useState('')
  const [error, setError] = useState<string | null>(null)
  const titleId = useId()

  if (!active || modelId === undefined) return null

  const effective = choice?.contextWindow
  const discovered = choice?.contextWindowDiscovered ?? effective ?? 131_072
  const override = choice?.contextWindowOverride
  const presetOptions: OfficeAceContextOption[] = buildOfficeAceContextOptions(discovered)
  // 若用户已设了非预设的自定义值（如 256K），也在列表里显示并勾选，避免看着像没生效。
  const options: OfficeAceContextOption[] =
    override !== undefined && !presetOptions.some((o) => o.window === override)
      ? [...presetOptions, { key: `custom:${override}`, label: `${formatOfficeAceContextLabel(override)}（自定义）`, window: override }]
      : presetOptions

  const saveWindow = async (windowValue: number | null): Promise<void> => {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      const res = await fetch('/api/officeace/context-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id: modelId, window: windowValue }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      window.dispatchEvent(new Event(CONTEXT_SELECTION_EVENT))
      props.dismiss?.()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
      setPending(false)
    }
  }

  const submitCustom = (): void => {
    const k = Number(customK.trim())
    if (!Number.isFinite(k) || k <= 0) {
      setError('请输入大于 0 的数字（单位 K）')
      return
    }
    const tokens = Math.round(k * 1024)
    if (tokens > 4_194_304) {
      setError('单次预算请不要超过 4096K（防手滑多打零）')
      return
    }
    void saveWindow(tokens)
  }

  const rootStyle: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0 }

  return (
    <div className="dsh-oa-ctx-pane" role="menu" aria-labelledby={titleId} style={rootStyle}>
      {options.map((opt) => {
        const checked = opt.window === null ? override === undefined : override === opt.window
        return (
          <button
            key={opt.key}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            className="dsh-oa-ctx-option"
            disabled={pending || props.locked === true}
            onClick={() => void saveWindow(opt.window)}
          >
            <span className="dsh-oa-ctx-copy">{opt.window === null ? `默认（${formatOfficeAceContextLabel(discovered)}）` : opt.label}</span>
            <span className="dsh-oa-ctx-check">{checked ? <CheckIcon /> : null}</span>
          </button>
        )
      })}
      <form
        className="dsh-oa-ctx-form"
        onSubmit={(e) => {
          e.preventDefault()
          submitCustom()
        }}
      >
        <input
          type="number"
          min={1}
          step={1}
          className="dsh-oa-ctx-input"
          placeholder="自定义 (K)"
          aria-label="自定义上下文窗口（K tokens）"
          value={customK}
          onChange={(e) => setCustomK(e.target.value)}
          disabled={pending}
        />
        <button type="submit" className="dsh-oa-ctx-apply" disabled={pending || customK.trim() === ''}>
          应用
        </button>
      </form>
      {error !== null ? <p className="dsh-oa-ctx-hint" role="status">{error}</p> : (
        <p className="dsh-oa-ctx-hint">当前识别上限 {formatOfficeAceContextLabel(discovered)}；改大只是放宽压缩预算，超出模型真实窗口后上游会报错。</p>
      )}
    </div>
  )
}
