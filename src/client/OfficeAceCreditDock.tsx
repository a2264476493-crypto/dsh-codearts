/**
 * OfficeAce（果办）积分条：直接复用码道 `CodeArtsCreditDock` 的「工具行积分 + 逐号弹层」
 * 与「底部 Provider / Model / 倍率」两套渲染，但传 OfficeAce 自己的接口与隔离参数：
 *  - 只在当前会话 provider === 'officeace' 时出现；
 *  - flags 独立管理（`isolatedDock`），不写码道全局 dock-store、不抑制其他插件条目；
 *  - 不支持上游排队，因此不轮询 queue。
 *
 * @module dsh-codearts/client/OfficeAceCreditDock
 */

import { CodeArtsCreditDock } from './CodeArtsCreditDock.tsx'
import type { CodeArtsCreditDockProps } from './CodeArtsCreditDock.tsx'
import { setOfficeAceLiveActive } from './live-store.ts'

export const OFFICEACE_DOCK_REFRESH_EVENT = 'dsh-codearts:officeace-dock-refresh'

export type OfficeAceCreditDockProps = Omit<CodeArtsCreditDockProps, 'useProjection' | 't'> & {
  useProjection?: (key: string) => unknown
  t?: (key: string, params?: Record<string, unknown>) => string
}

export function OfficeAceCreditDock(props: OfficeAceCreditDockProps) {
  const { t, ...rest } = props
  return (
    <CodeArtsCreditDock
      useProjection={props.useProjection}
      t={t ?? ((key: string, params?: Record<string, unknown>) => params ? `${key} ${JSON.stringify(params)}` : key)}
      providerId="officeace"
      providerLabel="OfficeAce"
      statusPath="/api/officeace/status"
      queuePath={null}
      concurrencyPath="/api/officeace/concurrency"
      onProviderActiveChange={setOfficeAceLiveActive}
      isolatedDock
      dockRefreshEvent={OFFICEACE_DOCK_REFRESH_EVENT}
      panelTitleKey="oaCreditsDockPanelTitle"
      expiringKey="oaCreditsDockExpiring"
      preciseCredits
      {...rest}
    />
  )
}
