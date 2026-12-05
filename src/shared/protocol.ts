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
  isolateTabs: boolean
  autoTakeOverOnInteract: boolean
  idleDetachMs: number | null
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
  isolateTabs: true,
  autoTakeOverOnInteract: true,
  idleDetachMs: 60_000,
}

export interface ChunkEnvelope {
  type: 'chunk'
  id: string
  seq: number
  total: number
  data: string
}

export type HostToExtensionMessage =
  | ChunkEnvelope
  | {
      type: 'host_offline'
      hostVersion: string
      ipcPath: string
      error: string
    }
  | {
      type: 'welcome'
      appVersion: string
      ipcPath?: string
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

export type ExtensionToHostMessage =
  | ChunkEnvelope
  | {
      type: 'hello'
      instanceId: string
      profileName: string
      browserName: string
      browserVersion: string
      extensionVersion: string
      extensionId: string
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
    }
  | {
      type: 'tabUpdated'
      tab: ExtTabInfo
    }
  | {
      type: 'tabRemoved'
      tabId: number
    }
  | {
      type: 'userInteract'
      tabId: number
    }
  | {
      type: 'userAction'
      action: 'shareTab' | 'revokeTab' | 'takeOver' | 'handBack' | 'detachTab' | 'focusKettu' | 'renameProfile'
      tabId?: number
      profileName?: string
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
  attachedTabIds: number[]
}

export type PopupRequest =
  | { type: 'popup:getSnapshot' }
  | { type: 'popup:shareTab'; tabId: number }
  | { type: 'popup:revokeTab'; tabId: number }
  | { type: 'popup:takeOver'; tabId?: number }
  | { type: 'popup:handBack'; tabId?: number }
  | { type: 'popup:detachTab'; tabId: number }
  | { type: 'popup:reconnect' }
  | { type: 'popup:renameProfile'; profileName: string }
  | { type: 'popup:focusKettu' }
