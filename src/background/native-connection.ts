// Resilient MV3 Native Messaging connection manager with periodic keepalive, bidirectional
// ping/pong liveness detection, fast reconnect backoff, alarm safety net, and disconnect telemetry.

import { ChunkReassembler, encodeFrames } from '../shared/framing'
import {
  NATIVE_HOST_NAME,
  type ExtDesktopState,
  type ExtDisconnectInitiator,
  type ExtReconnectDiagnostics,
  type ExtensionToHostMessage,
  type HostToExtensionMessage,
} from '../shared/protocol'

export const KEEPALIVE_ALARM_NAME = 'kettu-native-keepalive'
/** Chromium 120+ minimum repeating alarm period is 0.5 minutes (30 seconds). */
export const KEEPALIVE_ALARM_PERIOD_MINUTES = 0.5
/** Active keepalive cadence strictly below Chromium's 30s MV3 SW idle timer. */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 20_000
/** Maximum wait for a desktop pong after sending an extension keepalive ping. */
export const DEFAULT_KEEPALIVE_PING_TIMEOUT_MS = 5_000
/** Consecutive missed pongs before recycling a half-open port (when desktop supports pong). */
export const DEFAULT_MAX_MISSED_PONGS = 2
/** Confirmation probe delay after the first missed pong. */
export const DEFAULT_PING_RETRY_DELAY_MS = 500
/** Maximum wait for welcome or host_offline after opening a Native Messaging port. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000
/** Fast first reconnect delay after an unexpected drop of a previously connected port. */
export const DEFAULT_FAST_RECONNECT_DELAY_MS = 250
/** Initial reconnect delay when Kettu desktop appears offline / closed. */
export const DEFAULT_OFFLINE_INITIAL_BACKOFF_MS = 1_000
/** Backoff cap following a live drop so recovery stays fast instead of 40-77s blackouts. */
export const DEFAULT_LIVE_DROP_MAX_BACKOFF_MS = 5_000
/** Backoff cap when Kettu desktop is genuinely closed/offline. */
export const DEFAULT_OFFLINE_MAX_BACKOFF_MS = 10_000
/** Minimum cooldown between passive browser-activity reconnect triggers while offline. */
export const DEFAULT_ACTIVITY_RECONNECT_COOLDOWN_MS = 3_000

const SESSION_DIAG_KEY = 'kettu.nativeConnectionDiagnostics'

export type ReconnectTrigger =
  | 'startup'
  | 'installed'
  | 'alarm'
  | 'timer'
  | 'popup'
  | 'manual'
  | 'tab_activated'
  | 'window_focused'

export interface NativePortLike {
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: {
    addListener(listener: (raw: unknown) => void): void
  }
  onDisconnect: {
    addListener(listener: () => void): void
  }
}

export interface SessionStorageLike {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
}

export interface AlarmsApiLike {
  get(name: string): Promise<{ periodInMinutes?: number } | undefined>
  create(name: string, info: { periodInMinutes: number }): Promise<void> | void
}

export interface NativeConnectionIdentity {
  instanceId: string
  profileName: string
  browserId?: string
  browserName: string
  browserVersion: string
  extensionVersion: string
  extensionId: string
}

export interface StoredConnectionDiagnostics {
  connectedAt: number | null
  disconnectedAt: number | null
  initiator: ExtDisconnectInitiator | null
  reason: string | null
  hostExitCode: number | null
}

export interface NativeConnectionStateSnapshot {
  connected: boolean
  connecting: boolean
  hostVersion: string | null
  ipcPath: string
  lastError: string | null
  lastDisconnect: ExtReconnectDiagnostics | null
}

