/**
 * 设置页外壳：用 SegmentedTabs 把「码道 / 果办」两套卡片分开切换。
 *
 * 两张卡各自管理自己的数据与接口（果办卡片复用码道的展示组件与样式），互不覆盖状态。
 * 支持外部（如果办对话积分弹层的「设置」按钮）请求切到指定渠道 tab。
 *
 * @module dsh-codearts/client/CodeArtsSettingsShell
 */

import { useEffect, useState } from 'react'
import { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives'
import { CodeArtsPluginCard } from './CodeArtsPluginCard.tsx'
import type { CodeArtsPluginCardInjected } from './CodeArtsPluginCard.tsx'
import { OfficeAceCard } from './OfficeAceCard.tsx'

type Tab = 'codearts' | 'officeace'

const SHELL_TAB_EVENT = 'dsh-codearts:settings-shell-tab'
let pendingInitialTab: Tab | null = null

/** 请求设置外壳切到指定渠道 tab（壳已挂载时立即切换，未挂载时下次挂载生效）。 */
export function requestSettingsShellTab(target: Tab): void {
  pendingInitialTab = target
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<Tab>(SHELL_TAB_EVENT, { detail: target }))
  }
}

const ITEMS: readonly [SegmentedTab<Tab>, SegmentedTab<Tab>] = [
  { value: 'codearts', label: '码道', id: 'dsh-codearts-tab-codearts', panelId: 'dsh-codearts-panel-codearts' },
  { value: 'officeace', label: '果办', id: 'dsh-codearts-tab-officeace', panelId: 'dsh-codearts-panel-officeace' },
]

export function CodeArtsSettingsShell({ t }: { t: CodeArtsPluginCardInjected['t'] }) {
  const [tab, setTab] = useState<Tab>(() => {
    const initial = pendingInitialTab ?? 'codearts'
    pendingInitialTab = null
    return initial
  })

  useEffect(() => {
    const onSwitch = (event: Event): void => {
      const detail = (event as CustomEvent<Tab>).detail
      if (detail === 'codearts' || detail === 'officeace') {
        pendingInitialTab = null
        setTab(detail)
      }
    }
    window.addEventListener(SHELL_TAB_EVENT, onSwitch)
    return () => window.removeEventListener(SHELL_TAB_EVENT, onSwitch)
  }, [])

  return (
    <div>
      <SegmentedTabs size="sm" items={ITEMS} value={tab} onChange={(value) => setTab(value as Tab)} label="渠道" />
      <div style={{ marginTop: 12 }}>
        {tab === 'codearts' ? <CodeArtsPluginCard t={t} /> : <OfficeAceCard t={t} />}
      </div>
    </div>
  )
}
