// MV3 Service Worker for Kettu Browser Connector.
// Bridges chrome.debugger + chrome.tabs + chrome.tabGroups to Kettu desktop over Native Messaging
// (sh.kettu.browser), with 768 KiB chunking, orange "Kettu" tab group management, and live popup state.

import {
  detectBrowserInfoFromNavigator,
  type BrowserNavigatorHints,
  type DetectedBrowserInfo,
} from '../shared/browser-info'
import { isReusableKettuTabGroup, summarizeKettuGroupTabs } from '../shared/kettu-group'
import {
  EMPTY_DESKTOP_STATE,
  NATIVE_HOST_NAME,
  type ExtDesktopState,
  type ExtTabInfo,
  type ExtensionToHostMessage,
  type PopupRequest,
  type PopupSnapshot,
  type ServiceWorkerPushMessage,
} from '../shared/protocol'
import {
  TabOperationQueue,
  clearTabBadgeOverride,
  computeExtensionBadges,
  createSerialQueue,
  inspectDebuggerDetachMessage,
  type BadgeClearApi,
  type DetachInspectProbes,
} from '../shared/tab-control'
import { NativeConnectionManager } from './native-connection'
import {
  OVERLAY_ACTION_BINDING,
  buildOverlayHeartbeatScript,
  buildOverlayInstallScript,
  buildOverlaySetInjectingScript,
  buildOverlayUpdateScript,
  parseOverlayBindingPayload,
  type OverlayState,
} from './overlay-script'
import { TabTargetTracker, buildOverlayConflictMessage } from './target-mapping'

declare const __KETTU_EXT_VERSION__: string

const STORAGE_INSTANCE_ID = 'kettu.instanceId'
const STORAGE_PROFILE_NAME = 'kettu.profileName'
const KETTU_GROUP_TITLE = 'Kettu'
const KETTU_GROUP_COLOR: chrome.tabGroups.ColorEnum = 'orange'

const DEBUGGER_VERSION = '1.3'

let instanceId = ''
let profileName = 'Default'
let desktopState: ExtDesktopState = { ...EMPTY_DESKTOP_STATE }

const targetTracker = new TabTargetTracker()
const debuggerQueue = new TabOperationQueue()
const attachedTabs = new Set<number>()
/** Tabs currently undergoing extension-initiated `chrome.debugger.detach` so `onDetach` never flags user takeover. */
const selfDetachingTabs = new Set<number>()
/** In-flight `onDetach` context probes awaited by `attachDebugger` to guarantee strict event ordering. */
const pendingDetachInspects = new Map<number, Promise<void>>()
/** Live active tab ID per browser window tracked from `chrome.tabs.onActivated` and tab queries. */
const activeTabByWindow = new Map<number, number>()
/** Last known OS-focused browser window ID (`null` when no browser window has focus). */
let focusedWindowId: number | null = null
/** Tabs currently carrying a per-tab controlled action badge override. */
let badgedControlTabs = new Set<number>()
const enqueueBadgeUpdate = createSerialQueue()
const overlayWorlds = new Map<number, number>()
/** 缓存每个标签页最新的覆盖层状态，供页面导航重装护盾与心跳续约使用。 */
const overlayStates = new Map<number, OverlayState>()
/** 防止同一标签页并发重装隔离世界覆盖层导致状态乱序。 */
const overlayInstallLocks = new Map<number, Promise<void>>()
let overlayHeartbeatTimer: ReturnType<typeof setInterval> | null = null
const kettuGroupByWindow = new Map<number, number>()

const OVERLAY_HEARTBEAT_INTERVAL_MS = 2_000

function detectBrowserInfo(): DetectedBrowserInfo {
  const nav = navigator as unknown as BrowserNavigatorHints
  return detectBrowserInfoFromNavigator({
    userAgent: navigator.userAgent,
    userAgentData: nav.userAgentData,
    brave: nav.brave,
  })
}

async function ensureIdentity(): Promise<void> {
  if (instanceId) return
  const stored = await chrome.storage.local.get([STORAGE_INSTANCE_ID, STORAGE_PROFILE_NAME])
  if (typeof stored[STORAGE_INSTANCE_ID] === 'string' && stored[STORAGE_INSTANCE_ID]) {
    instanceId = stored[STORAGE_INSTANCE_ID]
  } else {
    instanceId = crypto.randomUUID()
    await chrome.storage.local.set({ [STORAGE_INSTANCE_ID]: instanceId })
  }
  if (typeof stored[STORAGE_PROFILE_NAME] === 'string' && stored[STORAGE_PROFILE_NAME].trim()) {
    profileName = stored[STORAGE_PROFILE_NAME].trim()
  }
}

