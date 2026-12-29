import { describe, expect, it, vi } from 'vitest'
import { EMPTY_DESKTOP_STATE, type ExtDesktopState } from './protocol'
import {
  TabOperationQueue,
  clearTabBadgeOverride,
  computeExtensionBadges,
  createSerialQueue,
  inspectDebuggerDetachMessage,
  resolveTabControlState,
  type DetachInspectProbes,
} from './tab-control'

function makeState(overrides: Partial<ExtDesktopState> = {}): ExtDesktopState {
  return {
    ...EMPTY_DESKTOP_STATE,
    connected: true,
    sessionId: 's1',
    sessionTitle: 'Main Chat',
    agentName: 'Claude',
    ...overrides,
  }
}

describe('resolveTabControlState', () => {
  it('isolates control state per controlled tab across multiple sessions and unrelated tabs', () => {
    const state = makeState({
      controlKind: 'agent',
      activeTabId: 10,
      ownedTabIds: [10, 11],
      sharedTabIds: [12],
      tabControls: [
        {
          tabId: 10,
          sessionId: 's1',
          sessionTitle: 'Main Chat',
          agentName: 'Claude',
          controlKind: 'agent',
          controlReason: null,
        },
        {
          tabId: 20,
          sessionId: 's2',
          sessionTitle: 'Review Chat',
          agentName: 'Codex',
          controlKind: 'you',
          controlReason: null,
        },
        {
          tabId: 30,
          sessionId: 's3',
          sessionTitle: 'Login Chat',
          agentName: 'Gemini',
          controlKind: 'asks',
          controlReason: 'Complete 2FA login',
        },
      ],
    })

    expect(resolveTabControlState(state, 10)).toEqual({
      kind: 'agent',
      sessionId: 's1',
      sessionTitle: 'Main Chat',
      agentName: 'Claude',
      reason: null,
    })
    expect(resolveTabControlState(state, 20)).toEqual({
      kind: 'you',
      sessionId: 's2',
      sessionTitle: 'Review Chat',
      agentName: 'Codex',
      reason: null,
    })
    expect(resolveTabControlState(state, 30)).toEqual({
      kind: 'asks',
      sessionId: 's3',
      sessionTitle: 'Login Chat',
      agentName: 'Gemini',
      reason: 'Complete 2FA login',
    })

    // Other owned, shared, or completely unrelated user tabs stay idle.
    expect(resolveTabControlState(state, 11).kind).toBe('idle')
    expect(resolveTabControlState(state, 12).kind).toBe('idle')
    expect(resolveTabControlState(state, 99).kind).toBe('idle')
    expect(resolveTabControlState(state, null).kind).toBe('idle')
  })

  it('keeps backward compatibility with older desktops lacking tabControls without leaking to other tabs', () => {
    const legacyState = makeState({
      controlKind: 'you',
      activeTabId: 55,
      ownedTabIds: [55, 56],
      sharedTabIds: [57],
      tabControls: undefined,
    })

    expect(resolveTabControlState(legacyState, 55)).toEqual({
      kind: 'you',
      sessionId: 's1',
      sessionTitle: 'Main Chat',
      agentName: 'Claude',
      reason: null,
    })
    // Non-active tabs in ownedTabIds / sharedTabIds must NOT inherit takeover state.
    expect(resolveTabControlState(legacyState, 56).kind).toBe('idle')
    expect(resolveTabControlState(legacyState, 57).kind).toBe('idle')
    expect(resolveTabControlState(legacyState, 88).kind).toBe('idle')
  })
})

