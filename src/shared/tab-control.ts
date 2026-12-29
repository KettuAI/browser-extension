// Per-controlled-tab takeover, debugger-detach classification, and badge helpers
// shared between the MV3 service worker and popup UI.

import type { ControlKind, ExtDesktopState, ExtensionToHostMessage } from './protocol'

export interface ResolvedTabControl {
  kind: ControlKind
  sessionId: string | null
  sessionTitle: string | null
  agentName: string | null
  reason: string | null
}

const IDLE_TAB_CONTROL: ResolvedTabControl = {
  kind: 'idle',
  sessionId: null,
  sessionTitle: null,
  agentName: null,
  reason: null,
}

/**
 * Resolves the authoritative control state strictly for `tabId`.
 *
 * Newer Kettu desktop builds send `desktop.tabControls` listing every actively controlled tab across
 * all sessions in this browser profile. Older desktops omit `tabControls`; in that legacy case we
 * fall back ONLY to `desktop.activeTabId === tabId` (never treating other owned/shared/attached tabs
 * as taken over or agent-locked).
 */
export function resolveTabControlState(
  desktop: ExtDesktopState,
  tabId: number | null,
): ResolvedTabControl {
  if (tabId === null) return IDLE_TAB_CONTROL

  if (Array.isArray(desktop.tabControls)) {
    const match = desktop.tabControls.find((entry) => entry.tabId === tabId)
    if (!match) return IDLE_TAB_CONTROL
    return {
      kind: match.controlKind,
      sessionId: match.sessionId,
      sessionTitle: match.sessionTitle,
      agentName: match.agentName,
      reason: match.controlReason ?? null,
    }
  }

  if (desktop.activeTabId === tabId && desktop.controlKind !== 'idle') {
    return {
      kind: desktop.controlKind,
      sessionId: desktop.sessionId,
      sessionTitle: desktop.sessionTitle,
      agentName: desktop.agentName,
      reason: desktop.controlReason ?? null,
    }
  }

  return IDLE_TAB_CONTROL
}

export interface BadgeAppearance {
  color: string
  text: string
}

export interface TabBadgePlan {
  defaultBadge: BadgeAppearance
  tabBadges: Array<{ tabId: number; color: string; text: string }>
  clearTabIds: number[]
  nextBadgedTabIds: Set<number>
}

function controlBadgeAppearance(kind: Exclude<ControlKind, 'idle'>): BadgeAppearance {
  if (kind === 'agent') return { color: '#f2581b', text: '●' }
  if (kind === 'you') return { color: '#0284c7', text: '●' }
  return { color: '#d97706', text: '!' }
}

/**
 * Computes global default + per-controlled-tab action badges so unrelated browser tabs never display
 * agent-acting or user-takeover indicators.
 */
export function computeExtensionBadges(
  connected: boolean,
  desktop: ExtDesktopState,
  previouslyBadgedTabIds: ReadonlySet<number>,
): TabBadgePlan {
  const defaultBadge: BadgeAppearance = connected
    ? { color: '#16a34a', text: '' }
    : { color: '#94a3b8', text: '' }

  const tabBadges: Array<{ tabId: number; color: string; text: string }> = []
  const nextBadgedTabIds = new Set<number>()

  if (connected) {
    if (Array.isArray(desktop.tabControls)) {
      for (const entry of desktop.tabControls) {
        if (nextBadgedTabIds.has(entry.tabId)) continue
        nextBadgedTabIds.add(entry.tabId)
        const appearance = controlBadgeAppearance(entry.controlKind)
        tabBadges.push({ tabId: entry.tabId, ...appearance })
      }
    } else if (desktop.activeTabId !== null && desktop.controlKind !== 'idle') {
      nextBadgedTabIds.add(desktop.activeTabId)
      const appearance = controlBadgeAppearance(desktop.controlKind)
      tabBadges.push({ tabId: desktop.activeTabId, ...appearance })
    }
  }

  const clearTabIds: number[] = []
  for (const prevTabId of previouslyBadgedTabIds) {
    if (!nextBadgedTabIds.has(prevTabId)) {
      clearTabIds.push(prevTabId)
    }
  }

  return { defaultBadge, tabBadges, clearTabIds, nextBadgedTabIds }
}