function sendNative(msg: ExtensionToHostMessage): void {
  nativeConnection.send(msg)
}

/** 通知当前已打开的 Popup 立即刷新视图（无 Popup 打开时静默忽略）。 */
function notifyPopups(): void {
  const push: ServiceWorkerPushMessage = { type: 'sw:stateChanged' }
  void chrome.runtime.sendMessage(push).catch(() => {})
}

async function isTabInKettuGroup(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.groupId === undefined || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
    return false
  }
  try {
    const group = await chrome.tabGroups.get(tab.groupId)
    const match = group.title === KETTU_GROUP_TITLE
    if (tab.windowId !== undefined) {
      if (match) kettuGroupByWindow.set(tab.windowId, group.id)
      else if (kettuGroupByWindow.get(tab.windowId) === group.id) kettuGroupByWindow.delete(tab.windowId)
    }
    return match
  } catch {
    return false
  }
}

async function toExtTabInfo(
  tab: chrome.tabs.Tab,
  targetId?: string,
): Promise<ExtTabInfo | null> {
  if (tab.id === undefined || tab.windowId === undefined) return null
  const inKettuGroup = await isTabInKettuGroup(tab)
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title ?? '',
    url: tab.url ?? tab.pendingUrl ?? '',
    active: tab.active === true,
    favIconUrl: tab.favIconUrl,
    groupId: tab.groupId ?? chrome.tabGroups.TAB_GROUP_ID_NONE,
    inKettuGroup,
    ...(targetId ? { targetId } : {}),
  }
}

async function ensureKettuTabGroup(windowId: number, tabId: number): Promise<number> {
  // Reuse an existing orange "Kettu" tab group in this window when still alive.
  const cached = kettuGroupByWindow.get(windowId)
  if (cached !== undefined) {
    try {
      const existing = await chrome.tabGroups.get(cached)
      if (isReusableKettuTabGroup(existing, windowId, KETTU_GROUP_TITLE)) {
        const groupedId = await chrome.tabs.group({ groupId: existing.id, tabIds: [tabId] })
        return groupedId
      }
      kettuGroupByWindow.delete(windowId)
    } catch {
      kettuGroupByWindow.delete(windowId)
    }
  }

  try {
    const groups = await chrome.tabGroups.query({ windowId, title: KETTU_GROUP_TITLE })
    if (groups.length > 0) {
      const groupedId = await chrome.tabs.group({ groupId: groups[0].id, tabIds: [tabId] })
      kettuGroupByWindow.set(windowId, groupedId)
      return groupedId
    }
  } catch {
    // Fall through to creating a new group.
  }

  const groupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] })
  await chrome.tabGroups.update(groupId, {
    title: KETTU_GROUP_TITLE,
    color: KETTU_GROUP_COLOR,
    collapsed: false,
  })
  kettuGroupByWindow.set(windowId, groupId)
  return groupId
}

async function sendCdpCommand<T = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T
}

function syncOverlayHeartbeatTimer(): void {
  let hasLockedTab = false
  for (const [tabId, state] of overlayStates) {
    if (attachedTabs.has(tabId) && state.kind === 'agent') {
      hasLockedTab = true
      break
    }
  }
  if (!hasLockedTab) {
    if (overlayHeartbeatTimer) {
      clearInterval(overlayHeartbeatTimer)
      overlayHeartbeatTimer = null
    }
    return
  }
  if (overlayHeartbeatTimer) return
  overlayHeartbeatTimer = setInterval(() => {
    for (const [tabId, state] of overlayStates) {
      if (!attachedTabs.has(tabId) || state.kind !== 'agent') continue
      const contextId = overlayWorlds.get(tabId)
      if (contextId === undefined) continue
      void sendCdpCommand(tabId, 'Runtime.evaluate', {
        contextId,
        expression: buildOverlayHeartbeatScript(),
        silent: true,
      }).catch(() => {
        overlayWorlds.delete(tabId)
      })
    }
  }, OVERLAY_HEARTBEAT_INTERVAL_MS)
}

