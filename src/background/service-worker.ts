// MV3 Service Worker for Kettu Browser Connector.
// Bridges chrome.debugger + chrome.tabs + chrome.tabGroups to Kettu desktop over Native Messaging
// (sh.kettu.browser), with 768 KiB chunking, orange "Kettu" tab group management, and live popup state.

import {
  detectBrowserInfoFromNavigator,
  type BrowserNavigatorHints,
  type DetectedBrowserInfo,
} from '../shared/browser-info'
import { ChunkReassembler, encodeFrames } from '../shared/framing'
import {
  EMPTY_DESKTOP_STATE,
  NATIVE_HOST_NAME,
  type ExtDesktopState,
  type ExtTabInfo,
  type ExtensionToHostMessage,
  type HostToExtensionMessage,
  type PopupRequest,
  type PopupSnapshot,
  type ServiceWorkerPushMessage,
} from '../shared/protocol'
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
const KEEPALIVE_ALARM = 'kettu-native-keepalive'
const KETTU_GROUP_TITLE = 'Kettu'
const KETTU_GROUP_COLOR: chrome.tabGroups.ColorEnum = 'orange'

const DEBUGGER_VERSION = '1.3'

let port: chrome.runtime.Port | null = null
let connected = false
let connecting = false
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectDelayMs = 1000
let hostVersion: string | null = null
let ipcPath = '~/.kettu/browser.sock'
let lastError: string | null = null

let instanceId = ''
let profileName = 'Default'
let desktopState: ExtDesktopState = { ...EMPTY_DESKTOP_STATE }

const reassembler = new ChunkReassembler()
const targetTracker = new TabTargetTracker()
const attachedTabs = new Set<number>()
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
  if (!port) return
  try {
    for (const frame of encodeFrames(msg)) {
      port.postMessage(frame)
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    handleDisconnect()
  }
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
    if (match && tab.windowId !== undefined) {
      kettuGroupByWindow.set(tab.windowId, group.id)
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
      if (existing.windowId === windowId) {
        const groupedId = await chrome.tabs.group({ groupId: existing.id, tabIds: [tabId] })
        return groupedId
      }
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

async function attachDebugger(tabId: number): Promise<void> {
  if (attachedTabs.has(tabId)) return
  await chrome.debugger.attach({ tabId }, DEBUGGER_VERSION)
  attachedTabs.add(tabId)
  await sendCdpCommand(tabId, 'Page.enable').catch(() => {})
  await sendCdpCommand(tabId, 'Runtime.enable').catch(() => {})
  await installOverlayInTab(tabId)
  await updateBadge()
  notifyPopups()
}

async function detachDebugger(tabId: number): Promise<void> {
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
  await chrome.debugger.detach({ tabId }).catch(() => {})
  await updateBadge()
  notifyPopups()
}

async function detachAllDebuggers(): Promise<void> {
  const ids = [...attachedTabs]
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

async function updateBadge(): Promise<void> {
  let color = '#94a3b8'
  let text = ''
  if (connected) {
    if (desktopState.controlKind === 'agent') {
      color = '#f2581b'
      text = '●'
    } else if (desktopState.controlKind === 'you') {
      color = '#0284c7'
      text = '●'
    } else if (desktopState.controlKind === 'asks') {
      color = '#d97706'
      text = '!'
    } else {
      color = '#16a34a'
      text = attachedTabs.size > 0 ? String(attachedTabs.size) : ''
    }
  }
  await chrome.action.setBadgeBackgroundColor({ color }).catch(() => {})
  await chrome.action.setBadgeText({ text }).catch(() => {})
}

function scheduleReconnect(): void {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connectNative()
  }, reconnectDelayMs)
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15_000)
}

function handleDisconnect(): void {
  const errMsg = chrome.runtime.lastError?.message
  if (errMsg && !lastError) {
    lastError = errMsg
  }
  port = null
  connected = false
  connecting = false
  desktopState = { ...EMPTY_DESKTOP_STATE }
  reassembler.clear()
  targetTracker.clear()
  void detachAllDebuggers()
  void updateBadge()
  notifyPopups()
  scheduleReconnect()
}

