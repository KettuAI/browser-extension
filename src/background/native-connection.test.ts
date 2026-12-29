import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_DESKTOP_STATE,
  type ExtReconnectDiagnostics,
  type HostToExtensionMessage,
} from '../shared/protocol'
import {
  KEEPALIVE_ALARM_NAME,
  KEEPALIVE_ALARM_PERIOD_MINUTES,
  NativeConnectionManager,
  type NativeConnectionDeps,
  type NativePortLike,
} from './native-connection'

class FakeNativePort implements NativePortLike {
  readonly sent: Record<string, unknown>[] = []
  disconnected = false
  throwOnPostMessage: Error | null = null
  private readonly messageListeners: Array<(raw: unknown) => void> = []
  private readonly disconnectListeners: Array<() => void> = []

  onMessage = {
    addListener: (listener: (raw: unknown) => void) => {
      this.messageListeners.push(listener)
    },
  }

  onDisconnect = {
    addListener: (listener: () => void) => {
      this.disconnectListeners.push(listener)
    },
  }

  postMessage(message: unknown): void {
    if (this.throwOnPostMessage) throw this.throwOnPostMessage
    this.sent.push(message as Record<string, unknown>)
  }

  disconnect(): void {
    this.disconnected = true
  }

  emitMessage(msg: HostToExtensionMessage): void {
    for (const listener of [...this.messageListeners]) {
      listener(msg)
    }
  }

  emitDisconnect(): void {
    this.disconnected = true
    for (const listener of [...this.disconnectListeners]) {
      listener()
    }
  }
}

function createHarness(overrides?: Partial<NativeConnectionDeps>) {
  const ports: FakeNativePort[] = []
  let runtimeLastError: string | undefined
  let platformPokes = 0
  const alarms = new Map<string, { periodInMinutes: number }>()
  const alarmCreateSpy = vi.fn((name: string, info: { periodInMinutes: number }) => {
    alarms.set(name, info)
  })
  const sessionStore = new Map<string, unknown>()
  const welcomes: unknown[] = []
  const disconnects: ExtReconnectDiagnostics[] = []
  const logs: Array<{ level: string; message: string; data?: Record<string, unknown> }> = []

  const manager = new NativeConnectionManager({
    connectNative: () => {
      const port = new FakeNativePort()
      ports.push(port)
      return port
    },
    getRuntimeLastError: () => runtimeLastError,
    getIdentity: async () => ({
      instanceId: 'edge-default',
      profileName: 'Default',
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      browserVersion: '144.0.0.0',
      extensionVersion: '0.1.6',
      extensionId: 'icabonnjfbldjdjdlidaagfclkhgakhe',
    }),
    touchPlatformKeepalive: () => {
      platformPokes += 1
    },
    alarms: {
      get: async (name) => alarms.get(name),
      create: alarmCreateSpy,
    },
    sessionStorage: {
      get: async (key) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) sessionStore.set(k, v)
      },
    },
    log: (level, message, data) => logs.push({ level, message, data }),
    onWelcome: (msg) => welcomes.push(msg),
    onStateSync: () => {},
    onRequest: () => {},
    onDisconnect: (info) => disconnects.push(info),
    ...overrides,
  })

  return {
    manager,
    ports,
    alarms,
    alarmCreateSpy,
    sessionStore,
    welcomes,
    disconnects,
    logs,
    getPlatformPokes: () => platformPokes,
    setRuntimeLastError: (msg: string | undefined) => {
      runtimeLastError = msg
    },
  }
}