async function installOverlayInTab(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) return
  const existing = overlayInstallLocks.get(tabId)
  if (existing) {
    await existing
    return
  }
  let run!: Promise<void>
  run = (async () => {
    try {
      const tree = await sendCdpCommand<{ frameTree?: { frame?: { id?: string } } }>(
        tabId,
        'Page.getFrameTree',
      )
      const frameId = tree.frameTree?.frame?.id
      if (!frameId || !attachedTabs.has(tabId)) return
      const world = await sendCdpCommand<{ executionContextId?: number }>(
        tabId,
        'Page.createIsolatedWorld',
        { frameId, worldName: 'kettu-ext-overlay', grantUniveralAccess: false },
      )
      const contextId = world.executionContextId
      if (typeof contextId !== 'number' || !attachedTabs.has(tabId)) return
      overlayWorlds.set(tabId, contextId)
      await sendCdpCommand(tabId, 'Runtime.addBinding', {
        name: OVERLAY_ACTION_BINDING,
        executionContextId: contextId,
      })
      await sendCdpCommand(tabId, 'Runtime.evaluate', {
        contextId,
        expression: buildOverlayInstallScript(),
        silent: true,
      })
      // 导航重装或首次挂载后立即重放缓存状态，避免出现无护盾空窗期。
      const cached = overlayStates.get(tabId)
      if (cached && attachedTabs.has(tabId)) {
        await sendCdpCommand(tabId, 'Runtime.evaluate', {
          contextId,
          expression: buildOverlayUpdateScript(cached),
          silent: true,
        })
      }
    } catch {
      // 受限页面或过渡态（如 about:blank 跳转中）静默跳过注入。
    } finally {
      if (overlayInstallLocks.get(tabId) === run) {
        overlayInstallLocks.delete(tabId)
      }
    }
  })()
  overlayInstallLocks.set(tabId, run)
  await run
}

async function updateOverlayInTab(tabId: number, state: OverlayState): Promise<void> {
  if (state.kind === 'idle') {
    overlayStates.delete(tabId)
  } else {
    overlayStates.set(tabId, state)
  }
  syncOverlayHeartbeatTimer()

  if (!attachedTabs.has(tabId)) return
  let contextId = overlayWorlds.get(tabId)
  if (contextId === undefined) {
    if (state.kind === 'idle') return
    await installOverlayInTab(tabId)
    return
  }
  try {
    await sendCdpCommand(tabId, 'Runtime.evaluate', {
      contextId,
      expression: buildOverlayUpdateScript(state),
      silent: true,
    })
  } catch {
    overlayWorlds.delete(tabId)
    if (state.kind !== 'idle' && attachedTabs.has(tabId)) {
      await installOverlayInTab(tabId)
    }
  }
}

async function setOverlayInjectingInTab(tabId: number, active: boolean): Promise<void> {
  if (!attachedTabs.has(tabId)) return
  if (active && overlayStates.get(tabId)?.kind !== 'agent') return
  const contextId = overlayWorlds.get(tabId)
  if (contextId === undefined) return
  try {
    await sendCdpCommand(tabId, 'Runtime.evaluate', {
      contextId,
      expression: buildOverlaySetInjectingScript(active),
      silent: true,
    })
  } catch {
    overlayWorlds.delete(tabId)
  }
}

const attachDebugger = (tabId: number) => debuggerQueue.run(tabId, () => attachDebuggerUnlocked(tabId))
async function attachDebuggerUnlocked(tabId: number): Promise<void> {
  const pendingDetach = pendingDetachInspects.get(tabId)
  if (pendingDetach) {
    await pendingDetach
  }
  if (attachedTabs.has(tabId)) return
  await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION)
  attachedTabs.add(tabId)
  await sendCdpCommand(tabId, 'Page.enable').catch(() => {})
  await sendCdpCommand(tabId, 'Runtime.enable').catch(() => {})
  await installOverlayInTab(tabId)
  await updateBadge()
  notifyPopups()
}