export interface NativeConnectionDeps {
  connectNative(hostName: string): NativePortLike
  getRuntimeLastError(): string | undefined
  getIdentity(): Promise<NativeConnectionIdentity>
  touchPlatformKeepalive(): Promise<void> | void
  alarms?: AlarmsApiLike
  sessionStorage?: SessionStorageLike
  now?(): number
  log?(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void
  onWelcome(msg: {
    appVersion: string
    ipcPath?: string
    heartbeatIntervalMs?: number
    state: ExtDesktopState
  }): void
  onStateSync(state: ExtDesktopState): void
  onRequest(id: number, method: string, params?: Record<string, unknown>): void
  onOffline?(msg: { hostVersion: string; ipcPath: string; error: string }): void
  onDisconnect(info: ExtReconnectDiagnostics): void
  onStateChange?(): void
  keepaliveIntervalMs?: number
  keepalivePingTimeoutMs?: number
  maxMissedPongs?: number
  pingRetryDelayMs?: number
  handshakeTimeoutMs?: number
  fastReconnectDelayMs?: number
  offlineInitialBackoffMs?: number
  liveDropMaxBackoffMs?: number
  offlineMaxBackoffMs?: number
  activityReconnectCooldownMs?: number
}

interface DisconnectOverride {
  initiator: ExtDisconnectInitiator
  reason: string
  error: string
  hostExitCode?: number | null
}

interface HostOfflineContext {
  initiator: ExtDisconnectInitiator
  reason: string
  error: string
  exitCode: number | null
  uptimeMs: number | null
  wasConnected: boolean
}

function normalizeInitiator(raw: unknown): ExtDisconnectInitiator {
  if (
    raw === 'browser' ||
    raw === 'host' ||
    raw === 'desktop' ||
    raw === 'extension' ||
    raw === 'unknown'
  ) {
    return raw
  }
  return 'unknown'
}

function isDesktopNotRunningOffline(offline: HostOfflineContext | null): boolean {
  if (!offline) return false
  if (offline.reason === 'connect_failed' || offline.reason === 'resolve_endpoint_failed') {
    return true
  }
  return /not running|cannot connect/i.test(offline.error)
}

export class NativeConnectionManager {
  private readonly now: () => number
  private readonly keepaliveIntervalMs: number
  private readonly keepalivePingTimeoutMs: number
  private readonly maxMissedPongs: number
  private readonly pingRetryDelayMs: number
  private readonly handshakeTimeoutMs: number
  private readonly fastReconnectDelayMs: number
  private readonly offlineInitialBackoffMs: number
  private readonly liveDropMaxBackoffMs: number
  private readonly offlineMaxBackoffMs: number
  private readonly activityReconnectCooldownMs: number

  private readonly reassembler = new ChunkReassembler()
  private port: NativePortLike | null = null
  private connected = false
  private connecting = false
  private connectInFlight: Promise<void> | null = null
  private hostVersion: string | null = null
  private ipcPath = '~/.kettu/browser.sock'
  private lastError: string | null = null

  private connectedAt: number | null = null
  private lastInboundAt = 0
  private lastConnectAttemptAt = 0
  private lastPingTs = 0
  private desktopSupportsPong = false
  private inFlightPingTs: number | null = null
  private missedPongs = 0

  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private pingTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private pingRetryTimer: ReturnType<typeof setTimeout> | null = null
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null

  private reconnectDelayMs: number
  private recoveringLiveDrop = false
  private hadLiveConnectionInWorker = false
  private loadedSessionDiagnostics = false
  private lastHostOffline: HostOfflineContext | null = null
  private pendingReconnectDiagnostics: Omit<ExtReconnectDiagnostics, 'trigger' | 'gapMs'> | null =
    null
  private lastDisconnect: ExtReconnectDiagnostics | null = null
  private disposed = false