export type DebuggerDetachedMessage = Extract<ExtensionToHostMessage, { type: 'debuggerDetached' }>

export interface DetachProbeTab {
  id?: number
  active?: boolean
  windowId?: number
}

export interface DetachProbeWindow {
  focused?: boolean
}

export interface DetachProbeTarget {
  id?: string
  tabId?: number
  type?: string
  attached?: boolean
}

export interface DetachInspectProbes {
  getTab(tabId: number): Promise<DetachProbeTab | null>
  getWindow(windowId: number): Promise<DetachProbeWindow | null>
  getFocusedActiveTab(): Promise<DetachProbeTab | null>
  getDebuggerTargets(): Promise<readonly DetachProbeTarget[]>
}

export interface InspectDebuggerDetachInput {
  tabId: number
  rawReason: string
  selfInitiated: boolean
  targetId?: string
  trackedActiveByWindow: ReadonlyMap<number, number>
  trackedFocusedWindowId: number | null
  probes: DetachInspectProbes
}

function normalizeOptionalTargetId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('ext:')) return undefined
  return trimmed
}

/**
 * Classifies a `chrome.debugger.onDetach` event with live tab/window/DevTools context so that:
 * - Self-initiated detaches (`cdp.detach` / `tabs.close` / `popup:detachTab` / disconnect) are marked
 *   `self_detached` and never falsely pause the agent.
 * - Background/non-focused `canceled_by_user` detaches (such as Dia detaching background tabs when
 *   the user switches to another tab, or dismissing a browser-wide infobar from another tab) are
 *   normalized to `background_detach` (with `rawReason: 'canceled_by_user'`) so BOTH new and older
 *   Kettu desktop builds keep the agent running without false takeover.
 * - DevTools attachment on the controlled tab (whether Chrome reports `replaced_with_devtools` or
 *   newer Chromium's `canceled_by_user` while `target.attached === true`) is normalized to
 *   `replaced_with_devtools` with `devtoolsAttached: true`.
 * - Foreground user-initiated cancel while viewing the controlled tab remains `canceled_by_user`
 *   with `tabActive: true, windowFocused: true`.
 */