const detachDebugger = (tabId: number) => debuggerQueue.run(tabId, () => detachDebuggerUnlocked(tabId))
async function detachDebuggerUnlocked(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) {
    overlayWorlds.delete(tabId)
    overlayStates.delete(tabId)
    syncOverlayHeartbeatTimer()
    return
  }
  // 断开调试前先显式移除页面护盾与胶囊，避免网页残留无法点击的遮罩层。
  const contextId = overlayWorlds.get(tabId)
  overlayStates.delete(tabId)
  syncOverlayHeartbeatTimer()
  if (contextId !== undefined) {
    await sendCdpCommand(tabId, 'Runtime.evaluate', {
      contextId,
      expression: buildOverlayUpdateScript({ kind: 'idle', agentName: '' }),
      silent: true,
    }).catch(() => {})
  }
  overlayWorlds.delete(tabId)
  attachedTabs.delete(tabId)
  selfDetachingTabs.add(tabId)
  try {
    await chrome.debugger.detach({ tabId }).catch(() => {})
  } finally {
    selfDetachingTabs.delete(tabId)
  }
  await updateBadge()
  notifyPopups()
}

async function detachAllDebuggers(): Promise<void> {
  const ids = [...new Set([...attachedTabs, ...debuggerQueue.activeTabIds()])]
  await Promise.all(ids.map((id) => detachDebugger(id)))
}