  constructor(private readonly deps: NativeConnectionDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.keepaliveIntervalMs = Math.max(
      0,
      deps.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
    )
    this.keepalivePingTimeoutMs = Math.max(
      20,
      deps.keepalivePingTimeoutMs ?? DEFAULT_KEEPALIVE_PING_TIMEOUT_MS,
    )
    this.maxMissedPongs = Math.max(1, Math.floor(deps.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS))
    this.pingRetryDelayMs = Math.max(10, deps.pingRetryDelayMs ?? DEFAULT_PING_RETRY_DELAY_MS)
    this.handshakeTimeoutMs = Math.max(
      20,
      deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    )
    this.fastReconnectDelayMs = Math.max(
      10,
      deps.fastReconnectDelayMs ?? DEFAULT_FAST_RECONNECT_DELAY_MS,
    )
    this.offlineInitialBackoffMs = Math.max(
      10,
      deps.offlineInitialBackoffMs ?? DEFAULT_OFFLINE_INITIAL_BACKOFF_MS,
    )
    this.liveDropMaxBackoffMs = Math.max(
      this.fastReconnectDelayMs,
      deps.liveDropMaxBackoffMs ?? DEFAULT_LIVE_DROP_MAX_BACKOFF_MS,
    )
    this.offlineMaxBackoffMs = Math.max(
      this.offlineInitialBackoffMs,
      deps.offlineMaxBackoffMs ?? DEFAULT_OFFLINE_MAX_BACKOFF_MS,
    )
    this.activityReconnectCooldownMs = Math.max(
      0,
      deps.activityReconnectCooldownMs ?? DEFAULT_ACTIVITY_RECONNECT_COOLDOWN_MS,
    )
    this.reconnectDelayMs = this.offlineInitialBackoffMs
  }

  get isConnected(): boolean {
    return this.connected
  }

  get isConnecting(): boolean {
    return this.connecting
  }

  get hasPort(): boolean {
    return this.port !== null
  }

  getSnapshot(): NativeConnectionStateSnapshot {
    return {
      connected: this.connected,
      connecting: this.connecting,
      hostVersion: this.hostVersion,
      ipcPath: this.ipcPath,
      lastError: this.lastError,
      lastDisconnect: this.lastDisconnect ? { ...this.lastDisconnect } : null,
    }
  }

  /** Registers the fallback wakeup alarm (if absent) and starts the initial connection. */
  start(): void {
    void this.ensureKeepaliveAlarm()
    void this.connect('startup', true)
  }

  /** Ensures the MV3 fallback alarm exists at the valid 0.5-minute (30s) Chromium floor. */
  async ensureKeepaliveAlarm(): Promise<void> {
    const alarms = this.deps.alarms
    if (!alarms) return
    try {
      const existing = await alarms.get(KEEPALIVE_ALARM_NAME)
      if (existing && existing.periodInMinutes === KEEPALIVE_ALARM_PERIOD_MINUTES) {
        return
      }
      await alarms.create(KEEPALIVE_ALARM_NAME, {
        periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
      })
    } catch {
      // Ignore transient alarm API errors during extension reload.
    }
  }

  /** Sends a framed message over the active native port, triggering fast teardown on broken pipe. */
  send(msg: ExtensionToHostMessage): boolean {
    const activePort = this.port
    if (!activePort) return false
    try {
      for (const frame of encodeFrames(msg)) {
        activePort.postMessage(frame)
      }
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.lastError = message
      try {
        activePort.disconnect()
      } catch {
        // Ignore already-closed port errors.
      }
      this.handlePortDisconnect(activePort, {
        initiator: 'host',
        reason: 'post_message_error',
        error: message,
      })
      return false
    }
  }

  /** Opens a Native Messaging connection, deduplicating concurrent attempts across async boundaries. */
  connect(trigger: ReconnectTrigger = 'manual', immediate = false): Promise<void> {
    if (this.disposed || this.port) return Promise.resolve()
    if (this.connectInFlight) return this.connectInFlight

    if (immediate) {
      this.clearReconnectTimer()
      this.reconnectDelayMs = this.recoveringLiveDrop
        ? this.fastReconnectDelayMs
        : this.offlineInitialBackoffMs
    }

    const run = (async () => {
      await this.loadSessionDiagnosticsOnce()
      const identity = await this.deps.getIdentity()
      if (this.disposed || this.port) return

      this.clearReconnectTimer()
      this.connecting = true
      this.lastError = null
      this.lastHostOffline = null
      this.desktopSupportsPong = false
      this.inFlightPingTs = null
      this.missedPongs = 0
      this.lastConnectAttemptAt = this.now()
      this.deps.onStateChange?.()

      let nextPort: NativePortLike
      try {
        nextPort = this.deps.connectNative(NATIVE_HOST_NAME)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.connecting = false
        this.connected = false
        this.lastError = message
        this.recordDisconnectState(
          {
            initiator: 'browser',
            reason: 'connect_native_error',
            error: message,
            hostExitCode: null,
          },
          false,
        )
        this.deps.onStateChange?.()
        this.scheduleReconnect(false)
        return
      }

      this.port = nextPort
      this.startHandshakeTimer(nextPort)

      nextPort.onMessage.addListener((raw) => {
        if (this.port !== nextPort) return
        this.handleRawMessage(nextPort, raw)
      })
      nextPort.onDisconnect.addListener(() => {
        if (this.port === nextPort) {
          this.handlePortDisconnect(nextPort)
        }
      })

      const reconnect = this.buildReconnectReport(trigger)
      this.send({
        type: 'hello',
        instanceId: identity.instanceId,
        profileName: identity.profileName,
        ...(identity.browserId ? { browserId: identity.browserId } : {}),
        browserName: identity.browserName,
        browserVersion: identity.browserVersion,
        extensionVersion: identity.extensionVersion,
        extensionId: identity.extensionId,
        ...(reconnect ? { reconnect } : {}),
      })
    })().finally(() => {
      if (this.connectInFlight === run) {
        this.connectInFlight = null
      }
    })

    this.connectInFlight = run
    return run
  }

