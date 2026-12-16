// Unit tests for chrome.debugger.getTargets() tabId <-> CDP targetId mapping,
// cache lifecycle updates, graceful omission, and overlay conflict protocol messages.

import { describe, expect, it } from 'vitest'
import {
  TabTargetTracker,
  buildOverlayConflictMessage,
  extractPageTargetMap,
  normalizeTargetId,
  type DebuggerTargetLike,
} from './target-mapping'

describe('TabTargetTracker CDP targetId mapping', () => {
  it('maps page targets by tabId and ignores non-page, empty, or ext-prefixed IDs', async () => {
    const targets: DebuggerTargetLike[] = [
      { id: 'CDP-PAGE-1', tabId: 11, type: 'page' },
      { id: 'CDP-WORKER-1', tabId: 11, type: 'worker' },
      { id: '  CDP-PAGE-2  ', tabId: 22, type: 'page' },
      { id: '   ', tabId: 33, type: 'page' },
      { id: 'ext:spoofed:44', tabId: 44, type: 'page' },
      { id: 'CDP-BG', type: 'background_page' },
    ]
    const tracker = new TabTargetTracker(async () => targets)

    const map = await tracker.refreshAll()
    expect(map.get(11)).toBe('CDP-PAGE-1')
    expect(map.get(22)).toBe('CDP-PAGE-2')
    expect(map.has(33)).toBe(false)
    expect(map.has(44)).toBe(false)
    expect(tracker.getCached(11)).toBe('CDP-PAGE-1')
    expect(tracker.getCached(22)).toBe('CDP-PAGE-2')
  })

  it('omits targetId gracefully when getTargets() fails or tab is absent', async () => {
    const failing = new TabTargetTracker(async () => {
      throw new Error('debugger unavailable')
    })
    expect(await failing.refreshAll()).toEqual(new Map())
    expect(await failing.resolve(55)).toBeUndefined()

    const empty = new TabTargetTracker(async () => [])
    expect(await empty.resolve(55)).toBeUndefined()
  })

  it('evicts stale entries on tab removal, replacement, refresh, and disconnect clear', async () => {
    let liveTargets: DebuggerTargetLike[] = [
      { id: 'T-1', tabId: 10, type: 'page' },
      { id: 'T-2', tabId: 20, type: 'page' },
    ]
    const tracker = new TabTargetTracker(async () => liveTargets)

    await tracker.refreshAll()
    expect(tracker.getCached(10)).toBe('T-1')
    expect(tracker.getCached(20)).toBe('T-2')

    // Removing a tab drops its cached mapping immediately.
    tracker.remove(10)
    expect(tracker.getCached(10)).toBeUndefined()
    expect(tracker.getCached(20)).toBe('T-2')

    // Replacing a tab removes the old tabId and resolves the replacement tab's targetId.
    liveTargets = [{ id: 'T-2-REPLACED', tabId: 21, type: 'page' }]
    const replacedId = await tracker.replace(20, 21)
    expect(replacedId).toBe('T-2-REPLACED')
    expect(tracker.getCached(20)).toBeUndefined()
    expect(tracker.getCached(21)).toBe('T-2-REPLACED')

    // Clearing on disconnect wipes all cached entries until reconnect refreshes them.
    tracker.clear()
    expect(tracker.getCached(21)).toBeUndefined()
  })

  it('normalizes targetIds and builds backward-compatible overlayConflict messages', () => {
    expect(normalizeTargetId('TARGET-ABC')).toBe('TARGET-ABC')
    expect(normalizeTargetId('  ')).toBeUndefined()
    expect(normalizeTargetId('ext:inst:1')).toBeUndefined()
    expect(normalizeTargetId(null)).toBeUndefined()

    expect(extractPageTargetMap([{ id: 'T-9', tabId: 9, type: 'page' }]).get(9)).toBe('T-9')

    const withTarget = buildOverlayConflictMessage(55, '__kettu_ext_overlay_host__', 'T-55')
    expect(withTarget).toEqual({
      type: 'overlayConflict',
      tabId: 55,
      targetId: 'T-55',
      conflictingHostId: '__kettu_ext_overlay_host__',
    })

    const withoutTarget = buildOverlayConflictMessage(55, '__kettu_ext_overlay_host__', undefined)
    expect(withoutTarget).toEqual({
      type: 'overlayConflict',
      tabId: 55,
      conflictingHostId: '__kettu_ext_overlay_host__',
    })
    expect('targetId' in withoutTarget).toBe(false)
  })
})