async function handleRequest(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<void> {
  try {
    let result: unknown
    switch (method) {
      case 'tabs.list': {
        const [tabs, targetMap] = await Promise.all([
          chrome.tabs.query({}),
          targetTracker.refreshAll(),
        ])
        for (const t of tabs) {
          if (t.active && t.id !== undefined && t.windowId !== undefined) {
            activeTabByWindow.set(t.windowId, t.id)
          }
        }
        const mapped = (
          await Promise.all(
            tabs.map((t) =>
              toExtTabInfo(t, t.id !== undefined ? targetMap.get(t.id) : undefined),
            ),
          )
        ).filter((t): t is ExtTabInfo => t !== null)
        result = { tabs: mapped }
        break
      }
      case 'tabs.create': {
        const url = typeof params.url === 'string' && params.url ? params.url : 'about:blank'
        const active = params.active !== false
        const created = await chrome.tabs.create({ url, active })
        if (created.id !== undefined && created.windowId !== undefined) {
          if (active) activeTabByWindow.set(created.windowId, created.id)
          await ensureKettuTabGroup(created.windowId, created.id).catch(() => {})
        }
        const refreshed = created.id !== undefined ? await chrome.tabs.get(created.id) : created
        const targetId =
          refreshed.id !== undefined ? await targetTracker.resolve(refreshed.id) : undefined
        result = { tab: await toExtTabInfo(refreshed, targetId) }
        break
      }
      case 'tabs.focus': {
        const tabId = Number(params.tabId)
        const tab = await chrome.tabs.update(tabId, { active: true })
        if (tab?.windowId !== undefined) {
          activeTabByWindow.set(tab.windowId, tabId)
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
        }
        result = { ok: true }
        break
      }
      case 'tabs.close': {
        const tabId = Number(params.tabId)
        targetTracker.remove(tabId)
        await detachDebugger(tabId)
        await chrome.tabs.remove(tabId)
        result = { ok: true }
        break
      }
      case 'tabs.group': {
        const tabId = Number(params.tabId)
        const tab = await chrome.tabs.get(tabId)
        if (tab.windowId !== undefined) {
          await ensureKettuTabGroup(tab.windowId, tabId)
        }
        result = { ok: true }
        break
      }
      case 'tabs.ungroup': {
        const tabId = Number(params.tabId)
        await chrome.tabs.ungroup(tabId).catch(() => {})
        result = { ok: true }
        break
      }
      case 'cdp.attach': {
        const tabId = Number(params.tabId)
        await attachDebugger(tabId)
        const targetId = await targetTracker.resolve(tabId)
        result = { attached: true, ...(targetId ? { targetId } : {}) }
        break
      }
      case 'cdp.detach': {
        const tabId = Number(params.tabId)
        await detachDebugger(tabId)
        result = { detached: true }
        break
      }
      case 'cdp.send': {
        const tabId = Number(params.tabId)
        const cdpMethod = String(params.method ?? '')
        const cdpParams =
          params.params && typeof params.params === 'object'
            ? (params.params as Record<string, unknown>)
            : undefined
        if (!attachedTabs.has(tabId)) {
          await attachDebugger(tabId)
        }
        // 智能体派发合成输入前毫秒级打开护盾通行门，结束后立即恢复锁屏，避免遮罩挡住自身点击。
        const needPassThrough =
          cdpMethod.startsWith('Input.') && overlayStates.get(tabId)?.kind === 'agent'
        if (needPassThrough) {
          await setOverlayInjectingInTab(tabId, true)
        }
        try {
          result = await sendCdpCommand(tabId, cdpMethod, cdpParams)
        } finally {
          if (needPassThrough) {
            await setOverlayInjectingInTab(tabId, false)
          }
        }
        break
      }
      case 'overlay.update': {
        const tabId = Number(params.tabId)
        const state: OverlayState = {
          kind:
            params.kind === 'agent' || params.kind === 'you' || params.kind === 'asks'
              ? params.kind
              : 'idle',
          agentName: typeof params.agentName === 'string' ? params.agentName : 'Kettu Agent',
          reason: typeof params.reason === 'string' ? params.reason : null,
          locale: typeof params.locale === 'string' ? params.locale : null,
        }
        await updateOverlayInTab(tabId, state)
        result = { ok: true }
        break
      }
      case 'overlay.setInjecting': {
        const tabId = Number(params.tabId)
        await setOverlayInjectingInTab(tabId, params.active === true)
        result = { ok: true }
        break
      }
      default:
        throw new Error(`Unknown extension method: ${method}`)
    }
    sendNative({ type: 'reply', id, ok: true, result })
  } catch (err) {
    sendNative({
      type: 'reply',
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const updateBadge = () => enqueueBadgeUpdate(updateBadgeUnlocked)
async function updateBadgeUnlocked(): Promise<void> {
  const plan = computeExtensionBadges(nativeConnection.isConnected, desktopState, badgedControlTabs)
  badgedControlTabs = plan.nextBadgedTabIds

  await chrome.action.setBadgeBackgroundColor({ color: plan.defaultBadge.color }).catch(() => {})
  await chrome.action.setBadgeText({ text: plan.defaultBadge.text }).catch(() => {})

  await Promise.all([
    ...plan.clearTabIds.map((tabId) => clearTabBadgeOverride(chrome.action as unknown as BadgeClearApi, tabId)),
    ...plan.tabBadges.map(async ({ tabId, color, text }) => {
      await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {})
      await chrome.action.setBadgeText({ tabId, text }).catch(() => {})
    }),
  ])
}

const nativeConnection = new NativeConnectionManager({
  connectNative: (hostName) => chrome.runtime.connectNative(hostName),
  getRuntimeLastError: () => chrome.runtime.lastError?.message,
  getIdentity: async () => {
    await ensureIdentity()
    const browser = detectBrowserInfo()
    return {
      instanceId,
      profileName,
      ...(browser.browserId ? { browserId: browser.browserId } : {}),
      browserName: browser.name,
      browserVersion: browser.version,
      extensionVersion: __KETTU_EXT_VERSION__,
      extensionId: chrome.runtime.id,
    }
  },
  touchPlatformKeepalive: () =>
    new Promise<void>((resolve) => {
      if (typeof chrome.runtime?.getPlatformInfo !== 'function') {
        resolve()
        return
      }
      chrome.runtime.getPlatformInfo(() => {
        void chrome.runtime.lastError
        resolve()
      })
    }),
  alarms: chrome.alarms
    ? {
        get: (name) => chrome.alarms.get(name),
        create: (name, info) => chrome.alarms.create(name, info),
      }
    : undefined,
  sessionStorage: chrome.storage?.session
    ? {
        get: (key) => chrome.storage.session.get(key),
        set: (items) => chrome.storage.session.set(items),
      }
    : undefined,
  log: (level, message, data) => {
    const fn = level === 'warn' ? console.warn : console.info
    fn(`[kettu-ext] ${message}`, data ?? '')
  },
  onWelcome: (msg) => {
    desktopState = { ...msg.state, connected: true, appVersion: msg.appVersion }
    void updateBadge()
    notifyPopups()
  },
  onStateSync: (state) => {
    desktopState = { ...state, connected: true }
    void updateBadge()
    notifyPopups()
  },
  onRequest: (id, method, params) => {
    void handleRequest(id, method, params)
  },
  onOffline: () => {
    void updateBadge()
    notifyPopups()
  },
  onDisconnect: () => {
    desktopState = { ...EMPTY_DESKTOP_STATE }
    targetTracker.clear()
    void detachAllDebuggers()
    void updateBadge()
    notifyPopups()
  },
})

// 调试器事件监听：转发 CDP 事件并处理隔离世界内按钮发起的显式接管/交还动作。
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId
  if (tabId === undefined) return
  if (method === 'Runtime.bindingCalled' && params && typeof params === 'object') {
    const rec = params as { name?: string; payload?: string }
    if (rec.name === OVERLAY_ACTION_BINDING) {
      const parsedAction = parseOverlayBindingPayload(rec.payload)
      if (parsedAction?.type === 'takeOver' || parsedAction?.type === 'handBack') {
        if (parsedAction.type === 'takeOver') {
          const prev = overlayStates.get(tabId)
          if (prev) {
            overlayStates.set(tabId, { ...prev, kind: 'you' })
            syncOverlayHeartbeatTimer()
          }
        }
        const targetId = targetTracker.getCached(tabId)
        sendNative({
          type: 'userAction',
          action: parsedAction.type,
          tabId,
          ...(targetId ? { targetId } : {}),
        })
      } else if (parsedAction?.type === 'overlayConflict') {
        void targetTracker.resolve(tabId).then((targetId) => {
          if (!attachedTabs.has(tabId)) return
          sendNative(buildOverlayConflictMessage(tabId, parsedAction.conflictingHostId, targetId))
        })
      }
      return
    }
  }
  if (method === 'Page.frameNavigated') {
    const rec = params as { frame?: { parentId?: string } } | undefined
    if (!rec?.frame?.parentId) {
      overlayWorlds.delete(tabId)
      void installOverlayInTab(tabId)
    }
  }
  sendNative({
    type: 'cdpEvent',
    tabId,
    method,
    params: params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
  })
})

const detachInspectProbes: DetachInspectProbes = {
  getTab: async (tabId) => {
    try {
      return await chrome.tabs.get(tabId)
    } catch {
      return null
    }
  },
  getWindow: async (windowId) => {
    try {
      return await chrome.windows.get(windowId)
    } catch {
      return null
    }
  },
  getFocusedActiveTab: async () => {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
      return activeTab ?? null
    } catch {
      return null
    }
  },
  getDebuggerTargets: async () => {
    try {
      if (typeof chrome.debugger?.getTargets !== 'function') return []
      return await chrome.debugger.getTargets()
    } catch {
      return []
    }
  },
}

function removeTrackedTab(tabId: number): void {
  badgedControlTabs.delete(tabId)
  for (const [windowId, activeId] of activeTabByWindow) {
    if (activeId === tabId) activeTabByWindow.delete(windowId)
  }
}

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId
  if (tabId === undefined) return
  const selfInitiated = selfDetachingTabs.has(tabId) || !attachedTabs.has(tabId)
  const cachedTargetId = targetTracker.getCached(tabId)
  attachedTabs.delete(tabId)
  overlayWorlds.delete(tabId)
  overlayStates.delete(tabId)
  syncOverlayHeartbeatTimer()

  const task = (async () => {
    const msg = await inspectDebuggerDetachMessage({
      tabId,
      rawReason: reason,
      selfInitiated,
      targetId: cachedTargetId,
      trackedActiveByWindow: activeTabByWindow,
      trackedFocusedWindowId: focusedWindowId,
      probes: detachInspectProbes,
    })
    if (nativeConnection.isConnected && nativeConnection.hasPort) {
      sendNative(msg)
    }
    await updateBadge()
    notifyPopups()
  })().finally(() => {
    if (pendingDetachInspects.get(tabId) === task) {
      pendingDetachInspects.delete(tabId)
    }
  })
  pendingDetachInspects.set(tabId, task)
})

