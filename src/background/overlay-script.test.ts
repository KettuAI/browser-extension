// 扩展覆盖层脚本行为测试：验证严格锁屏护盾、拦截气泡、注入通行门放行、点击接管解锁与心跳超时自毁。

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DIRECT_OVERLAY_HOST_ID,
  OVERLAY_ACTION_BINDING,
  OVERLAY_HEARTBEAT_TTL_MS,
  OVERLAY_HOST_ID,
  buildOverlayHeartbeatScript,
  buildOverlayInstallScript,
  buildOverlaySetInjectingScript,
  buildOverlayUpdateScript,
  parseOverlayBindingPayload,
} from './overlay-script'

interface FakeEvent {
  type: string
  target: unknown
  key?: string
  repeat?: boolean
  clientX?: number
  clientY?: number
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function makeEvent(
  type: string,
  target: unknown,
  extra: Partial<Pick<FakeEvent, 'key' | 'repeat' | 'clientX' | 'clientY'>> = {},
): FakeEvent {
  const ev: FakeEvent = {
    type,
    target,
    ...extra,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      ev.defaultPrevented = true
    },
    stopPropagation() {
      ev.propagationStopped = true
    },
    stopImmediatePropagation() {
      ev.propagationStopped = true
    },
  }
  return ev
}

class FakeElement {
  id = ''
  className = ''
  tagName: string
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parent: FakeElement | null = null
  listeners = new Map<string, Array<(ev: FakeEvent) => void>>()
  shadow: FakeElement | null = null
  blurred = false
  type = ''
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get isConnected(): boolean {
    return this.parent !== null || this.tagName === 'HTML'
  }

  get textContent(): string {
    return this._text
  }

  set textContent(v: string) {
    this._text = v
    if (v === '') this.children = []
  }

  get offsetWidth(): number {
    return 120
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  attachShadow(): FakeElement {
    this.shadow = new FakeElement('#shadow-root')
    return this.shadow
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }

  appendChild(node: FakeElement): FakeElement {
    node.parent = this
    this.children.push(node)
    return node
  }

  remove(): void {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter((c) => c !== this)
    this.parent = null
  }

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  dispatch(ev: FakeEvent): void {
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(ev)
      if (ev.propagationStopped) break
    }
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 240, height: 48 }
  }

  blur(): void {
    this.blurred = true
  }

  findByClass(cls: string): FakeElement | null {
    if (this.className === cls) return this
    for (const child of this.children) {
      const hit = child.findByClass(cls)
      if (hit) return hit
    }
    return null
  }
}