describe('NativeConnectionManager keepalive, fast reconnect, and diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('registers the wakeup alarm at Chromium 0.5-minute floor without resetting an existing alarm', async () => {
    const h = createHarness()
    await h.manager.ensureKeepaliveAlarm()
    expect(h.alarmCreateSpy).toHaveBeenCalledTimes(1)
    expect(h.alarmCreateSpy).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME, {
      periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
    })

    // Calling ensureKeepaliveAlarm again on SW restart preserves the existing alarm schedule.
    await h.manager.ensureKeepaliveAlarm()
    expect(h.alarmCreateSpy).toHaveBeenCalledTimes(1)
    h.manager.dispose()
  })

  it('sends periodic keepalive pings + platform pokes when idle, responds to desktop pings, and recycles half-open ports', async () => {
    const h = createHarness()
    h.manager.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(h.ports).toHaveLength(1)
    const firstPort = h.ports[0]!
    expect(firstPort.sent[0]).toMatchObject({ type: 'hello', instanceId: 'edge-default' })

    firstPort.emitMessage({
      type: 'welcome',
      appVersion: '0.1.88',
      heartbeatIntervalMs: 15_000,
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.88' },
    })
    expect(h.manager.isConnected).toBe(true)

    // Desktop ping receives immediate pong and resets MV3 SW idle timer via platform poke.
    const pokesBeforePing = h.getPlatformPokes()
    firstPort.emitMessage({ type: 'ping', ts: 111 })
    expect(firstPort.sent.at(-1)).toEqual({ type: 'pong', ts: 111 })
    expect(h.getPlatformPokes()).toBeGreaterThan(pokesBeforePing)

    // Advance 20s idle: extension sends a keepalive ping and pokes platform API.
    await vi.advanceTimersByTimeAsync(20_000)
    const keepalivePing = firstPort.sent.at(-1) as { type: string; ts: number }
    expect(keepalivePing.type).toBe('ping')

    // Replying pong keeps the port healthy.
    firstPort.emitMessage({ type: 'pong', ts: keepalivePing.ts })
    expect(h.manager.isConnected).toBe(true)

    // Now simulate a wedged/half-open port where desktop stops replying to keepalive pings.
    await vi.advanceTimersByTimeAsync(20_000)
    // 1st ping times out after 5s -> confirmation probe after 500ms -> 2nd ping times out after 5s.
    await vi.advanceTimersByTimeAsync(5_000 + 500 + 5_000)

    expect(firstPort.disconnected).toBe(true)
    expect(h.manager.isConnected).toBe(false)
    expect(h.disconnects).toHaveLength(1)
    expect(h.disconnects[0]).toMatchObject({
      initiator: 'extension',
      reason: 'keepalive_pong_timeout',
    })

    // Fast reconnect fires in 250ms (never 40-77s blackout) with reconnect diagnostics in hello.
    await vi.advanceTimersByTimeAsync(250)
    expect(h.ports).toHaveLength(2)
    expect(h.ports[1]!.sent[0]).toMatchObject({
      type: 'hello',
      reconnect: {
        initiator: 'extension',
        reason: 'keepalive_pong_timeout',
        gapMs: 250,
        trigger: 'timer',
        swRestarted: false,
      },
    })
    h.manager.dispose()
  })

  it('stays compatible with older desktops that never reply pong to extension keepalive pings', async () => {
    const h = createHarness()
    await h.manager.connect('startup', true)
    const port = h.ports[0]!
    // Older desktop welcome without heartbeatIntervalMs.
    port.emitMessage({
      type: 'welcome',
      appVersion: '0.1.80',
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.80' },
    })

    // Multiple idle keepalive cycles send outbound pings without falsely disconnecting.
    await vi.advanceTimersByTimeAsync(65_000)
    expect(h.manager.isConnected).toBe(true)
    expect(port.disconnected).toBe(false)
    expect(port.sent.filter((m) => m.type === 'ping').length).toBeGreaterThanOrEqual(3)
    h.manager.dispose()
  })

  it('uses fast 250ms reconnect after a live drop and bounded backoff when desktop is genuinely offline', async () => {
    const h = createHarness()
    await h.manager.connect('startup', true)
    const livePort = h.ports[0]!
    livePort.emitMessage({
      type: 'welcome',
      appVersion: '0.1.88',
      heartbeatIntervalMs: 15_000,
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.88' },
    })

    // Unexpected live drop -> first retry in 250ms, then 1s -> 2s -> 4s -> capped at 5s.
    h.setRuntimeLastError('Native host has exited.')
    livePort.emitDisconnect()
    expect(h.disconnects[0]).toMatchObject({
      initiator: 'host',
      reason: 'port_disconnected',
    })

    await vi.advanceTimersByTimeAsync(249)
    expect(h.ports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.ports).toHaveLength(2)

    // Subsequent failure during recovery backs off to 1000ms (still well under 40-77s).
    h.ports[1]!.emitDisconnect()
    await vi.advanceTimersByTimeAsync(999)
    expect(h.ports).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.ports).toHaveLength(3)

    // When desktop is genuinely closed (connect_failed), backoff starts at 1000ms.
    h.manager.dispose()

    const h2 = createHarness()
    await h2.manager.connect('startup', true)
    const p1 = h2.ports[0]!
    p1.emitMessage({
      type: 'host_offline',
      hostVersion: '0.1.0',
      ipcPath: '~/.kettu/browser.sock',
      error: 'cannot connect to Kettu desktop: Connection refused',
      initiator: 'host',
      reason: 'connect_failed',
      exitCode: 0,
    })
    p1.emitDisconnect()
    expect(h2.disconnects[0]).toMatchObject({
      initiator: 'host',
      reason: 'connect_failed',
      hostExitCode: 0,
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(h2.ports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h2.ports).toHaveLength(2)
    h2.manager.dispose()
  })

  it('recycles a port that stalls before welcome (handshake timeout) and deduplicates concurrent connects', async () => {
    let resolveIdentity!: () => void
    const identityGate = new Promise<void>((r) => {
      resolveIdentity = r
    })
    const h = createHarness({
      getIdentity: async () => {
        await identityGate
        return {
          instanceId: 'edge-default',
          profileName: 'Default',
          browserId: 'edge',
          browserName: 'Microsoft Edge',
          browserVersion: '144.0.0.0',
          extensionVersion: '0.1.6',
          extensionId: 'icabonnjfbldjdjdlidaagfclkhgakhe',
        }
      },
    })

    // Fire startup + alarm + popup simultaneously while getIdentity() is pending.
    const c1 = h.manager.connect('startup', true)
    const c2 = h.manager.connect('alarm', true)
    const c3 = h.manager.connect('popup', true)
    resolveIdentity()
    await Promise.all([c1, c2, c3])

    // Only one native port must be spawned.
    expect(h.ports).toHaveLength(1)

    // Host never sends welcome -> handshake timeout (5s) tears down port and schedules reconnect.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.ports[0]!.disconnected).toBe(true)
    expect(h.disconnects[0]).toMatchObject({
      initiator: 'extension',
      reason: 'handshake_timeout',
    })
    h.manager.dispose()
  })

  it('detects cold MV3 service worker termination via session storage and probes on alarm/activity', async () => {
    const sharedSession = new Map<string, unknown>()
    const sessionStorage = {
      get: async (key: string) => (sharedSession.has(key) ? { [key]: sharedSession.get(key) } : {}),
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) sharedSession.set(k, v)
      },
    }

    // Worker instance 1 connects and then vanishes abruptly (no onDisconnect fired, simulating
    // Edge killing an idle MV3 service worker).
    const worker1 = createHarness({ sessionStorage })
    await worker1.manager.connect('startup', true)
    worker1.ports[0]!.emitMessage({
      type: 'welcome',
      appVersion: '0.1.88',
      heartbeatIntervalMs: 15_000,
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.88' },
    })
    worker1.manager.dispose()

    // Worker instance 2 boots up later and immediately reports swRestarted=true in hello.reconnect.
    await vi.advanceTimersByTimeAsync(12_000)
    const worker2 = createHarness({ sessionStorage })
    await worker2.manager.connect('alarm', true)
    expect(worker2.ports[0]!.sent[0]).toMatchObject({
      type: 'hello',
      reconnect: {
        initiator: 'browser',
        reason: 'service_worker_terminated',
        trigger: 'alarm',
        swRestarted: true,
      },
    })

    // While connected, firing the keepalive alarm actively sends a ping even if setInterval was throttled.
    worker2.ports[0]!.emitMessage({
      type: 'welcome',
      appVersion: '0.1.88',
      heartbeatIntervalMs: 15_000,
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.88' },
    })
    const pingsBeforeAlarm = worker2.ports[0]!.sent.filter((m) => m.type === 'ping').length
    worker2.manager.handleAlarm(KEEPALIVE_ALARM_NAME)
    expect(worker2.ports[0]!.sent.filter((m) => m.type === 'ping').length).toBe(
      pingsBeforeAlarm + 1,
    )

    // When offline, passive browser activity reconnects immediately once cooldown elapses.
    worker2.ports[0]!.emitMessage({
      type: 'host_offline',
      hostVersion: '0.1.0',
      ipcPath: '~/.kettu/browser.sock',
      error: 'cannot connect to Kettu desktop',
      initiator: 'host',
      reason: 'connect_failed',
      exitCode: 0,
    })
    worker2.ports[0]!.emitDisconnect()
    // Within 3s cooldown: tab_activated does not spam-spawn extra host processes.
    worker2.manager.handleBrowserActivity('tab_activated')
    expect(worker2.ports).toHaveLength(1)
    // After cooldown (3s), activity reconnects immediately.
    await vi.advanceTimersByTimeAsync(1_000) // backoff retry spawned port #2
    worker2.ports[1]!.emitMessage({
      type: 'host_offline',
      hostVersion: '0.1.0',
      ipcPath: '~/.kettu/browser.sock',
      error: 'cannot connect to Kettu desktop',
      initiator: 'host',
      reason: 'connect_failed',
      exitCode: 0,
    })
    worker2.ports[1]!.emitDisconnect() // next timer is 2000ms away
    worker2.manager.handleBrowserActivity('window_focused') // still inside 3s cooldown
    expect(worker2.ports).toHaveLength(2)
    worker2.manager.dispose()
  })

  it('preserves wasConnected across host_offline before port disconnect', async () => {
    const h = createHarness()
    await h.manager.connect('startup', true)
    h.ports[0]!.emitMessage({
      type: 'welcome',
      appVersion: '0.1.88',
      state: { ...EMPTY_DESKTOP_STATE, connected: true, appVersion: '0.1.88' },
    })
    const offlineMsg: HostToExtensionMessage = {
      type: 'host_offline',
      hostVersion: '0.1.0',
      ipcPath: '~/.kettu/browser.sock',
      error: 'Desktop IPC stream closed',
      initiator: 'desktop',
      reason: 'ipc_eof',
    }
    h.ports[0]!.emitMessage(offlineMsg)
    expect(h.manager.isConnected).toBe(false)
    h.ports[0]!.emitDisconnect()
    expect(h.disconnects[0]).toMatchObject({ initiator: 'desktop', reason: 'ipc_eof', trigger: 'disconnect' })
    expect(h.logs.at(-1)?.data).toMatchObject({ wasConnected: true })
    await vi.advanceTimersByTimeAsync(250)
    expect(h.ports).toHaveLength(2)

    // Control: host_offline before welcome keeps wasConnected=false and avoids fast 250ms retry.
    h.ports[1]!.emitMessage(offlineMsg)
    h.ports[1]!.emitDisconnect()
    expect(h.disconnects[1]).toMatchObject({ trigger: 'retry' })
    expect(h.logs.at(-1)?.data).toMatchObject({ wasConnected: false })
    await vi.advanceTimersByTimeAsync(250)
    expect(h.ports).toHaveLength(2)
    h.manager.dispose()
  })

  it('preserves offline backoff on passive popup refreshes while allowing popup-open wake', async () => {
    const h = createHarness({
      onOffline: () => h.manager.handlePopupSnapshot(false),
      onDisconnect: () => h.manager.handlePopupSnapshot(false),
    })
    const offline: HostToExtensionMessage = {
      type: 'host_offline', hostVersion: '0.1.0', ipcPath: '~/.kettu/browser.sock',
      error: 'cannot connect to Kettu desktop', initiator: 'host', reason: 'connect_failed', exitCode: 0,
    }
    await h.manager.connect('startup', true)
    for (const [i, delay] of [[0, 1_000], [1, 2_000], [2, 4_000]] as const) {
      h.ports[i]!.emitMessage(offline)
      h.ports[i]!.emitDisconnect()
      expect(h.ports).toHaveLength(i + 1)
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(h.ports).toHaveLength(i + 1)
      if (i < 2) await vi.advanceTimersByTimeAsync(1)
    }
    // Control: explicit popup open (wake=true) immediately reconnects without waiting for backoff.
    h.manager.handlePopupSnapshot(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.ports).toHaveLength(4)
    expect(h.ports[3]!.sent[0]).toMatchObject({ type: 'hello', reconnect: { trigger: 'popup' } })
    h.manager.dispose()
  })
})
