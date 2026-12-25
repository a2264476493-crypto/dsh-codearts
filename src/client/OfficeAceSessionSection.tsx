/**
 * 会话状态面板（「环境」弹层）里的 OfficeAce 果办分节。
 *
 * 与码道的 `CodeArtsSessionSection` 同款行布局（状态点 + 账号名 + 积分），但只在
 * 当前会话选中的 provider 是 `officeace` 时显示，避免用果办时这里只摊码道余额。
 *
 * @module dsh-codearts/client/OfficeAceSessionSection
 */

import { useEffect, useState, type ReactElement } from 'react'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { OFFICEACE_DOCK_REFRESH_EVENT } from './OfficeAceCreditDock.tsx'
import styles from './CodeArtsLive.module.css'

export interface OfficeAceSessionSectionProps {
  t: (key: string, params?: Record<string, unknown>) => string
  useProjection?: (key: string) => unknown
}

interface OaSessionRow {
  id: string
  name: string
  enabled?: boolean
  remain: number | null
}

function formatCreditNumber(value: number): string {
  const rounded = Number(value.toFixed(2))
  return new Intl.NumberFormat(undefined, Number.isInteger(rounded) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(rounded)
}

const noopProjection = (): unknown => undefined

export function OfficeAceSessionSection({ t, useProjection }: OfficeAceSessionSectionProps): ReactElement | null {
  const readProjection = useProjection ?? noopProjection
  const selection = readProjection('modelSelection') as { next?: { provider?: string }; lastUsed?: { provider?: string } } | undefined
  const active = (selection?.next ?? selection?.lastUsed)?.provider === 'officeace'
  const [accounts, setAccounts] = useState<OaSessionRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [signedIn, setSignedIn] = useState(true)

  useEffect(() => {
    if (!active) return
    let alive = true
    const pull = async (): Promise<void> => {
      try {
        const res = await fetch('/api/officeace/status', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
        if (!res.ok || !alive) return
        const data = (await res.json()) as {
          signedIn?: boolean
          accounts?: Array<{ id: string; name?: string; enabled?: boolean }>
          creditsByAccount?: Array<{ id: string; credits?: { credits?: { total?: { remain?: number } } } | null }>
        }
        if (!alive) return
        setSignedIn(data.signedIn === true)
        const byId = new Map<string, number | null>()
        for (const entry of data.creditsByAccount ?? []) {
          const r = entry.credits?.credits?.total?.remain
          byId.set(entry.id, typeof r === 'number' && Number.isFinite(r) ? r : null)
        }
        const list: OaSessionRow[] = []
        for (const a of data.accounts ?? []) {
          if (a.enabled === false) continue
          list.push({ id: a.id, name: a.name || a.id.slice(0, 10), enabled: true, remain: byId.get(a.id) ?? null })
        }
        setAccounts(list)
        setLoaded(true)
      } catch {
        // 状态拉不到时保持上次展示，不打扰用户
      }
    }
    void pull()
    const timer = window.setInterval(() => void pull(), 30_000)
    const onRefresh = (): void => { void pull() }
    window.addEventListener(OFFICEACE_DOCK_REFRESH_EVENT, onRefresh)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener(OFFICEACE_DOCK_REFRESH_EVENT, onRefresh)
    }
  }, [active])

  if (!active) return null
  const rows: ReactElement[] = []
  for (const account of accounts) {
    rows.push(
      <div className={styles.row} key={account.id}>
        <StateDot state={account.remain === null || account.remain < 1 ? 'warning' : 'done'} />
        <span className={styles.name}>{account.name}</span>
        <span className={styles.meta}>
          {account.remain === null ? t('panelCreditsUnknown') : t('panelCredits', { n: formatCreditNumber(account.remain) })}
        </span>
      </div>,
    )
  }
  if (rows.length === 0) {
    rows.push(
      <div className={styles.row} key="status">
        <StateDot state={loaded && !signedIn ? 'warning' : 'ongoing'} />
        <span className={styles.name}>{loaded && !signedIn ? t('panelSignedOut') : t('panelCreditsUnknown')}</span>
      </div>,
    )
  }
  return <div className={styles.rows}>{rows}</div>
}
