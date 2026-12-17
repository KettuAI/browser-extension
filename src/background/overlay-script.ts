// 隔离世界 Shadow DOM 覆盖层（全屏输入锁屏护盾、狐狸橙边缘光、原地拦截气泡与底部控制胶囊），
// 仅注入已附加 chrome.debugger 的受控标签页，严格保证同一时刻只有智能体或用户一方可操作网页。

export interface OverlayState {
  kind: 'idle' | 'agent' | 'you' | 'asks'
  agentName: string
  reason?: string | null
  locale?: string | null
}

/** 外部浏览器覆盖层宿主元素固定 ID，供桌面端点击遮挡检测识别并跳过。 */
export const OVERLAY_HOST_ID = '__kettu-ext-overlay-root'

/** Fixed DOM host ID used by the direct CDP overlay; detected for main-process arbitration. */
export const DIRECT_OVERLAY_HOST_ID = '__kettu_ext_overlay_host__'

/** 覆盖层按钮动作回调绑定名（接管 / 交还）。 */
export const OVERLAY_ACTION_BINDING = '__kettuExtAction'

export type OverlayBindingMessage =
  | { type: 'takeOver' }
  | { type: 'handBack' }
  | { type: 'overlayConflict'; conflictingHostId: string }

/** Parses trusted isolated-world binding payloads emitted by the extension overlay script. */
export function parseOverlayBindingPayload(payload: unknown): OverlayBindingMessage | null {
  if (payload === 'takeOver' || payload === 'handBack') {
    return { type: payload }
  }
  if (typeof payload !== 'string' || !payload.startsWith('{')) return null
  try {
    const parsed = JSON.parse(payload) as { type?: unknown; conflictingHostId?: unknown }
    if (
      parsed.type === 'overlayConflict' &&
      typeof parsed.conflictingHostId === 'string' &&
      parsed.conflictingHostId.trim().length > 0
    ) {
      return {
        type: 'overlayConflict',
        conflictingHostId: parsed.conflictingHostId.trim(),
      }
    }
  } catch {
    return null
  }
  return null
}

/** 护盾心跳租约超时毫秒数：若调试被用户取消或连接异常中断，超时自动自毁护盾避免锁死页面。 */
export const OVERLAY_HEARTBEAT_TTL_MS = 4_500