function createFakeEnv() {
  const html = new FakeElement('html')
  const body = new FakeElement('body')
  html.append(body)
  const pageInput = new FakeElement('input')
  body.append(pageInput)

  const winListeners = new Map<string, Array<(ev: FakeEvent) => void>>()
  const actions: string[] = []

  const doc = {
    documentElement: html,
    body,
    activeElement: pageInput as FakeElement | null,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => {
      const walk = (node: FakeElement): FakeElement | null => {
        if (node.id === id) return node
        for (const c of node.children) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      return walk(html)
    },
  }

  const win: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, fn: (ev: FakeEvent) => void) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    dispatch(ev: FakeEvent) {
      for (const fn of winListeners.get(ev.type) ?? []) {
        fn(ev)
        if (ev.propagationStopped) break
      }
    },
    [OVERLAY_ACTION_BINDING]: (action: string) => {
      actions.push(action)
    },
  }

  const evalScript = (code: string) => {
    const fn = new Function('window', 'document', 'navigator', code)
    return fn(win, doc, { language: 'zh-CN' })
  }

  return { win, doc, html, pageInput, actions, evalScript }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('browser-extension overlay-script 严格锁屏互斥', () => {
  it('agent 态启用全屏护盾、剥离焦点、拦截点击/滚轮/键盘并弹出接管气泡，点击接管后立即解锁', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()

    env.evalScript(buildOverlayInstallScript())
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'zh-CN',
      }),
    )

    // 切入 agent 态时主动使页面输入框失焦
    expect(env.pageInput.blurred).toBe(true)

    const host = env.doc.getElementById(OVERLAY_HOST_ID)!
    expect(host).toBeTruthy()
    expect(host.dataset.kettuOverlay).toBe('1')

    const shield = host.shadow!.findByClass('shield')!
    const bubble = host.shadow!.findByClass('bubble')!
    const pill = host.shadow!.findByClass('pill')!
    expect(shield.getAttribute('data-active')).toBe('true')
    expect(shield.getAttribute('data-pass')).toBe('false')
    expect(pill.getAttribute('data-visible')).toBe('true')

    // 用户点击护盾：被彻底拦截、不自动接管、原地弹出接管气泡并晃动胶囊
    const clickEv = makeEvent('pointerdown', shield, { clientX: 320, clientY: 260 })
    shield.dispatch(clickEv)
    expect(clickEv.defaultPrevented).toBe(true)
    expect(clickEv.propagationStopped).toBe(true)
    expect(env.actions).toEqual([])
    expect(bubble.getAttribute('data-visible')).toBe('true')
    expect(pill.getAttribute('data-nudge')).toBe('true')

    // 用户滚轮与键盘输入全部被彻底拦截
    const wheelEv = makeEvent('wheel', shield)
    shield.dispatch(wheelEv)
    expect(wheelEv.defaultPrevented).toBe(true)

    const keyEv = makeEvent('keydown', env.pageInput, { key: 'a' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(keyEv)
    expect(keyEv.defaultPrevented).toBe(true)
    expect(keyEv.propagationStopped).toBe(true)
    expect(env.actions).toEqual([])

    // 点击气泡里的「接管」按钮：立即乐观撤掉护盾并向宿主发送 takeOver
    const takeOverBtn = bubble.findByClass('btn-primary')!
    const btnClick = makeEvent('click', takeOverBtn)
    takeOverBtn.dispatch(btnClick)
    expect(env.actions).toEqual(['takeOver'])
    expect(shield.getAttribute('data-active')).toBe('false')
    expect(bubble.getAttribute('data-visible')).toBe('false')

    // 接管后用户键盘输入完全放行
    const keyAfter = makeEvent('keydown', env.pageInput, { key: 'b' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(keyAfter)
    expect(keyAfter.defaultPrevented).toBe(false)
  })

  it('注入通行门支持引用计数：智能体 Input 注入期间瞬时放行且完成后立刻恢复锁屏', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()
    env.evalScript(buildOverlayInstallScript())
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )

    const host = env.doc.getElementById(OVERLAY_HOST_ID)!
    const shield = host.shadow!.findByClass('shield')!

    // 嵌套两次开启通行门
    env.evalScript(buildOverlaySetInjectingScript(true))
    env.evalScript(buildOverlaySetInjectingScript(true))
    expect(shield.getAttribute('data-pass')).toBe('true')

    // 注入期间键盘/指针事件放行，不拦截智能体自身的 CDP 事件
    const agentKey = makeEvent('keydown', env.pageInput, { key: 'Enter' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(agentKey)
    expect(agentKey.defaultPrevented).toBe(false)

    // 第一次关闭后仍保持放行（计数为 1）
    env.evalScript(buildOverlaySetInjectingScript(false))
    expect(shield.getAttribute('data-pass')).toBe('true')

    // 第二次关闭后立刻恢复全屏锁屏（计数归 0）
    env.evalScript(buildOverlaySetInjectingScript(false))
    expect(shield.getAttribute('data-pass')).toBe('false')
    expect(shield.getAttribute('data-active')).toBe('true')

    const userKey = makeEvent('keydown', env.pageInput, { key: 'x' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(userKey)
    expect(userKey.defaultPrevented).toBe(true)
  })

  it('心跳续约维持锁屏，若调试断开失去心跳则超时自动销毁护盾防止页面卡死', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()
    env.evalScript(buildOverlayInstallScript())
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'agent',
        agentName: 'Claude Code',
      }),
    )

    // 持续心跳期间护盾一直存活
    vi.advanceTimersByTime(3_000)
    env.evalScript(buildOverlayHeartbeatScript())
    vi.advanceTimersByTime(3_000)
    expect(env.doc.getElementById(OVERLAY_HOST_ID)).not.toBeNull()

    // 停止心跳超过 TTL 后，看门狗自动移除覆盖层并释放输入拦截
    vi.advanceTimersByTime(OVERLAY_HEARTBEAT_TTL_MS + 1_500)
    expect(env.doc.getElementById(OVERLAY_HOST_ID)).toBeNull()

    const keyEv = makeEvent('keydown', env.pageInput, { key: 'z' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(keyEv)
    expect(keyEv.defaultPrevented).toBe(false)
  })

  it('reports direct overlay host conflicts over the trusted binding without removing page DOM nodes', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()

    // Inject an existing direct CDP overlay host node before mounting the extension overlay.
    const directHost = new FakeElement('div')
    directHost.id = DIRECT_OVERLAY_HOST_ID
    env.html.append(directHost)

    env.evalScript(buildOverlayInstallScript())
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )

    // The peer DOM node MUST NOT be removed directly by the extension overlay script.
    expect(env.doc.getElementById(DIRECT_OVERLAY_HOST_ID)).toBe(directHost)
    expect(directHost.isConnected).toBe(true)

    // Exactly one deduplicated conflict notification is sent over the isolated-world binding.
    expect(env.actions).toHaveLength(1)
    expect(parseOverlayBindingPayload(env.actions[0])).toEqual({
      type: 'overlayConflict',
      conflictingHostId: DIRECT_OVERLAY_HOST_ID,
    })

    // Immediate repeated updates for the same node are throttled.
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'you',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    expect(env.actions).toHaveLength(1)

    // Transitioning to idle must not emit a conflict report and resets dedupe state.
    env.evalScript(buildOverlayUpdateScript({ kind: 'idle', agentName: '' }))
    expect(env.actions).toHaveLength(1)
    expect(directHost.isConnected).toBe(true)

    // Re-mounting into agent state while the peer host is still present reports again.
    env.evalScript(
      buildOverlayUpdateScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    expect(env.actions).toHaveLength(2)
    expect(parseOverlayBindingPayload(env.actions[1])).toEqual({
      type: 'overlayConflict',
      conflictingHostId: DIRECT_OVERLAY_HOST_ID,
    })
  })

  it('parses takeOver, handBack, and overlayConflict binding payloads safely', () => {
    expect(parseOverlayBindingPayload('takeOver')).toEqual({ type: 'takeOver' })
    expect(parseOverlayBindingPayload('handBack')).toEqual({ type: 'handBack' })
    expect(
      parseOverlayBindingPayload(
        JSON.stringify({ type: 'overlayConflict', conflictingHostId: DIRECT_OVERLAY_HOST_ID }),
      ),
    ).toEqual({
      type: 'overlayConflict',
      conflictingHostId: DIRECT_OVERLAY_HOST_ID,
    })
    expect(parseOverlayBindingPayload('unknown')).toBeNull()
    expect(parseOverlayBindingPayload('{bad-json')).toBeNull()
    expect(
      parseOverlayBindingPayload(JSON.stringify({ type: 'overlayConflict', conflictingHostId: '' })),
    ).toBeNull()
  })
})