chrome.tabs.onActivated.addListener((activeInfo) => {
  activeTabByWindow.set(activeInfo.windowId, activeInfo.tabId)
  if (nativeConnection.isConnected) {
    sendNative({
      type: 'tabActivated',
      tabId: activeInfo.tabId,
      windowId: activeInfo.windowId,
    })
  } else {
    nativeConnection.handleBrowserActivity('tab_activated')
  }
  void updateBadge()
  notifyPopups()
})

if (chrome.windows?.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    focusedWindowId = windowId === chrome.windows.WINDOW_ID_NONE ? null : windowId
    if (focusedWindowId !== null && !nativeConnection.isConnected) {
      nativeConnection.handleBrowserActivity('window_focused')
    }
    void updateBadge()
  })
}

if (chrome.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    activeTabByWindow.delete(windowId)
    if (focusedWindowId === windowId) focusedWindowId = null
  })
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active && tab.windowId !== undefined) {
    activeTabByWindow.set(tab.windowId, tabId)
  }
  if (!nativeConnection.isConnected) return
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') return
  void (async () => {
    const targetId = await targetTracker.resolve(tabId)
    const info = await toExtTabInfo(tab, targetId)
    if (info && nativeConnection.isConnected) sendNative({ type: 'tabUpdated', tab: info })
  })()
})