  /** Handles the periodic MV3 wakeup alarm: reconnects when offline or probes when connected. */
  handleAlarm(alarmName: string): void {
    if (this.disposed || alarmName !== KEEPALIVE_ALARM_NAME) return
    if (!this.port && !this.connecting) {
      void this.connect('alarm', true)
      return
    }
    if (this.port && this.connected) {
      this.runKeepaliveTick('alarm')
      return
    }
    if (
      this.port &&
      !this.connected &&
      this.now() - this.lastConnectAttemptAt >= this.handshakeTimeoutMs
    ) {
      this.recycleWedgedPort(this.port, {
        initiator: 'extension',
        reason: 'handshake_timeout',
        error: 'Native host handshake timed out',
      })
    }
  }

  /** Wakes/reconnects immediately on user/browser activity with cooldown when desktop is closed. */
  handleBrowserActivity(trigger: ReconnectTrigger): void {
    if (this.disposed || this.port || this.connecting || this.connectInFlight) return
    if (
      trigger === 'startup' ||
      trigger === 'installed' ||
      trigger === 'popup' ||
      trigger === 'manual'
    ) {
      void this.connect(trigger, true)
      return
    }
    if (
      this.lastConnectAttemptAt === 0 ||
      this.now() - this.lastConnectAttemptAt >= this.activityReconnectCooldownMs
    ) {
      void this.connect(trigger, true)
    }
  }

  /** Handles a popup snapshot poll: only an explicit popup-open wake resets offline backoff. */
  handlePopupSnapshot(wake = false): void {
    if (wake) this.handleBrowserActivity('popup')
  }

  /** Stops all timers and listeners (used by tests). */
  dispose(): void {
    this.disposed = true
    this.clearAllTimers()
    if (this.port) {
      try {
        this.port.disconnect()
      } catch {
        // Ignore teardown errors.
      }
      this.port = null
    }
    this.connected = false
    this.connecting = false
  }

  private async loadSessionDiagnosticsOnce(): Promise<void> {
    if (this.loadedSessionDiagnostics) return
    this.loadedSessionDiagnostics = true
    const storage = this.deps.sessionStorage
    if (!storage) return
    try {
      const stored = await storage.get(SESSION_DIAG_KEY)
      const raw = stored[SESSION_DIAG_KEY]
      if (!raw || typeof raw !== 'object') return
      const rec = raw as Partial<StoredConnectionDiagnostics>
      const connectedAt = typeof rec.connectedAt === 'number' ? rec.connectedAt : null
      const disconnectedAt = typeof rec.disconnectedAt === 'number' ? rec.disconnectedAt : null
      if (connectedAt !== null && (disconnectedAt === null || connectedAt > disconnectedAt)) {
        // Previous worker had an active connection and never recorded onDisconnect: browser killed
        // the MV3 service worker while idle.
        this.pendingReconnectDiagnostics = {
          initiator: 'browser',
          reason: 'service_worker_terminated',
          previousConnectedAt: connectedAt,
          hostExitCode: null,
          swRestarted: true,
        }
        return
      }
      if (disconnectedAt !== null) {
        this.pendingReconnectDiagnostics = {
          initiator: normalizeInitiator(rec.initiator),
          reason: typeof rec.reason === 'string' && rec.reason ? rec.reason : 'disconnected',
          disconnectedAt,
          ...(connectedAt !== null ? { previousConnectedAt: connectedAt } : {}),
          hostExitCode: typeof rec.hostExitCode === 'number' ? rec.hostExitCode : null,
          swRestarted: !this.hadLiveConnectionInWorker,
        }
      }
    } catch {
      // Ignore storage read failures in restricted contexts.
    }
  }