export async function inspectDebuggerDetachMessage(
  input: InspectDebuggerDetachInput,
): Promise<DebuggerDetachedMessage> {
  const {
    tabId,
    rawReason,
    selfInitiated,
    trackedActiveByWindow,
    trackedFocusedWindowId,
    probes,
  } = input
  let resolvedTargetId = normalizeOptionalTargetId(input.targetId)

  if (selfInitiated) {
    return {
      type: 'debuggerDetached',
      tabId,
      reason: 'self_detached',
      ...(rawReason !== 'self_detached' ? { rawReason } : {}),
      ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
      tabActive: false,
      windowFocused: false,
      activeTabId: null,
      devtoolsAttached: false,
      selfInitiated: true,
    }
  }

  if (rawReason === 'target_closed') {
    return {
      type: 'debuggerDetached',
      tabId,
      reason: 'target_closed',
      ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
      tabActive: false,
      windowFocused: false,
      activeTabId: null,
      devtoolsAttached: false,
      selfInitiated: false,
    }
  }

  if (rawReason !== 'replaced_with_devtools' && rawReason !== 'canceled_by_user') {
    return {
      type: 'debuggerDetached',
      tabId,
      reason: rawReason,
      ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
      tabActive: false,
      windowFocused: false,
      activeTabId: null,
      devtoolsAttached: false,
      selfInitiated: false,
    }
  }

  const [tab, focusedActiveTab, targets] = await Promise.all([
    probes.getTab(tabId).catch(() => null),
    probes.getFocusedActiveTab().catch(() => null),
    probes.getDebuggerTargets().catch(() => [] as readonly DetachProbeTarget[]),
  ])
  const win =
    tab?.windowId !== undefined
      ? await probes.getWindow(tab.windowId).catch(() => null)
      : null

  const matchingTargets = targets.filter(
    (t) => t.tabId === tabId && (t.type === undefined || t.type === 'page'),
  )
  if (!resolvedTargetId) {
    for (const target of matchingTargets) {
      const candidate = normalizeOptionalTargetId(target.id)
      if (candidate) {
        resolvedTargetId = candidate
        break
      }
    }
  }

  const devtoolsAttached =
    rawReason === 'replaced_with_devtools' ||
    matchingTargets.some((t) => t.attached === true)

  const trackedActiveInWindow =
    tab?.windowId !== undefined ? trackedActiveByWindow.get(tab.windowId) : undefined

  const tabActive =
    tab !== null &&
    tab.active === true &&
    (trackedActiveInWindow === undefined || trackedActiveInWindow === tabId) &&
    (focusedActiveTab?.id === undefined ||
      focusedActiveTab.windowId !== tab.windowId ||
      focusedActiveTab.id === tabId)

  let windowFocused = false
  if (tabActive) {
    if (win !== null && typeof win.focused === 'boolean') {
      windowFocused =
        win.focused &&
        (focusedActiveTab?.id === undefined || focusedActiveTab.id === tabId)
    } else if (focusedActiveTab !== null) {
      windowFocused =
        focusedActiveTab.id === tabId &&
        (trackedFocusedWindowId === null ||
          tab?.windowId === undefined ||
          trackedFocusedWindowId === tab.windowId)
    }
  }

  const activeTabId =
    focusedActiveTab?.id ?? trackedActiveInWindow ?? (tab?.active === true ? tabId : null)

  let normalizedReason = rawReason
  if (devtoolsAttached) {
    normalizedReason = 'replaced_with_devtools'
  } else if (rawReason === 'canceled_by_user' && (!tabActive || !windowFocused)) {
    normalizedReason = 'background_detach'
  }

  return {
    type: 'debuggerDetached',
    tabId,
    reason: normalizedReason,
    ...(normalizedReason !== rawReason ? { rawReason } : {}),
    ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
    tabActive,
    windowFocused,
    activeTabId,
    devtoolsAttached,
    selfInitiated: false,
  }
}

/** Serializes async lifecycle operations per tabId while keeping other tabs concurrent. */
export class TabOperationQueue {
  private readonly pending = new Map<number, Promise<void>>()
  activeTabIds(): number[] { return [...this.pending.keys()] }
  run<T>(tabId: number, op: () => Promise<T>): Promise<T> {
    const prev = this.pending.get(tabId) ?? Promise.resolve()
    const next = prev.then(async () => {
      try { return await op() } finally { if (this.pending.get(tabId) === done) this.pending.delete(tabId) }
    })
    const done = next.then(() => undefined, () => undefined)
    this.pending.set(tabId, done)
    return next
  }
}

export interface BadgeClearApi { setBadgeText(details: { tabId?: number; text: string | null }): Promise<void> }

/** Clears a per-tab badge override via `text: null` so the tab inherits global badge updates. */
export async function clearTabBadgeOverride(action: BadgeClearApi, tabId: number): Promise<void> {
  try { await action.setBadgeText({ tabId, text: null }) } catch {}
}

/** Serializes async updates so an earlier slow update cannot overwrite newer state. */
export function createSerialQueue(): (task: () => Promise<void>) => Promise<void> {
  let tail: Promise<void> = Promise.resolve()
  return (task) => { const next = tail.then(task, task); tail = next.catch(() => {}); return next }
}