async function connectNative(immediate = false): Promise<void> {
  await ensureIdentity()
  if (port) return
  if (immediate && reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    reconnectDelayMs = 1000
  }
  connecting = true
  lastError = null
  try {
    const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME)
    port = nextPort
    nextPort.onMessage.addListener((raw) => {
      const msg = reassembler.push(raw) as HostToExtensionMessage | null
      if (!msg || typeof msg !== 'object') return
      switch (msg.type) {
        case 'host_offline':
          hostVersion = msg.hostVersion
          ipcPath = msg.ipcPath
          lastError = msg.error
          connected = false
          connecting = false
          void updateBadge()
          notifyPopups()
          break
        case 'welcome':
          connected = true
          connecting = false
          reconnectDelayMs = 1000
          lastError = null
          if (msg.ipcPath) ipcPath = msg.ipcPath
          desktopState = { ...msg.state, connected: true, appVersion: msg.appVersion }
          void updateBadge()
          notifyPopups()
          break
        case 'stateSync':
          desktopState = { ...msg.state, connected: true }
          void updateBadge()
          notifyPopups()
          break
        case 'req':
          void handleRequest(msg.id, msg.method, msg.params)
          break
        case 'ping':
          sendNative({ type: 'pong', ts: msg.ts })
          break
      }
    })
    nextPort.onDisconnect.addListener(() => {
      if (port === nextPort) {
        handleDisconnect()
      }
    })

    const browser = detectBrowserInfo()
    sendNative({
      type: 'hello',
      instanceId,
      profileName,
      ...(browser.browserId ? { browserId: browser.browserId } : {}),
      browserName: browser.name,
      browserVersion: browser.version,
      extensionVersion: __KETTU_EXT_VERSION__,
      extensionId: chrome.runtime.id,
    })
  } catch (err) {
    port = null
    connecting = false
    connected = false
    lastError = err instanceof Error ? err.message : String(err)
    void updateBadge()
    scheduleReconnect()
  }
}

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

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId
  if (tabId === undefined) return
  attachedTabs.delete(tabId)
  overlayWorlds.delete(tabId)
  overlayStates.delete(tabId)
  syncOverlayHeartbeatTimer()
  sendNative({ type: 'debuggerDetached', tabId, reason })
  void updateBadge()
  notifyPopups()
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!connected) return
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') return
  void (async () => {
    const targetId = await targetTracker.resolve(tabId)
    const info = await toExtTabInfo(tab, targetId)
    if (info && connected) sendNative({ type: 'tabUpdated', tab: info })
  })()
})

chrome.tabs.onRemoved.addListener((tabId) => {
  targetTracker.remove(tabId)
  attachedTabs.delete(tabId)
  overlayWorlds.delete(tabId)
  overlayStates.delete(tabId)
  syncOverlayHeartbeatTimer()
  if (connected) {
    sendNative({ type: 'tabRemoved', tabId })
  }
  void updateBadge()
})

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  attachedTabs.delete(removedTabId)
  overlayWorlds.delete(removedTabId)
  overlayStates.delete(removedTabId)
  syncOverlayHeartbeatTimer()
  if (connected) {
    sendNative({ type: 'tabRemoved', tabId: removedTabId })
  }
  void (async () => {
    const targetId = await targetTracker.replace(removedTabId, addedTabId)
    if (!connected) return
    try {
      const tab = await chrome.tabs.get(addedTabId)
      const info = await toExtTabInfo(tab, targetId)
      if (info && connected) {
        sendNative({ type: 'tabUpdated', tab: info })
      }
    } catch {
      // Ignore if the replacement tab closed concurrently.
    }
  })()
  void updateBadge()
})

async function buildPopupSnapshot(): Promise<PopupSnapshot> {
  await ensureIdentity()
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  const currentTab = activeTab
    ? await toExtTabInfo(
        activeTab,
        activeTab.id !== undefined ? targetTracker.getCached(activeTab.id) : undefined,
      )
    : null
  const allTabs = await chrome.tabs.query({})
  let kettuGroupTabCount = 0
  for (const t of allTabs) {
    if (await isTabInKettuGroup(t)) kettuGroupTabCount++
  }
  return {
    connected,
    connecting,
    profileName,
    browserName: detectBrowserInfo().name,
    extensionVersion: __KETTU_EXT_VERSION__,
    hostName: NATIVE_HOST_NAME,
    hostVersion: desktopState.appVersion ?? hostVersion,
    ipcPath,
    lastError,
    desktop: desktopState,
    currentTab,
    kettuGroupTabCount,
    attachedTabIds: [...attachedTabs],
  }
}

chrome.runtime.onMessage.addListener((req: PopupRequest, _sender, sendResponse) => {
  void (async () => {
    switch (req.type) {
      case 'popup:getSnapshot':
        if (!port && !connecting) void connectNative(true)
        sendResponse(await buildPopupSnapshot())
        return
      case 'popup:shareTab': {
        if (!connected || !port) {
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
        if (!connected || !port) {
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
        if (typeof req.tabId === 'number') {
          const prev = overlayStates.get(req.tabId)
          if (prev && prev.kind === 'agent') {
            await updateOverlayInTab(req.tabId, { ...prev, kind: 'you' })
          }
        }
        const targetId =
          typeof req.tabId === 'number' ? targetTracker.getCached(req.tabId) : undefined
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
        const targetId =
          typeof req.tabId === 'number' ? targetTracker.getCached(req.tabId) : undefined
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
      case 'popup:reconnect':
        reconnectDelayMs = 1000
        await connectNative(true)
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
        if (!connected || !port) {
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

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return
  if (!port) void connectNative()
})

chrome.runtime.onStartup.addListener(() => {
  void connectNative(true)
})
chrome.runtime.onInstalled.addListener(() => {
  void connectNative(true)
})

void connectNative(true)