  private persistSessionDiagnostics(diag: StoredConnectionDiagnostics): void {
    const storage = this.deps.sessionStorage
    if (!storage) return
    void storage.set({ [SESSION_DIAG_KEY]: diag }).catch(() => {})
  }

  private buildReconnectReport(trigger: ReconnectTrigger): ExtReconnectDiagnostics | undefined {
    const pending = this.pendingReconnectDiagnostics
    if (!pending) return undefined
    const gapMs =
      pending.disconnectedAt !== undefined
        ? Math.max(0, this.now() - pending.disconnectedAt)
        : undefined
    return {
      ...pending,
      ...(gapMs !== undefined ? { gapMs } : {}),
      trigger,
    }
  }

  private handleRawMessage(activePort: NativePortLike, raw: unknown): void {
    const msg = this.reassembler.push(raw) as HostToExtensionMessage | null
    if (!msg || typeof msg !== 'object') return
    this.lastInboundAt = this.now()

    switch (msg.type) {
      case 'host_offline':
        this.clearHandshakeTimer()
        this.stopKeepaliveTimers()
        this.hostVersion = msg.hostVersion
        this.ipcPath = msg.ipcPath
        this.lastError = msg.error
        this.lastHostOffline = {
          initiator: msg.initiator ? normalizeInitiator(msg.initiator) : 'desktop',
          reason: typeof msg.reason === 'string' && msg.reason ? msg.reason : 'host_offline',
          error: msg.error,
          exitCode: typeof msg.exitCode === 'number' ? msg.exitCode : null,
          uptimeMs: typeof msg.uptimeMs === 'number' ? msg.uptimeMs : null,
          wasConnected: this.connected || Boolean(this.lastHostOffline?.wasConnected),
        }
        this.connected = false
        this.connecting = false
        this.deps.onOffline?.({
          hostVersion: msg.hostVersion,
          ipcPath: msg.ipcPath,
          error: msg.error,
        })
        this.deps.onStateChange?.()
        break

      case 'welcome':
        this.clearHandshakeTimer()
        this.clearReconnectTimer()
        this.connected = true
        this.connecting = false
        this.connectedAt = this.now()
        this.hadLiveConnectionInWorker = true
        this.recoveringLiveDrop = false
        this.reconnectDelayMs = this.fastReconnectDelayMs
        this.lastError = null
        this.lastHostOffline = null
        this.missedPongs = 0
        this.inFlightPingTs = null
        this.pendingReconnectDiagnostics = null
        this.lastDisconnect = null
        if (msg.ipcPath) this.ipcPath = msg.ipcPath
        if (typeof msg.heartbeatIntervalMs === 'number' && msg.heartbeatIntervalMs > 0) {
          this.desktopSupportsPong = true
        }
        this.persistSessionDiagnostics({
          connectedAt: this.connectedAt,
          disconnectedAt: null,
          initiator: null,
          reason: null,
          hostExitCode: null,
        })
        this.startKeepaliveTimer()
        this.deps.onWelcome(msg)
        this.deps.onStateChange?.()
        break

      case 'stateSync':
        this.deps.onStateSync(msg.state)
        this.deps.onStateChange?.()
        break

      case 'req':
        this.deps.onRequest(msg.id, msg.method, msg.params)
        break

      case 'ping':
        this.missedPongs = 0
        this.touchKeepaliveApi()
        this.send({ type: 'pong', ts: msg.ts })
        break

      case 'pong':
        this.desktopSupportsPong = true
        this.missedPongs = 0
        if (this.inFlightPingTs !== null) {
          this.inFlightPingTs = null
          this.clearPingTimeoutTimer()
          this.clearPingRetryTimer()
        }
        break
    }

    // Silence unused parameter check while keeping port identity explicit for callers.
    void activePort
  }

