// Pure helpers for counting and selecting closable tabs inside the orange "Kettu" tab group.

export interface KettuGroupTabCandidate {
  tabId: number
  inKettuGroup: boolean
}

export interface KettuGroupSummary {
  /** Total open tabs currently in the orange Kettu tab group. */
  total: number
  /** Tab IDs inside the Kettu group that are safe to close (excludes user-shared tabs). */
  closableIds: number[]
  /** Number of closable tabs inside the Kettu group. */
  closableCount: number
}

/**
 * Selects tabs inside the orange `Kettu` tab group that are safe to close from the popup,
 * strictly excluding tabs listed in `sharedTabIds` (such as user-shared or user-clicked link tabs).
 */
export function selectClosableKettuGroupTabIds(
  tabs: readonly KettuGroupTabCandidate[],
  sharedTabIds: readonly number[],
): number[] {
  const shared = new Set(sharedTabIds)
  const seen = new Set<number>()
  const result: number[] = []
  for (const tab of tabs) {
    if (!tab.inKettuGroup || shared.has(tab.tabId) || seen.has(tab.tabId)) continue
    seen.add(tab.tabId)
    result.push(tab.tabId)
  }
  return result
}

/** Summarizes total and closable tabs in the orange `Kettu` tab group. */
export function summarizeKettuGroupTabs(
  tabs: readonly KettuGroupTabCandidate[],
  sharedTabIds: readonly number[],
): KettuGroupSummary {
  let total = 0
  const seenTotal = new Set<number>()
  for (const tab of tabs) {
    if (!tab.inKettuGroup || seenTotal.has(tab.tabId)) continue
    seenTotal.add(tab.tabId)
    total++
  }
  const closableIds = selectClosableKettuGroupTabIds(tabs, sharedTabIds)
  return {
    total,
    closableIds,
    closableCount: closableIds.length,
  }
}

export interface KettuTabGroupLike {
  windowId: number
  title?: string
}

/** Returns true only when a cached tab group still belongs to the window and keeps the Kettu title. */
export function isReusableKettuTabGroup(
  group: KettuTabGroupLike,
  windowId: number,
  expectedTitle = 'Kettu',
): boolean {
  return group.windowId === windowId && group.title === expectedTitle
}