chrome.tabs.onRemoved.addListener((tabId) => {
  removeTrackedTab(tabId)
  targetTracker.remove(tabId)
  attachedTabs.delete(tabId)
  overlayWorlds.delete(tabId)
  overlayStates.delete(tabId)
  syncOverlayHeartbeatTimer()
  if (nativeConnection.isConnected) {
    sendNative({ type: 'tabRemoved', tabId })
  }
  void updateBadge()
})

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  badgedControlTabs.delete(removedTabId)
  for (const [windowId, activeId] of activeTabByWindow) {
    if (activeId === removedTabId) activeTabByWindow.set(windowId, addedTabId)
  }
  attachedTabs.delete(removedTabId)
  overlayWorlds.delete(removedTabId)
  overlayStates.delete(removedTabId)
  syncOverlayHeartbeatTimer()
  if (nativeConnection.isConnected) {
    sendNative({ type: 'tabRemoved', tabId: removedTabId })
  }
  void (async () => {
    const targetId = await targetTracker.replace(removedTabId, addedTabId)
    if (!nativeConnection.isConnected) return
    try {
      const tab = await chrome.tabs.get(addedTabId)
      const info = await toExtTabInfo(tab, targetId)
      if (info && nativeConnection.isConnected) {
        sendNative({ type: 'tabUpdated', tab: info })
      }
    } catch {
      // Ignore if the replacement tab closed concurrently.
    }
  })()
  void updateBadge()
})

async function collectKettuGroupSummary(): Promise<{
  total: number
  closableIds: number[]
  closableCount: number
}> {
  const allTabs = await chrome.tabs.query({})
  const candidates: Array<{ tabId: number; inKettuGroup: boolean }> = []
  for (const t of allTabs) {
    if (t.id === undefined) continue
    candidates.push({ tabId: t.id, inKettuGroup: await isTabInKettuGroup(t) })
  }
  return summarizeKettuGroupTabs(candidates, desktopState.sharedTabIds)
}

async function closeKettuGroupTabs(): Promise<void> {
  const { closableIds } = await collectKettuGroupSummary()
  if (closableIds.length === 0) return
  await Promise.all(closableIds.map((tabId) => detachDebugger(tabId)))
  await chrome.tabs.remove(closableIds).catch(async () => {
    // Fall back to removing individually if a tab closed concurrently.
    await Promise.all(closableIds.map((tabId) => chrome.tabs.remove(tabId).catch(() => {})))
  })
  await updateBadge()
  notifyPopups()
}

async function buildPopupSnapshot(): Promise<PopupSnapshot> {
  await ensureIdentity()
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const currentTab = activeTab
    ? await toExtTabInfo(
        activeTab,
        activeTab.id !== undefined ? targetTracker.getCached(activeTab.id) : undefined,
      )
    : null
  const groupSummary = await collectKettuGroupSummary()
  const connSnap = nativeConnection.getSnapshot()
  return {
    connected: connSnap.connected,
    connecting: connSnap.connecting,
    profileName,
    browserName: detectBrowserInfo().name,
    extensionVersion: __KETTU_EXT_VERSION__,
    hostName: NATIVE_HOST_NAME,
    hostVersion: desktopState.appVersion ?? connSnap.hostVersion,
    ipcPath: connSnap.ipcPath,
    lastError: connSnap.lastError,
    desktop: desktopState,
    currentTab,
    kettuGroupTabCount: groupSummary.total,
    kettuGroupClosableCount: groupSummary.closableCount,
    attachedTabIds: [...attachedTabs],
  }
}