  private touchKeepaliveApi(): void {
    try {
      const maybePromise = this.deps.touchPlatformKeepalive()
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(() => {})
      }
    } catch {
      // Ignore keepalive poke failures.
    }
  }

  private startKeepaliveTimer(): void {
    this.stopKeepaliveTimers()
    if (this.keepaliveIntervalMs <= 0) return
    this.keepaliveTimer = setInterval(() => {
      this.runKeepaliveTick('interval')
    }, this.keepaliveIntervalMs)
  }

  private runKeepaliveTick(source: 'interval' | 'alarm' | 'retry'): void {
    const activePort = this.port
    if (this.disposed || !activePort || !this.connected) {
      this.stopKeepaliveTimers()
      return
    }

    // Invoke a lightweight extension API to reset Chromium's 30s MV3 SW idle timer.
    this.touchKeepaliveApi()

    if (this.inFlightPingTs !== null) return
    const idleMs = this.now() - this.lastInboundAt
    const minIdleMs = Math.floor(this.keepaliveIntervalMs / 2)
    if (source === 'interval' && idleMs < minIdleMs) {
      return
    }

    const ts = Math.max(this.now(), this.lastPingTs + 1)
    this.lastPingTs = ts
    const sent = this.send({ type: 'ping', ts })
    if (!sent || this.port !== activePort) return

    if (!this.desktopSupportsPong) {
      // Older desktops ignore extension-initiated pings without replying pong; sending the frame
      // plus touching platform API still keeps the MV3 worker and native pipe warm safely.
      return
    }

    this.inFlightPingTs = ts
    this.clearPingTimeoutTimer()
    this.pingTimeoutTimer = setTimeout(() => {
      this.pingTimeoutTimer = null
      if (this.disposed || this.port !== activePort || this.inFlightPingTs !== ts) return
      this.inFlightPingTs = null

      if (this.now() - this.lastInboundAt < this.keepalivePingTimeoutMs) {
        this.missedPongs = 0
        return
      }

      this.missedPongs += 1
      this.deps.log?.('warn', 'Native messaging keepalive pong timed out', {
        missedPongs: this.missedPongs,
        maxMissedPongs: this.maxMissedPongs,
        source,
      })

      if (this.missedPongs >= this.maxMissedPongs) {
        this.recycleWedgedPort(activePort, {
          initiator: 'extension',
          reason: 'keepalive_pong_timeout',
          error: 'Native messaging host stopped responding to keepalive pings',
        })
        return
      }

      this.clearPingRetryTimer()
      this.pingRetryTimer = setTimeout(() => {
        this.pingRetryTimer = null
        this.runKeepaliveTick('retry')
      }, this.pingRetryDelayMs)
    }, this.keepalivePingTimeoutMs)
  }

