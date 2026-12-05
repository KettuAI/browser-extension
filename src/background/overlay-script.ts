// Isolated-world Shadow DOM overlay (fox-orange edge light + floating control pill)
// and trusted-input auto-takeover listener injected ONLY into debugger-attached tabs.

export interface OverlayState {
  kind: 'idle' | 'agent' | 'you' | 'asks'
  agentName: string
  reason?: string | null
  autoTakeOver: boolean
}

export const OVERLAY_INTERACT_BINDING = '__kettuExtInteract'
export const OVERLAY_ACTION_BINDING = '__kettuExtAction'

export function buildOverlayInstallScript(): string {
  return `(() => {
    if (window.__kettuExtOverlayReady) return true;
    window.__kettuExtOverlayReady = true;

    const HOST_ID = '__kettu-ext-overlay-root';
    let current = { kind: 'idle', agentName: 'Agent', reason: '', autoTakeOver: true };
    let lastInteract = 0;

    function ensureRoot() {
      let host = document.getElementById(HOST_ID);
      if (host && host.shadowRoot) return host.shadowRoot;
      if (host) host.remove();
      host = document.createElement('div');
      host.id = HOST_ID;
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = \`
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; }
        .edge {
          position: fixed; inset: 0; pointer-events: none;
          transition: opacity 220ms ease; opacity: 0;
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
        .pill {
          position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
          display: none; align-items: center; gap: 10px;
          padding: 7px 10px 7px 13px; border-radius: 999px;
          background: rgba(15, 23, 42, 0.92); color: #f8fafc;
          box-shadow: 0 10px 28px rgba(15, 23, 42, 0.34), inset 0 0 0 1px rgba(255, 255, 255, 0.12);
          backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
          font-size: 12.5px; font-weight: 500; line-height: 1;
          pointer-events: auto; user-select: none;
        }
        .pill[data-visible="true"] { display: inline-flex; }
        .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
        .dot[data-kind="agent"] { background: #f2581b; box-shadow: 0 0 8px rgba(242, 88, 27, 0.85); }
        .dot[data-kind="you"] { background: #38bdf8; }
        .dot[data-kind="asks"] { background: #f59e0b; }
        .text { max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        button {
          all: unset; cursor: pointer; font-size: 12px; font-weight: 500;
          padding: 5px 10px; border-radius: 999px; line-height: 1;
          transition: background 140ms ease;
        }
        .btn-primary { background: #f2581b; color: #fff; }
        .btn-primary:hover { background: #ea580c; }
        .btn-ghost { background: rgba(255, 255, 255, 0.14); color: #f8fafc; }
        .btn-ghost:hover { background: rgba(255, 255, 255, 0.22); }
      \`;
      const edge = document.createElement('div');
      edge.className = 'edge';
      const pill = document.createElement('div');
      pill.className = 'pill';
      shadow.append(style, edge, pill);
      (document.documentElement || document.body)?.appendChild(host);
      return shadow;
    }

    function sendAction(action) {
      try {
        const fn = window[${JSON.stringify(OVERLAY_ACTION_BINDING)}];
        if (typeof fn === 'function') fn(action);
      } catch {}
    }

    function render(state) {
      current = state || current;
      const shadow = ensureRoot();
      const edge = shadow.querySelector('.edge');
      const pill = shadow.querySelector('.pill');
      if (!edge || !pill) return;
      edge.setAttribute('data-kind', current.kind);
      pill.textContent = '';
      if (current.kind === 'idle') {
        pill.setAttribute('data-visible', 'false');
        return;
      }
      pill.setAttribute('data-visible', 'true');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.setAttribute('data-kind', current.kind);
      const text = document.createElement('span');
      text.className = 'text';
      if (current.kind === 'agent') {
        text.textContent = current.agentName + ' is using this tab';
        const btn = document.createElement('button');
        btn.className = 'btn-ghost';
        btn.textContent = 'Take over';
        btn.addEventListener('click', (ev) => { ev.stopPropagation(); sendAction('takeOver'); });
        pill.append(dot, text, btn);
      } else if (current.kind === 'you') {
        text.textContent = 'You took over · ' + current.agentName + ' is waiting';
        const btn = document.createElement('button');
        btn.className = 'btn-primary';
        btn.textContent = 'Hand back';
        btn.addEventListener('click', (ev) => { ev.stopPropagation(); sendAction('handBack'); });
        pill.append(dot, text, btn);
      } else if (current.kind === 'asks') {
        text.textContent = current.reason || (current.agentName + ' needs your help');
        const done = document.createElement('button');
        done.className = 'btn-primary';
        done.textContent = 'Done';
        done.addEventListener('click', (ev) => { ev.stopPropagation(); sendAction('handBack'); });
        pill.append(dot, text, done);
      }
    }

    function onTrustedInput(ev) {
      if (!ev.isTrusted || current.kind !== 'agent' || !current.autoTakeOver) return;
      const host = document.getElementById(HOST_ID);
      if (host && ev.target === host) return;
      const now = Date.now();
      if (now - lastInteract < 250) return;
      lastInteract = now;
      try {
        const fn = window[${JSON.stringify(OVERLAY_INTERACT_BINDING)}];
        if (typeof fn === 'function') fn('interact');
      } catch {}
    }

    window.addEventListener('pointerdown', onTrustedInput, true);
    window.addEventListener('keydown', onTrustedInput, true);
    window.__kettuExtOverlayUpdate = render;
    return true;
  })()`
}

export function buildOverlayUpdateScript(state: OverlayState): string {
  return `window.__kettuExtOverlayUpdate && window.__kettuExtOverlayUpdate(${JSON.stringify(state)})`
}