describe('computeExtensionBadges', () => {
  it('assigns per-tab badges strictly to controlled tabs and clears stale overrides', () => {
    const state = makeState({
      controlKind: 'agent',
      activeTabId: 10,
      tabControls: [
        {
          tabId: 10,
          sessionId: 's1',
          sessionTitle: 'Main',
          agentName: 'Claude',
          controlKind: 'agent',
        },
        {
          tabId: 20,
          sessionId: 's2',
          sessionTitle: 'Other',
          agentName: 'Codex',
          controlKind: 'you',
        },
        {
          tabId: 30,
          sessionId: 's3',
          sessionTitle: 'Auth',
          agentName: 'Gemini',
          controlKind: 'asks',
          controlReason: 'Sign in',
        },
      ],
    })

    const plan = computeExtensionBadges(true, state, new Set([10, 40]))
    expect(plan.defaultBadge).toEqual({ color: '#16a34a', text: '' })
    expect(plan.tabBadges).toEqual([
      { tabId: 10, color: '#f2581b', text: '●' },
      { tabId: 20, color: '#0284c7', text: '●' },
      { tabId: 30, color: '#d97706', text: '!' },
    ])
    expect(plan.clearTabIds).toEqual([40])
    expect([...plan.nextBadgedTabIds]).toEqual([10, 20, 30])

    // Disconnecting clears every previously badged tab to offline gray.
    const offlinePlan = computeExtensionBadges(false, state, plan.nextBadgedTabIds)
    expect(offlinePlan.defaultBadge).toEqual({ color: '#94a3b8', text: '' })
    expect(offlinePlan.tabBadges).toEqual([])
    expect(offlinePlan.clearTabIds).toEqual([10, 20, 30])
    expect(offlinePlan.nextBadgedTabIds.size).toBe(0)
  })

  it('scopes badge to activeTabId only when talking to legacy desktop state', () => {
    const legacyState = makeState({
      controlKind: 'agent',
      activeTabId: 55,
      tabControls: undefined,
    })
    const plan = computeExtensionBadges(true, legacyState, new Set())
    expect(plan.defaultBadge).toEqual({ color: '#16a34a', text: '' })
    expect(plan.tabBadges).toEqual([{ tabId: 55, color: '#f2581b', text: '●' }])
  })

  it('clears per-tab text with null so tabs inherit global badges and serializes updates', async () => {
    const calls: Array<{ tabId?: number; text: string | null }> = []
    await clearTabBadgeOverride({ setBadgeText: async (d) => { calls.push(d) } }, 40)
    expect(calls).toEqual([{ tabId: 40, text: null }])
    await expect(clearTabBadgeOverride({ setBadgeText: async () => { throw new Error('gone') } }, 41)).resolves.toBeUndefined()
    const enqueue = createSerialQueue()
    const order: string[] = []
    let release!: () => void; const gate = new Promise<void>((r) => { release = r })
    const first = enqueue(async () => { order.push('1:start'); await gate; order.push('1:end') })
    const second = enqueue(async () => { order.push('2:run') })
    await Promise.resolve(); expect(order).toEqual(['1:start'])
    release(); await Promise.all([first, second])
    expect(order).toEqual(['1:start', '1:end', '2:run'])
    await expect(enqueue(async () => { throw new Error('fail') })).rejects.toThrow('fail')
    await enqueue(async () => { order.push('3:after') })
    expect(order.at(-1)).toBe('3:after')
  })
})

