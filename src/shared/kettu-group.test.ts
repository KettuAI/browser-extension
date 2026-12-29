import { describe, expect, it } from 'vitest'
import {
  isReusableKettuTabGroup,
  selectClosableKettuGroupTabIds,
  summarizeKettuGroupTabs,
} from './kettu-group'

describe('kettu-group closable tab selection', () => {
  it('selects only tabs in the Kettu tab group and excludes non-group user tabs', () => {
    const tabs = [
      { tabId: 1, inKettuGroup: false },
      { tabId: 2, inKettuGroup: true },
      { tabId: 3, inKettuGroup: true },
      { tabId: 4, inKettuGroup: false },
    ]
    expect(selectClosableKettuGroupTabIds(tabs, [])).toEqual([2, 3])
    expect(summarizeKettuGroupTabs(tabs, [])).toEqual({
      total: 2,
      closableIds: [2, 3],
      closableCount: 2,
    })
  })

  it('never closes tabs marked as user-shared even if they live in the Kettu group', () => {
    const tabs = [
      { tabId: 10, inKettuGroup: true },
      { tabId: 11, inKettuGroup: true },
      { tabId: 12, inKettuGroup: false },
    ]
    expect(summarizeKettuGroupTabs(tabs, [10, 12])).toEqual({
      total: 2,
      closableIds: [11],
      closableCount: 1,
    })
    expect(summarizeKettuGroupTabs(tabs, [10, 11])).toEqual({
      total: 2,
      closableIds: [],
      closableCount: 0,
    })
  })

  it('deduplicates repeated tab IDs cleanly', () => {
    const tabs = [
      { tabId: 5, inKettuGroup: true },
      { tabId: 5, inKettuGroup: true },
      { tabId: 6, inKettuGroup: true },
    ]
    expect(summarizeKettuGroupTabs(tabs, [])).toEqual({
      total: 2,
      closableIds: [5, 6],
      closableCount: 2,
    })
  })

  it('rejects renamed or moved cached groups so new tabs never join a non-Kettu group', () => {
    expect(isReusableKettuTabGroup({ windowId: 1, title: 'Kettu' }, 1)).toBe(true)
    expect(isReusableKettuTabGroup({ windowId: 1, title: 'Work' }, 1)).toBe(false)
    expect(isReusableKettuTabGroup({ windowId: 1, title: '' }, 1)).toBe(false)
    expect(isReusableKettuTabGroup({ windowId: 1 }, 1)).toBe(false)
    expect(isReusableKettuTabGroup({ windowId: 2, title: 'Kettu' }, 1)).toBe(false)
  })
})