export function buildOverlayInstallScript(): string {
  return `(() => {
    if (window.__kettuExtOverlayReady) return true;
    window.__kettuExtOverlayReady = true;

    const HOST_ID = ${JSON.stringify(OVERLAY_HOST_ID)};
    const PEER_HOST_ID = ${JSON.stringify(DIRECT_OVERLAY_HOST_ID)};
    const ACTION_BINDING = ${JSON.stringify(OVERLAY_ACTION_BINDING)};
    const HEARTBEAT_TTL_MS = ${OVERLAY_HEARTBEAT_TTL_MS};
    const BUBBLE_MS = 2600;
    const WHEEL_NUDGE_THROTTLE_MS = 450;
    const KEY_NUDGE_THROTTLE_MS = 450;
    const CONFLICT_THROTTLE_MS = 1000;

    let current = { kind: 'idle', agentName: 'Kettu Agent', reason: '', locale: '' };
    let injectingDepth = 0;
    let lastHeartbeat = Date.now();
    let watchdogTimer = null;
    let bubbleTimer = null;
    let nudgeTimer = null;
    let lastWheelNudge = 0;
    let lastKeyNudge = 0;
    let bubbleVisible = false;
    let lastConflictNode = null;
    let lastConflictReportAt = 0;

    const refs = {
      host: null,
      shadow: null,
      edge: null,
      shield: null,
      bubble: null,
      pill: null,
    };

    function isZhLocale() {
      const lang = String(current.locale || navigator.language || '').toLowerCase();
      return lang.startsWith('zh');
    }

    function copy() {
      const name = current.agentName || 'Kettu Agent';
      if (isZhLocale()) {
        return {
          agentUsing: name + ' 正在操作此标签',
          takeOver: '接管',
          youTookOver: '你已接管 · ' + name + ' 正在等待',
          handBack: '交还',
          asksFallback: name + ' 需要你完成此步骤',
          done: '完成',
          bubbleTitle: name + ' 正在操作此标签',
          bubbleHint: '页面已锁定，点「接管」后再操作',
        };
      }
      return {
        agentUsing: name + ' is using this tab',
        takeOver: 'Take over',
        youTookOver: 'You took over · ' + name + ' is waiting',
        handBack: 'Hand back',
        asksFallback: name + ' needs your help',
        done: 'Done',
        bubbleTitle: name + ' is using this tab',
        bubbleHint: 'Input is locked · Take over to interact',
      };
    }

    function isLocked() {
      return current.kind === 'agent' && injectingDepth === 0;
    }

    function syncShieldState() {
      if (!refs.shield) return;
      const active = current.kind === 'agent';
      refs.shield.setAttribute('data-active', active ? 'true' : 'false');
      refs.shield.setAttribute('data-pass', injectingDepth > 0 ? 'true' : 'false');
    }

    function sendAction(action) {
      try {
        const fn = window[ACTION_BINDING];
        if (typeof fn === 'function') fn(action);
      } catch {}
    }

    function checkPeerOverlayConflict() {
      const peer = document.getElementById(PEER_HOST_ID);
      if (!peer) {
        lastConflictNode = null;
        return;
      }
      const now = Date.now();
      if (peer === lastConflictNode && now - lastConflictReportAt < CONFLICT_THROTTLE_MS) {
        return;
      }
      lastConflictNode = peer;
      lastConflictReportAt = now;
      // Never remove the peer host node from page DOM directly; report over the trusted
      // isolated-world binding so the desktop main process arbitrates real ownership.
      sendAction(JSON.stringify({ type: 'overlayConflict', conflictingHostId: PEER_HOST_ID }));
    }

    function hideBubble() {
      bubbleVisible = false;
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      if (refs.bubble) {
        refs.bubble.setAttribute('data-visible', 'false');
      }
    }

    function nudgePill() {
      if (!refs.pill || current.kind !== 'agent') return;
      refs.pill.setAttribute('data-nudge', 'false');
      void refs.pill.offsetWidth;
      refs.pill.setAttribute('data-nudge', 'true');
      if (nudgeTimer) clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        if (refs.pill) refs.pill.setAttribute('data-nudge', 'false');
      }, 340);
    }

    function triggerTakeOver() {
      hideBubble();
      // 乐观切入用户接管态并立即撤掉护盾，确保 0ms 解锁且即使后端断连也不会锁死网页。
      current = { ...current, kind: 'you' };
      render(current);
      sendAction('takeOver');
    }

    function showBubble(clientX, clientY) {
      ensureRoot();
      if (!refs.bubble || current.kind !== 'agent') return;
      const c = copy();
      refs.bubble.textContent = '';

      const textBox = document.createElement('span');
      textBox.className = 'bubble-text';
      const title = document.createElement('b');
      title.textContent = c.bubbleTitle;
      const hint = document.createElement('span');
      hint.textContent = c.bubbleHint;
      textBox.append(title, hint);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary';
      btn.textContent = c.takeOver;
      btn.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
      });
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        triggerTakeOver();
      });

      refs.bubble.append(textBox, btn);
      refs.bubble.setAttribute('data-visible', 'true');
      bubbleVisible = true;

      // 先定位再按实际尺寸夹紧，防止超出视口四边。
      const edgePad = 12;
      const gap = 14;
      const vw = window.innerWidth || document.documentElement.clientWidth || 800;
      const vh = window.innerHeight || document.documentElement.clientHeight || 600;
      const rect = refs.bubble.getBoundingClientRect();
      const halfW = (rect.width || 240) / 2;
      const h = rect.height || 48;
      const clampedX = Math.min(Math.max(clientX, halfW + edgePad), Math.max(halfW + edgePad, vw - halfW - edgePad));
      const below = clientY < h + gap + edgePad;
      const top = below
        ? Math.min(vh - h - edgePad, clientY + gap)
        : Math.max(edgePad, clientY - h - gap);

      refs.bubble.style.left = clampedX + 'px';
      refs.bubble.style.top = top + 'px';
      refs.bubble.setAttribute('data-below', below ? 'true' : 'false');

      if (bubbleTimer) clearTimeout(bubbleTimer);
      bubbleTimer = setTimeout(() => {
        hideBubble();
      }, BUBBLE_MS);
    }

    function stopWatchdog() {
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    }

    function destroyOverlay() {
      stopWatchdog();
      hideBubble();
      injectingDepth = 0;
      lastConflictNode = null;
      lastConflictReportAt = 0;
      current = { ...current, kind: 'idle' };
      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();
      refs.host = null;
      refs.shadow = null;
      refs.edge = null;
      refs.shield = null;
      refs.bubble = null;
      refs.pill = null;
    }

    function startWatchdog() {
      lastHeartbeat = Date.now();
      if (watchdogTimer) return;
      watchdogTimer = setInterval(() => {
        if (current.kind !== 'agent') {
          stopWatchdog();
          return;
        }
        if (Date.now() - lastHeartbeat > HEARTBEAT_TTL_MS) {
          destroyOverlay();
        }
      }, 1000);
    }

    function ensureRoot() {
      if (refs.host && refs.host.isConnected && refs.shadow) return refs.shadow;
      const stale = document.getElementById(HOST_ID);
      if (stale) stale.remove();

      const host = document.createElement('div');
      host.id = HOST_ID;
      host.dataset.kettuOverlay = '1';
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:layout style;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = \`
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Inter", "Segoe UI", sans-serif;
        }
        .edge {
          position: fixed; inset: 0; pointer-events: none; z-index: 1;
          transition: opacity 220ms ease; opacity: 0; overflow: hidden;
        }
        .edge[data-kind="agent"] {
          opacity: 1;
          box-shadow: inset 0 0 0 2.5px #f2581b, inset 0 0 22px rgba(242, 88, 27, 0.24);
        }
        .edge[data-kind="you"] {
          opacity: 1;
          box-shadow: inset 0 0 0 2px #0284c7, inset 0 0 18px rgba(2, 132, 199, 0.18);
        }
        .edge[data-kind="asks"] {
          opacity: 1;
          box-shadow: inset 0 0 0 2.5px #d97706, inset 0 0 20px rgba(217, 119, 6, 0.22);
        }
        .shield {
          position: fixed; inset: 0; z-index: 2;
          display: none; pointer-events: none; background: transparent;
          touch-action: none; user-select: none; -webkit-user-select: none;
        }
        .shield[data-active="true"] {
          display: block; pointer-events: auto; cursor: not-allowed;
        }
        .shield[data-pass="true"] {
          pointer-events: none !important; cursor: default;
        }
        .bubble {
          position: fixed; z-index: 3; transform: translateX(-50%);
          display: none; align-items: center; gap: 10px;
          padding: 8px 10px 8px 12px; border-radius: 12px;
          background: rgba(15, 23, 42, 0.94); color: #f8fafc;
          box-shadow: 0 12px 30px rgba(15, 23, 42, 0.36), inset 0 0 0 1px rgba(255, 255, 255, 0.14);
          backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
          pointer-events: auto; user-select: none; max-width: min(360px, calc(100vw - 24px));
        }
        .bubble[data-visible="true"] { display: inline-flex; }
        .bubble-text {
          display: flex; flex-direction: column; gap: 3px; min-width: 0;
        }
        .bubble-text b {
          font-size: 12.5px; font-weight: 600; line-height: 1.25; color: #f8fafc;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .bubble-text span {
          font-size: 11.5px; font-weight: 400; line-height: 1.25; color: rgba(248, 250, 252, 0.72);
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .pill {
          position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
          z-index: 4; display: none; align-items: center; gap: 10px;
          padding: 7px 10px 7px 13px; border-radius: 999px;
          background: rgba(15, 23, 42, 0.92); color: #f8fafc;
          box-shadow: 0 10px 28px rgba(15, 23, 42, 0.34), inset 0 0 0 1px rgba(255, 255, 255, 0.12);
          backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
          font-size: 12.5px; font-weight: 500; line-height: 1;
          pointer-events: auto; user-select: none;
        }
        .pill[data-visible="true"] { display: inline-flex; }
        .pill[data-nudge="true"] { animation: kettu-nudge 320ms cubic-bezier(0.36, 0.07, 0.19, 0.97); }
        @keyframes kettu-nudge {
          0%, 100% { transform: translateX(-50%) translateY(0); }
          25% { transform: translateX(calc(-50% - 5px)) translateY(-2px); }
          50% { transform: translateX(calc(-50% + 5px)) translateY(-2px); }
          75% { transform: translateX(calc(-50% - 3px)) translateY(0); }
        }
        .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
        .dot[data-kind="agent"] { background: #f2581b; box-shadow: 0 0 8px rgba(242, 88, 27, 0.85); }
        .dot[data-kind="you"] { background: #38bdf8; }
        .dot[data-kind="asks"] { background: #f59e0b; }
        .text { max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        button {
          all: unset; cursor: pointer; font-size: 12px; font-weight: 500;
          padding: 5px 10px; border-radius: 999px; line-height: 1; flex: none;
          transition: background 140ms ease;
        }
        button:focus-visible { outline: 2px solid #f2581b; outline-offset: 2px; }
        .btn-primary { background: #f2581b; color: #fff; }
        .btn-primary:hover { background: #ea580c; }
        .btn-ghost { background: rgba(255, 255, 255, 0.14); color: #f8fafc; }
        .btn-ghost:hover { background: rgba(255, 255, 255, 0.22); }
      \`;

      const edge = document.createElement('div');
      edge.className = 'edge';
      const shield = document.createElement('div');
      shield.className = 'shield';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.setAttribute('role', 'status');
      const pill = document.createElement('div');
      pill.className = 'pill';

      // 护盾直接吞下所有命中视口的鼠标、触控、右键与滚轮输入，避免穿透到页面或跨域 iframe。
      const onShieldPoint = (ev) => {
        if (!isLocked()) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (ev.type === 'pointerdown' || ev.type === 'contextmenu') {
          const x = typeof ev.clientX === 'number' ? ev.clientX : (window.innerWidth || 800) / 2;
          const y = typeof ev.clientY === 'number' ? ev.clientY : (window.innerHeight || 600) / 2;
          showBubble(x, y);
          nudgePill();
        } else if (ev.type === 'touchstart' && ev.touches && ev.touches[0]) {
          showBubble(ev.touches[0].clientX, ev.touches[0].clientY);
          nudgePill();
        }
      };

      const onShieldWheel = (ev) => {
        if (!isLocked()) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const now = Date.now();
        if (now - lastWheelNudge >= WHEEL_NUDGE_THROTTLE_MS) {
          lastWheelNudge = now;
          nudgePill();
        }
      };

      for (const evt of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'dragstart', 'selectstart']) {
        shield.addEventListener(evt, onShieldPoint, { passive: false });
      }
      for (const evt of ['touchstart', 'touchmove']) {
        shield.addEventListener(evt, onShieldPoint, { passive: false });
      }
      shield.addEventListener('wheel', onShieldWheel, { passive: false });

      shadow.append(style, edge, shield, bubble, pill);
      (document.documentElement || document.body)?.appendChild(host);

      refs.host = host;
      refs.shadow = shadow;
      refs.edge = edge;
      refs.shield = shield;
      refs.bubble = bubble;
      refs.pill = pill;
      return shadow;
    }

    function render(state) {
      const prevKind = current.kind;
      current = state ? { ...current, ...state } : current;

      if (current.kind === 'idle') {
        destroyOverlay();
        return;
      }

      ensureRoot();
      checkPeerOverlayConflict();
      if (!refs.edge || !refs.pill) return;

      if (current.kind === 'agent') {
        startWatchdog();
        if (prevKind !== 'agent') {
          // 刚切入智能体控制时主动剥离网页内输入框或子帧的键盘焦点，防止盲打穿透。
          try {
            const active = document.activeElement;
            if (
              active &&
              active !== refs.host &&
              active !== document.body &&
              active !== document.documentElement &&
              typeof active.blur === 'function'
            ) {
              active.blur();
            }
          } catch {}
        }
      } else {
        stopWatchdog();
        hideBubble();
      }

      syncShieldState();
      refs.edge.setAttribute('data-kind', current.kind);
      refs.pill.textContent = '';
      refs.pill.setAttribute('data-visible', 'true');

      const c = copy();
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.setAttribute('data-kind', current.kind);
      const text = document.createElement('span');
      text.className = 'text';

      if (current.kind === 'agent') {
        text.textContent = c.agentUsing;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost';
        btn.textContent = c.takeOver;
        btn.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          triggerTakeOver();
        });
        refs.pill.append(dot, text, btn);
      } else if (current.kind === 'you') {
        text.textContent = c.youTookOver;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary';
        btn.textContent = c.handBack;
        btn.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          sendAction('handBack');
        });
        refs.pill.append(dot, text, btn);
      } else if (current.kind === 'asks') {
        text.textContent = current.reason || c.asksFallback;
        const done = document.createElement('button');
        done.type = 'button';
        done.className = 'btn-primary';
        done.textContent = c.done;
        done.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); });
        done.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          sendAction('handBack');
        });
        refs.pill.append(dot, text, done);
      }
    }

    function setInjecting(active) {
      if (active) {
        injectingDepth += 1;
        lastHeartbeat = Date.now();
      } else {
        injectingDepth = Math.max(0, injectingDepth - 1);
      }
      syncShieldState();
    }

    function onWindowKeyOrInput(ev) {
      if (!isLocked()) return;
      // 焦点落在覆盖层胶囊/气泡按钮上时，允许回车与空格触发「接管」按钮。
      if (refs.host && ev.target === refs.host && (ev.key === 'Enter' || ev.key === ' ')) {
        return;
      }
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.type === 'keydown') {
        if (ev.key === 'Escape' && bubbleVisible) {
          hideBubble();
          return;
        }
        const pureModifier =
          ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta';
        if (!pureModifier && !ev.repeat) {
          const now = Date.now();
          if (now - lastKeyNudge >= KEY_NUDGE_THROTTLE_MS) {
            lastKeyNudge = now;
            nudgePill();
          }
        }
      }
    }

    function onWindowPointerFallback(ev) {
      if (!isLocked()) return;
      // 命中覆盖层宿主时交给 Shadow DOM 内部区分护盾、气泡与胶囊按钮。
      if (refs.host && ev.target === refs.host) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.type === 'pointerdown' || ev.type === 'contextmenu') {
        const x = typeof ev.clientX === 'number' ? ev.clientX : (window.innerWidth || 800) / 2;
        const y = typeof ev.clientY === 'number' ? ev.clientY : (window.innerHeight || 600) / 2;
        showBubble(x, y);
        nudgePill();
      } else if (ev.type === 'wheel') {
        const now = Date.now();
        if (now - lastWheelNudge >= WHEEL_NUDGE_THROTTLE_MS) {
          lastWheelNudge = now;
          nudgePill();
        }
      }
    }

    for (const evt of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'paste', 'cut', 'drop']) {
      window.addEventListener(evt, onWindowKeyOrInput, { capture: true, passive: false });
    }
    for (const evt of ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart']) {
      window.addEventListener(evt, onWindowPointerFallback, { capture: true, passive: false });
    }
    window.addEventListener('blur', () => {
      if (bubbleVisible) hideBubble();
    });

    window.__kettuExtOverlayUpdate = render;
    window.__kettuExtSetInjecting = setInjecting;
    window.__kettuExtOverlayHeartbeat = () => {
      lastHeartbeat = Date.now();
    };
    checkPeerOverlayConflict();
    return true;
  })()`
}

export function buildOverlayUpdateScript(state: OverlayState): string {
  return `window.__kettuExtOverlayUpdate && window.__kettuExtOverlayUpdate(${JSON.stringify(state)})`
}

export function buildOverlaySetInjectingScript(active: boolean): string {
  return `window.__kettuExtSetInjecting && window.__kettuExtSetInjecting(${active ? 'true' : 'false'})`
}

export function buildOverlayHeartbeatScript(): string {
  return `window.__kettuExtOverlayHeartbeat && window.__kettuExtOverlayHeartbeat()`
}