describe('inspectDebuggerDetachMessage', () => {
  function makeProbes(overrides: Partial<DetachInspectProbes> = {}): DetachInspectProbes {
    return {
      getTab: vi.fn(async () => ({ id: 10, active: true, windowId: 1 })),
      getWindow: vi.fn(async () => ({ focused: true })),
      getFocusedActiveTab: vi.fn(async () => ({ id: 10, windowId: 1 })),
      getDebuggerTargets: vi.fn(async () => [
        { id: 'CDP-TARGET-10', tabId: 10, type: 'page', attached: false },
      ]),
      ...overrides,
    }
  }

  it('normalizes canceled_by_user to background_detach when user switched to another tab (Dia/Chrome)', async () => {
    const probes = makeProbes({
      getTab: vi.fn(async () => ({ id: 10, active: false, windowId: 1 })),
      getWindow: vi.fn(async () => ({ focused: true })),
      getFocusedActiveTab: vi.fn(async () => ({ id: 20, windowId: 1 })),
    })

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map([[1, 20]]),
      trackedFocusedWindowId: 1,
      probes,
    })

    expect(msg).toEqual({
      type: 'debuggerDetached',
      tabId: 10,
      reason: 'background_detach',
      rawReason: 'canceled_by_user',
      targetId: 'CDP-TARGET-10',
      tabActive: false,
      windowFocused: false,
      activeTabId: 20,
      devtoolsAttached: false,
      selfInitiated: false,
    })
  })

  it('normalizes canceled_by_user to background_detach when another window or app has focus', async () => {
    const probes = makeProbes({
      getTab: vi.fn(async () => ({ id: 10, active: true, windowId: 1 })),
      getWindow: vi.fn(async () => ({ focused: false })),
      getFocusedActiveTab: vi.fn(async () => ({ id: 30, windowId: 2 })),
    })

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map([[1, 10]]),
      trackedFocusedWindowId: 2,
      probes,
    })

    expect(msg.reason).toBe('background_detach')
    expect(msg.rawReason).toBe('canceled_by_user')
    expect(msg.tabActive).toBe(true)
    expect(msg.windowFocused).toBe(false)
    expect(msg.activeTabId).toBe(30)
  })

  it('normalizes canceled_by_user to background_detach when tracked activeTabByWindow already moved away', async () => {
    const probes = makeProbes({
      // Simulate tabs.get momentarily lagging behind tabs.onActivated.
      getTab: vi.fn(async () => ({ id: 10, active: true, windowId: 1 })),
      getWindow: vi.fn(async () => ({ focused: true })),
      getFocusedActiveTab: vi.fn(async () => null),
    })

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map([[1, 22]]),
      trackedFocusedWindowId: 1,
      probes,
    })

    expect(msg.reason).toBe('background_detach')
    expect(msg.tabActive).toBe(false)
    expect(msg.windowFocused).toBe(false)
    expect(msg.activeTabId).toBe(22)
  })

  it('normalizes canceled_by_user to replaced_with_devtools when another debugger remains attached (Chrome 130+)', async () => {
    const probes = makeProbes({
      // Undocked DevTools may immediately steal window focus from the tab window.
      getTab: vi.fn(async () => ({ id: 10, active: true, windowId: 1 })),
      getWindow: vi.fn(async () => ({ focused: false })),
      getFocusedActiveTab: vi.fn(async () => ({ id: 10, windowId: 1 })),
      getDebuggerTargets: vi.fn(async () => [
        { id: 'CDP-TARGET-10', tabId: 10, type: 'page', attached: true },
      ]),
    })

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map([[1, 10]]),
      trackedFocusedWindowId: null,
      probes,
    })

    expect(msg).toEqual({
      type: 'debuggerDetached',
      tabId: 10,
      reason: 'replaced_with_devtools',
      rawReason: 'canceled_by_user',
      targetId: 'CDP-TARGET-10',
      tabActive: true,
      windowFocused: false,
      activeTabId: 10,
      devtoolsAttached: true,
      selfInitiated: false,
    })
  })

  it('preserves foreground canceled_by_user when user cancels on the focused controlled tab', async () => {
    const probes = makeProbes()

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map([[1, 10]]),
      trackedFocusedWindowId: 1,
      probes,
    })

    expect(msg).toEqual({
      type: 'debuggerDetached',
      tabId: 10,
      reason: 'canceled_by_user',
      targetId: 'CDP-TARGET-10',
      tabActive: true,
      windowFocused: true,
      activeTabId: 10,
      devtoolsAttached: false,
      selfInitiated: false,
    })
  })

  it('marks self-initiated detaches as self_detached without running browser probes', async () => {
    const probes = makeProbes()

    const msg = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: true,
      targetId: 'CDP-TARGET-10',
      trackedActiveByWindow: new Map([[1, 10]]),
      trackedFocusedWindowId: 1,
      probes,
    })

    expect(msg).toEqual({
      type: 'debuggerDetached',
      tabId: 10,
      reason: 'self_detached',
      rawReason: 'canceled_by_user',
      targetId: 'CDP-TARGET-10',
      tabActive: false,
      windowFocused: false,
      activeTabId: null,
      devtoolsAttached: false,
      selfInitiated: true,
    })
    expect(probes.getTab).not.toHaveBeenCalled()
    expect(probes.getDebuggerTargets).not.toHaveBeenCalled()
  })

  it('keeps target_closed without probing and handles missing/closed tab gracefully on canceled_by_user', async () => {
    const probes = makeProbes({
      getTab: vi.fn(async () => {
        throw new Error('No tab with id: 10')
      }),
      getFocusedActiveTab: vi.fn(async () => ({ id: 25, windowId: 1 })),
    })

    const closed = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'target_closed',
      selfInitiated: false,
      trackedActiveByWindow: new Map(),
      trackedFocusedWindowId: 1,
      probes,
    })
    expect(closed.reason).toBe('target_closed')
    expect(probes.getTab).not.toHaveBeenCalled()

    const goneOnCancel = await inspectDebuggerDetachMessage({
      tabId: 10,
      rawReason: 'canceled_by_user',
      selfInitiated: false,
      trackedActiveByWindow: new Map(),
      trackedFocusedWindowId: 1,
      probes,
    })
    expect(goneOnCancel.reason).toBe('background_detach')
    expect(goneOnCancel.tabActive).toBe(false)
    expect(goneOnCancel.windowFocused).toBe(false)
    expect(goneOnCancel.activeTabId).toBe(25)
  })
})

describe('TabOperationQueue', () => {
  it('serializes per-tab attach/detach without blocking other tabs or wedging on error', async () => {
    const q = new TabOperationQueue()
    const attached = new Set<number>()
    const log: string[] = []
    let release!: () => void
    const a1 = q.run(10, async () => { log.push('a1:start'); await new Promise<void>((r) => { release = r }); attached.add(10); log.push('a1:done') })
    const a2 = q.run(10, async () => { if (!attached.has(10)) log.push('a2:dup') })
    const d1 = q.run(10, async () => { if (attached.delete(10)) log.push('d1:done') })
    await q.run(20, async () => { log.push('t20:done') })
    expect(log).toEqual(['a1:start', 't20:done'])
    expect(q.activeTabIds()).toEqual([10])
    release()
    await Promise.all([a1, a2, d1])
    expect(log).toEqual(['a1:start', 't20:done', 'a1:done', 'd1:done'])
    expect([attached.has(10), q.activeTabIds()]).toEqual([false, []])
    await expect(q.run(10, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await q.run(10, async () => 'ok')).toBe('ok')
  })
})