chrome.runtime.onMessage.addListener((req: PopupRequest, _sender, sendResponse) => {
  void (async () => {
    switch (req.type) {
      case 'popup:getSnapshot':
        nativeConnection.handlePopupSnapshot(req.wake === true)
        sendResponse(await buildPopupSnapshot())
        return
      case 'popup:shareTab': {
        if (!nativeConnection.isConnected || !nativeConnection.hasPort) {
          sendResponse({ ok: false, error: 'offline' })
          return
        }
        const targetId = await targetTracker.resolve(req.tabId)
        sendNative({
          type: 'userAction',
          action: 'shareTab',
          tabId: req.tabId,
          ...(targetId ? { targetId } : {}),
        })
        sendResponse({ ok: true })
        return
      }
      case 'popup:revokeTab': {
        if (!nativeConnection.isConnected || !nativeConnection.hasPort) {
          sendResponse({ ok: false, error: 'offline' })
          return
        }
        const targetId = targetTracker.getCached(req.tabId)
        sendNative({
          type: 'userAction',
          action: 'revokeTab',
          tabId: req.tabId,
          ...(targetId ? { targetId } : {}),
        })
        sendResponse({ ok: true })
        return
      }
      case 'popup:takeOver': {
        if (typeof req.tabId !== 'number') {
          sendResponse({ ok: false, error: 'missing_tab' })
          return
        }
        const prev = overlayStates.get(req.tabId)
        if (prev && prev.kind === 'agent') {
          await updateOverlayInTab(req.tabId, { ...prev, kind: 'you' })
        }
        const targetId = targetTracker.getCached(req.tabId)
        sendNative({
          type: 'userAction',
          action: 'takeOver',
          tabId: req.tabId,
          ...(targetId ? { targetId } : {}),
        })
        sendResponse({ ok: true })
        return
      }
      case 'popup:handBack': {
        if (typeof req.tabId !== 'number') {
          sendResponse({ ok: false, error: 'missing_tab' })
          return
        }
        const targetId = targetTracker.getCached(req.tabId)
        sendNative({
          type: 'userAction',
          action: 'handBack',
          tabId: req.tabId,
          ...(targetId ? { targetId } : {}),
        })
        sendResponse({ ok: true })
        return
      }
      case 'popup:detachTab': {
        const targetId = targetTracker.getCached(req.tabId)
        await detachDebugger(req.tabId)
        sendNative({
          type: 'userAction',
          action: 'detachTab',
          tabId: req.tabId,
          ...(targetId ? { targetId } : {}),
        })
        sendResponse({ ok: true })
        return
      }
      case 'popup:closeKettuGroupTabs':
        await closeKettuGroupTabs()
        sendResponse(await buildPopupSnapshot())
        return
      case 'popup:reconnect':
        await nativeConnection.connect('manual', true)
        sendResponse(await buildPopupSnapshot())
        return
      case 'popup:renameProfile':
        profileName = req.profileName.trim() || 'Default'
        await chrome.storage.local.set({ [STORAGE_PROFILE_NAME]: profileName })
        sendNative({ type: 'userAction', action: 'renameProfile', profileName })
        sendResponse(await buildPopupSnapshot())
        return
      case 'popup:focusKettu':
        sendNative({ type: 'userAction', action: 'focusKettu' })
        sendResponse({ ok: true })
        return
      case 'popup:openExtensionUpdate':
        if (!nativeConnection.isConnected || !nativeConnection.hasPort) {
          sendResponse({ ok: false, error: 'offline' })
          return
        }
        sendNative({ type: 'userAction', action: 'openExtensionUpdate' })
        sendResponse({ ok: true })
        return
    }
  })()
  return true
})

chrome.alarms.onAlarm.addListener((alarm) => {
  nativeConnection.handleAlarm(alarm.name)
})

chrome.runtime.onStartup.addListener(() => {
  void nativeConnection.ensureKeepaliveAlarm()
  nativeConnection.handleBrowserActivity('startup')
})
chrome.runtime.onInstalled.addListener(() => {
  void nativeConnection.ensureKeepaliveAlarm()
  nativeConnection.handleBrowserActivity('installed')
})

nativeConnection.start()
