// Shared Native Messaging protocol between Kettu desktop and Kettu Browser Connector (MV3).

export const NATIVE_HOST_NAME = 'sh.kettu.browser'
export const CHUNK_LIMIT_BYTES = 768 * 1024
export const CHUNK_SLICE_CHARS = 700 * 1024
export const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024
export const CHUNK_TTL_MS = 30_000

export type ControlKind = 'idle' | 'agent' | 'you' | 'asks'

export interface ExtTabInfo {
  tabId: number
  windowId: number
  title: string
  url: string
  active: boolean
  favIconUrl?: string
  groupId: number
  inKettuGroup: boolean
  /** Optional CDP targetId resolved from chrome.debugger.getTargets() when available. */
  targetId?: string
}

export interface ExtActionFeedback {
  seq: number
  kind: 'ok' | 'error'
  code: string
  message: string
}

export interface ExtExtensionUpdateInfo {
  latestVersion: string
  releaseUrl: string
}

export interface ExtTabControlState {
  tabId: number
  sessionId: string
  sessionTitle: string | null
  agentName: string | null
  controlKind: Exclude<ControlKind, 'idle'>
  controlReason?: string | null
}

export interface ExtDesktopState {
  connected: boolean
  appVersion: string | null
  sessionId: string | null
  sessionTitle: string | null
  agentName: string | null
  controlKind: ControlKind
  controlReason?: string | null
  activeTabId: number | null
  ownedTabIds: number[]
  sharedTabIds: number[]
  /** Per-controlled-tab control states for this browser instance (omitted by older desktops). */
  tabControls?: ExtTabControlState[]
  isolateTabs: boolean
  autoTakeOverOnInteract: boolean
  idleDetachMs: number | null
  /** 桌面端暂无聚焦普通会话、共享标签已暂存待绑定下一个会话时为 true。 */
  pendingShare?: boolean
  /** 桌面端回传的最近一次扩展操作反馈（用于向弹窗提示失败原因）。 */
  actionFeedback?: ExtActionFeedback | null
  /** Optional newer extension release reported by Kettu desktop for unpacked installs. */
  extensionUpdate?: ExtExtensionUpdateInfo | null
}

export const EMPTY_DESKTOP_STATE: ExtDesktopState = {
  connected: false,
  appVersion: null,
  sessionId: null,
  sessionTitle: null,
  agentName: null,
  controlKind: 'idle',
  controlReason: null,
  activeTabId: null,
  ownedTabIds: [],
  sharedTabIds: [],
  tabControls: [],
  isolateTabs: true,
  autoTakeOverOnInteract: true,
  idleDetachMs: 60_000,
  pendingShare: false,
  actionFeedback: null,
  extensionUpdate: null,
}

export interface ChunkEnvelope {
  type: 'chunk'
  id: string
  seq: number
  total: number
  data: string
}

export type ExtDisconnectInitiator = 'browser' | 'host' | 'desktop' | 'extension' | 'unknown'

export interface ExtReconnectDiagnostics {
  initiator: ExtDisconnectInitiator
  reason: string
  disconnectedAt?: number
  gapMs?: number
  previousConnectedAt?: number
  hostExitCode?: number | null
  trigger: string
  swRestarted: boolean
}

export type HostToExtensionMessage =
  | ChunkEnvelope
  | {
      type: 'host_offline'
      hostVersion: string
      ipcPath: string
      error: string
      initiator?: ExtDisconnectInitiator
      reason?: string
      exitCode?: number | null
      uptimeMs?: number
      pid?: number
    }
  | {
      type: 'welcome'
      appVersion: string
      ipcPath?: string
      heartbeatIntervalMs?: number
      state: ExtDesktopState
    }
  | {
      type: 'stateSync'
      state: ExtDesktopState
    }
  | {
      type: 'req'
      id: number
      method: string
      params?: Record<string, unknown>
    }
  | {
      type: 'ping'
      ts: number
    }
  | {
      type: 'pong'
      ts: number
    }

export type ExtensionToHostMessage =
  | ChunkEnvelope
  | {
      type: 'hello'
      instanceId: string
      profileName: string
      /** Optional canonical browser ID inferred from positive signals (ignored by older desktops). */
      browserId?: string
      browserName: string
      browserVersion: string
      extensionVersion: string
      extensionId: string
      /** Optional reconnect diagnostics from the previous disconnect or SW restart. */
      reconnect?: ExtReconnectDiagnostics
    }
  | {
      type: 'reply'
      id: number
      ok: true
      result?: unknown
    }
  | {
      type: 'reply'
      id: number
      ok: false
      error: string
    }
  | {
      type: 'cdpEvent'
      tabId: number
      method: string
      params?: Record<string, unknown>
    }
  | {
      type: 'debuggerDetached'
      tabId: number
      reason: string
      /** Original browser detach reason when normalized (e.g. background_detach from canceled_by_user). */
      rawReason?: string
      targetId?: string
      /** Whether the detached tab was still the active tab in its window when detach fired. */
      tabActive?: boolean
      /** Whether the detached tab's window held OS focus (with this tab active) at detach time. */
      windowFocused?: boolean
      /** Currently active tab ID in the relevant/focused browser window when known. */
      activeTabId?: number | null
      /** True when another debugger (such as Chrome DevTools) remained attached to this tab. */
      devtoolsAttached?: boolean
      /** True when this detach was initiated by the extension itself. */
      selfInitiated?: boolean
    }
  | {
      type: 'tabUpdated'
      tab: ExtTabInfo
    }
  | {
      type: 'tabActivated'
      tabId: number
      windowId: number
    }
  | {
      type: 'tabRemoved'
      tabId: number
    }
  | {
      /** Legacy/deprecated wire type retained for backward compatibility; never emitted by v0.1.4+. */
      type: 'userInteract'
      tabId: number
    }
  | {
      type: 'userAction'
      action:
        | 'shareTab'
        | 'revokeTab'
        | 'takeOver'
        | 'handBack'
        | 'detachTab'
        | 'focusKettu'
        | 'renameProfile'
        | 'openExtensionUpdate'
      tabId?: number
      targetId?: string
      profileName?: string
    }
  | {
      type: 'overlayConflict'
      tabId: number
      targetId?: string
      conflictingHostId: string
    }
  | {
      type: 'ping'
      ts: number
    }
  | {
      type: 'pong'
      ts: number
    }

export interface PopupSnapshot {
  connected: boolean
  connecting: boolean
  profileName: string
  browserName: string
  extensionVersion: string
  hostName: string
  hostVersion: string | null
  ipcPath: string
  lastError: string | null
  desktop: ExtDesktopState
  currentTab: ExtTabInfo | null
  kettuGroupTabCount: number
  /** Number of tabs inside the Kettu group safe to close (excludes user-shared tabs). */
  kettuGroupClosableCount: number
  attachedTabIds: number[]
}

export type PopupRequest =
  | { type: 'popup:getSnapshot'; wake?: boolean }
  | { type: 'popup:shareTab'; tabId: number }
  | { type: 'popup:revokeTab'; tabId: number }
  | { type: 'popup:takeOver'; tabId?: number }
  | { type: 'popup:handBack'; tabId?: number }
  | { type: 'popup:detachTab'; tabId: number }
  | { type: 'popup:closeKettuGroupTabs' }
  | { type: 'popup:reconnect' }
  | { type: 'popup:renameProfile'; profileName: string }
  | { type: 'popup:focusKettu' }
  | { type: 'popup:openExtensionUpdate' }

/** Service Worker 推送给已打开 Popup 的状态更新通知。 */
export type ServiceWorkerPushMessage = { type: 'sw:stateChanged' }
