/**
 * OfficeAce 用量账本：直接复用码道的 `CodeArtsUsageTracker`（按模型 / 账号 / 小时、
 * token、失败类别、首字延迟直方图、35 天热力趋势全套口径），独立落盘文件，与码道互不混账。
 *
 * @module dsh-codearts/officeace/usage
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { CodeArtsUsageTracker, localDateKey, type UsageSnapshot } from '../usage.ts'

export { localDateKey } from '../usage.ts'

/** 本地日期 YYYY-MM-DD（兼容旧调用方）。 */
export function localDay(at?: number): string {
  return localDateKey(at)
}

export function officeAceUsagePath(home?: string): string {
  const base = home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(base, '.officeace-usage.json')
}

const instances = new Map<string, CodeArtsUsageTracker>()

export function officeAceUsageTracker(home?: string): CodeArtsUsageTracker {
  const path = officeAceUsagePath(home)
  let tracker = instances.get(path)
  if (tracker === undefined) {
    tracker = new CodeArtsUsageTracker({ path })
    instances.set(path, tracker)
  }
  return tracker
}

export async function officeAceUsageSnapshot(home?: string): Promise<UsageSnapshot> {
  // 复用宿主单例（保留本进程尚未落盘的最新增量），并每次把磁盘账本按 max 合并进来：
  // 既解决「宿主单例只 load 一次、多进程/CLI 写同一账本时读方永久停在启动快照」的
  // 长期偏差（本机实测 71 vs 167），又不会丢掉同进程写方还在落盘防抖里的增量。
  const tracker = officeAceUsageTracker(home)
  await tracker.load()
  await tracker.reloadFromDiskMerging()
  return tracker.snapshot()
}