  private startHandshakeTimer(targetPort: NativePortLike): void {
    this.clearHandshakeTimer()
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null
      if (this.disposed || this.port !== targetPort || this.connected) return
      this.recycleWedgedPort(targetPort, {
        initiator: 'extension',
        reason: 'handshake_timeout',
        error: 'Native host handshake timed out',
      })
    }, this.handshakeTimeoutMs)
  }

  private recycleWedgedPort(targetPort: NativePortLike, override: DisconnectOverride): void {
    if (this.port !== targetPort) return
    try {
      targetPort.disconnect()
    } catch {
      // Ignore already-closed port errors.
    }
    this.handlePortDisconnect(targetPort, override)
  }

  private handlePortDisconnect(targetPort: NativePortLike, override?: DisconnectOverride): void {
    if (this.port !== targetPort) return

    const offline = this.lastHostOffline
    const wasConnected = this.connected || Boolean(offline?.wasConnected)
    const runtimeErr = this.deps.getRuntimeLastError()

    let resolved: DisconnectOverride
    if (override) {
      resolved = override
    } else if (offline) {
      resolved = {
        initiator: offline.initiator,
        reason: offline.reason,
        error: offline.error,
        hostExitCode: offline.exitCode,
      }
    } else {
      resolved = {
        initiator: 'host',
        reason: runtimeErr ? 'port_disconnected' : 'native_host_exited',
        error: runtimeErr ?? this.lastError ?? 'Native messaging host disconnected',
        hostExitCode: null,
      }
    }

    this.port = null
    this.connected = false
    this.connecting = false
    this.desktopSupportsPong = false
    this.inFlightPingTs = null
    this.missedPongs = 0
    this.lastHostOffline = null
    this.lastError = resolved.error
    this.reassembler.clear()
    this.clearHandshakeTimer()
    this.stopKeepaliveTimers()

    const report = this.recordDisconnectState(resolved, wasConnected)
    this.deps.log?.('warn', 'Native messaging port disconnected', {
      initiator: report.initiator,
      reason: report.reason,
      hostExitCode: report.hostExitCode ?? null,
      wasConnected,
      error: resolved.error,
    })

    const desktopClosed = isDesktopNotRunningOffline(offline)
    this.deps.onDisconnect(report)
    this.deps.onStateChange?.()
    this.scheduleReconnect(wasConnected && !desktopClosed)
  }

  private recordDisconnectState(
    resolved: DisconnectOverride,
    wasConnected: boolean,
  ): ExtReconnectDiagnostics {
    const disconnectedAt = this.now()
    const previousConnectedAt = this.connectedAt
    this.connectedAt = null

    const base: Omit<ExtReconnectDiagnostics, 'trigger' | 'gapMs'> = {
      initiator: resolved.initiator,
      reason: resolved.reason,
      disconnectedAt,
      ...(previousConnectedAt !== null ? { previousConnectedAt } : {}),
      hostExitCode: resolved.hostExitCode ?? null,
      swRestarted: false,
    }
    this.pendingReconnectDiagnostics = base
    const report: ExtReconnectDiagnostics = {
      ...base,
      trigger: wasConnected ? 'disconnect' : 'retry',
    }
    this.lastDisconnect = report

    this.persistSessionDiagnostics({
      connectedAt: previousConnectedAt,
      disconnectedAt,
      initiator: resolved.initiator,
      reason: resolved.reason,
      hostExitCode: resolved.hostExitCode ?? null,
    })
    return report
  }

  private scheduleReconnect(fastDropRecovery: boolean): void {
    if (this.disposed || this.reconnectTimer) return
    if (fastDropRecovery) {
      this.recoveringLiveDrop = true
      this.reconnectDelayMs = this.fastReconnectDelayMs
      // Poke a chrome API so the MV3 worker does not immediately idle out during the 250ms retry.
      this.touchKeepaliveApi()
    } else if (!this.recoveringLiveDrop) {
      this.reconnectDelayMs = Math.max(this.reconnectDelayMs, this.offlineInitialBackoffMs)
    }

    const delayMs = this.reconnectDelayMs
    const capMs = this.recoveringLiveDrop ? this.liveDropMaxBackoffMs : this.offlineMaxBackoffMs
    const nextDelayMs =
      delayMs === this.fastReconnectDelayMs
        ? Math.min(this.offlineInitialBackoffMs, capMs)
        : Math.min(delayMs * 2, capMs)
    this.reconnectDelayMs = nextDelayMs

    void this.ensureKeepaliveAlarm()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect('timer')
    }, delayMs)
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
  }

  private clearPingTimeoutTimer(): void {
    if (this.pingTimeoutTimer) {
      clearTimeout(this.pingTimeoutTimer)
      this.pingTimeoutTimer = null
    }
  }

  private clearPingRetryTimer(): void {
    if (this.pingRetryTimer) {
      clearTimeout(this.pingRetryTimer)
      this.pingRetryTimer = null
    }
  }

  private stopKeepaliveTimers(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    this.clearPingTimeoutTimer()
    this.clearPingRetryTimer()
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearAllTimers(): void {
    this.clearHandshakeTimer()
    this.stopKeepaliveTimers()
    this.clearReconnectTimer()
  }
}
