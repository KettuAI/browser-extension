// 1:1 Kettu Extension Popup controller supporting all 4 live states (Ready, Agent Acting,
// User Took Over / Asks, and Disconnected Diagnostics) in English and Simplified Chinese.

import type {
  ExtActionFeedback,
  PopupRequest,
  PopupSnapshot,
  ServiceWorkerPushMessage,
} from '../shared/protocol'
import { resolveTabControlState } from '../shared/tab-control'
import { normalizeVersionLabel, shouldShowExtensionUpdate } from '../shared/update-notice'

const isZh = (chrome.i18n?.getUILanguage?.() || navigator.language || '').toLowerCase().startsWith('zh')

const copy = isZh
  ? {
      connected: '已连接',
      debugging: '调试已挂载',
      youTookOver: '你接管了',
      asksYou: '需要你操作',
      disconnected: '未连接',
      connecting: '连接中…',
      shareTab: '共享此标签给 Kettu',
      sharingTab: '正在共享…',
      revokingTab: '正在收回…',
      sharedTab: '已共享给当前会话（点击收回）',
      pendingSharedTab: '已暂存共享 · 等待绑定会话（点击收回）',
      pendingShareHint: '回到 Kettu 打开或新建普通会话后，将自动关联此标签。',
      inKettuGroup: '已属于 Kettu 标签组',
      errBotIsolated: '当前为隔离的 Bot 工作会话，请切换到普通对话后再共享。',
      errProtectedPage: '浏览器内部页面无法共享。',
      errTabGone: '该标签页已关闭，无法共享。',
      errShareFailed: '共享失败，请确认 Kettu 桌面端已更新并重试。',
      kettuGroupLabel: 'Kettu 橙色标签组',
      activeTabs: (n: number) => `${n} 个标签活跃`,
      closeAllTabs: '全部关闭',
      closingAllTabs: '正在关闭…',
      agentOperating: (agent: string) => `${agent} 正在操作此标签`,
      lockedHint: '操作期间页面输入已锁定，点击「接管控制」可暂停智能体并接手',
      takeOver: '接管控制',
      detach: '断开调试',
      idleHint: (sec: number) => `空闲 ${sec} 秒后自动断开调试`,
      idleManual: '手动断开调试',
      youWaiting: (agent: string) => `你已接管 · ${agent} 在等`,
      youHint: '智能体已暂停全部输入操作，完成你的操作后点击下方按钮即可无缝继续。',
      handBack: (agent: string) => `交还给 ${agent}`,
      revokeShare: '收回共享',
      offlineTitle: '未检测到运行中的 Kettu 桌面端',
      offlineSub: '启动 Kettu 后扩展会通过本机 Native Messaging 自动重连，不会上传任何浏览数据。',
      openDesktop: '打开 Kettu 桌面应用',
      openKettu: '打开 Kettu',
      viewSession: '查看对话',
      retry: '重试连接',
      renameTitle: '重命名 Profile',
      protectedPage: '浏览器内部页面无法共享',
      updateTitleParts: (ver: string) => ['扩展有新版本 ', ver, ''] as const,
      updateSubParts: (ver: string) => ['当前 ', ver, ' · 离线加载版'] as const,
      updateAction: '在 Kettu 中更新',
    }
  : {
      connected: 'Connected',
      debugging: 'Debugger attached',
      youTookOver: 'You took over',
      asksYou: 'Needs your help',
      disconnected: 'Disconnected',
      connecting: 'Connecting…',
      shareTab: 'Share this tab with Kettu',
      sharingTab: 'Sharing…',
      revokingTab: 'Revoking…',
      sharedTab: 'Shared with Kettu (click to revoke)',
      pendingSharedTab: 'Staged for next chat (click to revoke)',
      pendingShareHint: 'Open or start a regular chat in Kettu to attach this tab automatically.',
      inKettuGroup: 'In Kettu tab group',
      errBotIsolated: 'Isolated Bot sessions cannot use desktop tabs. Switch to a regular chat first.',
      errProtectedPage: 'Browser internal pages cannot be shared.',
      errTabGone: 'That tab is no longer open.',
      errShareFailed: 'Could not share this tab. Please make sure Kettu desktop is up to date.',
      kettuGroupLabel: 'Kettu orange tab group',
      activeTabs: (n: number) => `${n} active ${n === 1 ? 'tab' : 'tabs'}`,
      closeAllTabs: 'Close all',
      closingAllTabs: 'Closing…',
      agentOperating: (agent: string) => `${agent} is using this tab`,
      lockedHint: 'Page input is locked while active. Click Take over to pause and take control.',
      takeOver: 'Take over',
      detach: 'Detach',
      idleHint: (sec: number) => `Auto-detaches after ${sec}s idle`,
      idleManual: 'Manual detach',
      youWaiting: (agent: string) => `You took over · ${agent} is waiting`,
      youHint: 'The agent has paused all input. Finish your step and hand back to continue.',
      handBack: (agent: string) => `Hand back to ${agent}`,
      revokeShare: 'Revoke share',
      offlineTitle: 'Kettu desktop is not running',
      offlineSub: 'Start Kettu desktop and this extension reconnects automatically over local Native Messaging.',
      openDesktop: 'Open Kettu Desktop',
      openKettu: 'Open Kettu',
      viewSession: 'View chat',
      retry: 'Retry',
      renameTitle: 'Rename profile',
      protectedPage: 'Browser internal pages cannot be shared',
      updateTitleParts: (ver: string) => ['Extension ', ver, ' available'] as const,
      updateSubParts: (ver: string) => ['Current ', ver, ' · Unpacked'] as const,
      updateAction: 'Update in Kettu',
    }

function send(req: PopupRequest): Promise<unknown> {
  return chrome.runtime.sendMessage(req)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; text?: string; title?: string },
  ...children: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs?.className) node.className = attrs.className
  if (attrs?.text !== undefined) node.textContent = attrs.text
  if (attrs?.title !== undefined) node.title = attrs.title
  for (const child of children) {
    if (child == null) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function svgIcon(paths: string[], size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.appendChild(p)
  }
  return svg
}

const ICON_GLOBE = [
  'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z',
  'M2 12h20',
  'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z',
]
const ICON_PENCIL = [
  'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z',
  'm15 5 3 3',
]
const ICON_LOCK = [
  'M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z',
  'M7 11V7a5 5 0 0 1 10 0v4',
]
const ICON_SHARE = [
  'M12 3v12',
  'm7 8 5-5 5 5',
  'M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2',
]
const ICON_CHECK = ['M5 13l4 4L19 7']
const ICON_ALERT = [
  'M12 9v4',
  'M12 17h.01',
  'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z',
]

function turnDots(): HTMLElement {
  const grid = el('span', { className: 'turn-dots' })
  for (let i = 0; i < 9; i++) {
    grid.appendChild(document.createElement('i'))
  }
  return grid
}

function shortenUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return raw || 'about:blank'
  }
}

function isShareableUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://')
}

let editingProfile = false
let closingKettuGroup = false
/** 防止快速连点共享/收回按钮，等待桌面端 stateSync 回推或兜底超时后解除。 */
let pendingAction: 'share' | 'revoke' | null = null
let pendingActionTimer: ReturnType<typeof setTimeout> | null = null
/** 记录初始打开弹窗时的反馈序号，只展示用户在本次弹窗中触发后新产生的错误提示。 */
let baselineFeedbackSeq: number | null = null
let activeErrorNotice: string | null = null

function clearPendingAction(): void {
  pendingAction = null
  if (pendingActionTimer !== null) {
    clearTimeout(pendingActionTimer)
    pendingActionTimer = null
  }
}

function formatFeedbackError(fb: ExtActionFeedback): string {
  if (fb.code === 'bot_isolated') return copy.errBotIsolated
  if (fb.code === 'protected_page') return copy.errProtectedPage
  if (fb.code === 'tab_gone') return copy.errTabGone
  return fb.message || copy.errShareFailed
}

function renderHead(badgeText: string, badgeClass: string, dotClass?: string): HTMLElement {
  const img = document.createElement('img')
  img.src = 'icons/32.png'
  img.alt = 'Kettu'
  const brand = el('div', { className: 'pop-brand' }, img, el('span', { text: 'Kettu' }))
  const badge = el('span', { className: `k-badge ${badgeClass}`, title: badgeText })
  if (dotClass) badge.appendChild(el('span', { className: `k-dot ${dotClass}` }))
  badge.appendChild(el('span', { className: 'truncate', text: badgeText }))
  return el('div', { className: 'pop-head' }, brand, badge)
}

function renderFoot(snap: PopupSnapshot, rightLabel: string, onRight: () => void, leftOverride?: string): HTMLElement {
  const left = el('span', { className: 'row-flex', title: snap.profileName })
  left.style.gap = '6px'

  if (leftOverride) {
    left.append(el('span', { className: 'truncate', text: leftOverride }))
  } else if (editingProfile) {
    const input = document.createElement('input')
    input.className = 'profile-input'
    input.value = snap.profileName
    const commit = async () => {
      editingProfile = false
      const next = (await send({ type: 'popup:renameProfile', profileName: input.value })) as PopupSnapshot
      render(next)
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void commit()
      if (e.key === 'Escape') {
        editingProfile = false
        void refresh()
      }
    })
    input.addEventListener('blur', () => void commit())
    left.append(input)
    queueMicrotask(() => input.focus())
  } else {
    left.append(el('span', { className: 'truncate', text: snap.profileName }))
    const editBtn = el('button', { className: 'k-icon-btn', title: copy.renameTitle })
    editBtn.type = 'button'
    editBtn.append(svgIcon(ICON_PENCIL, 12))
    editBtn.addEventListener('click', () => {
      editingProfile = true
      render(snap)
    })
    left.append(editBtn)
  }

  const rightBtn = el('button', { className: 'k-btn k-btn--ghost', text: rightLabel })
  rightBtn.type = 'button'
  rightBtn.addEventListener('click', onRight)
  return el('div', { className: 'pop-foot' }, left, rightBtn)
}

function renderSiteRow(snap: PopupSnapshot, subtitle?: string): HTMLElement {
  const tab = snap.currentTab
  const iconWrap = el('span', { className: 'site-icon' })
  if (tab?.favIconUrl && (tab.favIconUrl.startsWith('http') || tab.favIconUrl.startsWith('data:'))) {
    const img = document.createElement('img')
    img.src = tab.favIconUrl
    img.alt = ''
    iconWrap.append(img)
  } else {
    iconWrap.style.color = 'var(--muted)'
    iconWrap.append(svgIcon(ICON_GLOBE, 14))
  }
  const textBox = el('div')
  textBox.style.flex = '1'
  textBox.style.minWidth = '0'
  textBox.append(
    el('div', { className: 'pop-title truncate', text: tab?.title || 'Untitled' }),
    el('div', {
      className: subtitle ? 'pop-sub truncate' : 'pop-url mono truncate',
      text: subtitle ?? shortenUrl(tab?.url ?? ''),
    }),
  )
  const row = el('div', { className: 'row-flex' }, iconWrap, textBox)
  row.style.gap = '9px'
  return row
}

function renderKettuGroupRow(snap: PopupSnapshot): HTMLElement {
  const groupRow = el('div', { className: 'row-flex pop-group-row' })
  const groupLeft = el(
    'span',
    { className: 'row-flex pop-group-row__left' },
    el('span', { className: 'k-dot k-dot--fox' }),
    el('span', { className: 'truncate', text: copy.kettuGroupLabel }),
  )
  const groupRight = el(
    'span',
    { className: 'row-flex pop-group-row__right' },
    el('span', { className: 'pop-group-row__count', text: copy.activeTabs(snap.kettuGroupTabCount) }),
  )
  if (snap.kettuGroupClosableCount > 0) {
    const clearBtn = el('button', {
      className: 'k-btn k-btn--ghost pop-group-row__clear',
      text: closingKettuGroup ? copy.closingAllTabs : copy.closeAllTabs,
    })
    clearBtn.type = 'button'
    clearBtn.disabled = closingKettuGroup
    clearBtn.addEventListener('click', () => {
      if (closingKettuGroup) return
      closingKettuGroup = true
      render(snap)
      void send({ type: 'popup:closeKettuGroupTabs' })
        .then((next) => {
          closingKettuGroup = false
          if (next && typeof next === 'object') {
            applySnapshot(next as PopupSnapshot)
          } else {
            void refresh()
          }
        })
        .catch(() => {
          closingKettuGroup = false
          void refresh()
        })
    })
    groupRight.append(clearBtn)
  }
  groupRow.append(groupLeft, groupRight)
  return groupRow
}

function renderUpdateBar(currentVersion: string, latestVersion: string): HTMLElement {
  const latestLabel = `v${normalizeVersionLabel(latestVersion)}`
  const currentLabel = `v${normalizeVersionLabel(currentVersion)}`
  const [titlePrefix, titleVer, titleSuffix] = copy.updateTitleParts(latestLabel)
  const [subPrefix, subVer, subSuffix] = copy.updateSubParts(currentLabel)

  const titleEl = el(
    'span',
    {
      className: 'pop-update-bar__title truncate',
      title: `${titlePrefix}${titleVer}${titleSuffix}`,
    },
    titlePrefix,
    el('span', { className: 'mono', text: titleVer }),
    titleSuffix,
  )
  const subEl = el(
    'span',
    {
      className: 'pop-update-bar__sub truncate',
      title: `${subPrefix}${subVer}${subSuffix}`,
    },
    subPrefix,
    el('span', { className: 'mono', text: subVer }),
    subSuffix,
  )

  const left = el(
    'div',
    { className: 'pop-update-bar__left' },
    el('span', { className: 'k-dot k-dot--update' }),
    el('div', { className: 'pop-update-bar__text' }, titleEl, subEl),
  )

  const updateBtn = el('button', {
    className: 'k-btn k-btn--update',
    text: copy.updateAction,
  })
  updateBtn.type = 'button'
  updateBtn.addEventListener('click', () => {
    updateBtn.disabled = true
    void send({ type: 'popup:openExtensionUpdate' })
      .then((res) => {
        const reply = res as { ok?: boolean } | undefined
        if (reply?.ok) {
          window.close()
          return
        }
        updateBtn.disabled = false
        void refresh()
      })
      .catch(() => {
        updateBtn.disabled = false
        void refresh()
      })
  })

  return el('div', { className: 'pop-update-bar' }, left, updateBtn)
}

function render(snap: PopupSnapshot): void {
  const root = document.getElementById('app')
  if (!root) return
  root.textContent = ''

  const tab = snap.currentTab
  const tabId = tab?.tabId ?? null
  const tabControl = resolveTabControlState(snap.desktop, tabId)
  const agentName = tabControl.agentName || snap.desktop.agentName || 'Agent'
  const sessionTitle = tabControl.sessionTitle ?? snap.desktop.sessionTitle

  // State 4: Disconnected / Kettu desktop not running.
  if (!snap.connected) {
    root.append(
      renderHead(
        snap.connecting ? copy.connecting : copy.disconnected,
        'k-badge--muted',
        'k-dot--off',
      ),
    )
    const body = el('div', { className: 'pop-body' })
    const info = el(
      'div',
      undefined,
      el('div', { className: 'pop-title', text: copy.offlineTitle }),
      el('p', { className: 'pop-sub', text: copy.offlineSub }),
    )
    info.children[1].setAttribute('style', 'margin-top:4px')

    const openBtn = el('button', { className: 'k-btn k-btn--primary', text: copy.openDesktop })
    openBtn.type = 'button'
    openBtn.style.width = '100%'
    openBtn.addEventListener('click', () => {
      void chrome.tabs.create({ url: 'kettu://open' }).catch(() => {})
    })

    const diag = el(
      'div',
      { className: 'pop-diag' },
      el('span', { text: `host: ${snap.hostName}${snap.hostVersion ? ` (v${snap.hostVersion})` : ''}` }),
      el('span', { text: `ipc: ${snap.ipcPath} · offline` }),
      snap.lastError ? el('span', { text: `err: ${snap.lastError}` }) : null,
    )

    body.append(info, openBtn)
    if (snap.kettuGroupClosableCount > 0) {
      body.append(renderKettuGroupRow(snap))
    }
    body.append(diag)
    root.append(
      body,
      renderFoot(
        snap,
        copy.retry,
        () => void send({ type: 'popup:reconnect' }).then((next) => render(next as PopupSnapshot)),
        `Kettu Connector v${snap.extensionVersion}`,
      ),
    )
    return
  }

  // State 2: Agent actively operating this tab.
  if (tabControl.kind === 'agent' && tabId !== null) {
    root.append(renderHead(copy.debugging, 'k-badge--fox'))
    const body = el('div', { className: 'pop-body' })
    const statusBar = el(
      'div',
      { className: 'pop-status-bar pop-status-bar--agent' },
      turnDots(),
      el('span', { className: 'truncate', text: copy.agentOperating(agentName) }),
    )
    const actions = el('div', { className: 'row-flex' })
    actions.style.gap = '8px'

    const takeOverBtn = el('button', { className: 'k-btn k-btn--secondary', text: copy.takeOver })
    takeOverBtn.type = 'button'
    takeOverBtn.style.flex = '1'
    takeOverBtn.addEventListener('click', () => {
      void send({ type: 'popup:takeOver', tabId }).then(() => refresh())
    })

    const detachBtn = el('button', { className: 'k-btn k-btn--danger', text: copy.detach })
    detachBtn.type = 'button'
    detachBtn.style.flex = '1'
    detachBtn.addEventListener('click', () => {
      void send({ type: 'popup:detachTab', tabId }).then(() => refresh())
    })

    actions.append(takeOverBtn, detachBtn)
    body.append(statusBar, renderSiteRow(snap, copy.lockedHint), actions)

    const idleLabel =
      snap.desktop.idleDetachMs && snap.desktop.idleDetachMs > 0
        ? copy.idleHint(Math.round(snap.desktop.idleDetachMs / 1000))
        : copy.idleManual

    root.append(
      body,
      renderFoot(snap, copy.viewSession, () => void send({ type: 'popup:focusKettu' }), idleLabel),
    )
    return
  }

  // State 3: User took over / agent asking user for a step on this tab.
  if ((tabControl.kind === 'you' || tabControl.kind === 'asks') && tabId !== null) {
    const isAsks = tabControl.kind === 'asks'
    root.append(
      renderHead(
        isAsks ? copy.asksYou : copy.youTookOver,
        isAsks ? 'k-badge--asks' : 'k-badge--blue',
      ),
    )
    const body = el('div', { className: 'pop-body' })
    const bar = el(
      'div',
      { className: `pop-status-bar ${isAsks ? 'pop-status-bar--asks' : 'pop-status-bar--you'}` },
      el('span', {
        className: 'truncate',
        text: isAsks ? tabControl.reason || copy.asksYou : copy.youWaiting(agentName),
      }),
    )
    const actions = el('div', { className: 'row-flex' })
    actions.style.gap = '8px'

    const handBackBtn = el('button', {
      className: 'k-btn k-btn--ink',
      text: copy.handBack(agentName),
    })
    handBackBtn.type = 'button'
    handBackBtn.style.flex = '1.2'
    handBackBtn.addEventListener('click', () => {
      void send({ type: 'popup:handBack', tabId }).then(() => refresh())
    })
    actions.append(handBackBtn)

    if (snap.desktop.sharedTabIds.includes(tabId)) {
      const revokeBtn = el('button', { className: 'k-btn k-btn--secondary', text: copy.revokeShare })
      revokeBtn.type = 'button'
      revokeBtn.style.flex = '0.8'
      revokeBtn.addEventListener('click', () => {
        void send({ type: 'popup:revokeTab', tabId }).then(() => refresh())
      })
      actions.append(revokeBtn)
    }

    body.append(bar, el('p', { className: 'pop-sub', text: copy.youHint }), actions)
    root.append(
      body,
      renderFoot(
        snap,
        copy.openKettu,
        () => void send({ type: 'popup:focusKettu' }),
        sessionTitle ? `${snap.profileName} · ${sessionTitle}` : undefined,
      ),
    )
    return
  }

  // State 1: Connected & Ready (one-click share / revoke current tab).
  const sessionSuffix = snap.desktop.sessionTitle ? ` · ${snap.desktop.sessionTitle}` : ''
  root.append(renderHead(`${copy.connected}${sessionSuffix}`, 'k-badge--green', 'k-dot--live'))

  const body = el('div', { className: 'pop-body' })
  if (tab && tabId !== null) {
    const card = el('div', { className: 'pop-page-card' }, renderSiteRow(snap))
    const isShared = snap.desktop.sharedTabIds.includes(tabId)
    const isPendingShare = isShared && snap.desktop.pendingShare === true
    const isOwned = tab.inKettuGroup || snap.desktop.ownedTabIds.includes(tabId)
    const shareable = isShareableUrl(tab.url)

    if (!shareable) {
      const note = el('div', { className: 'pop-protected-note' }, svgIcon(ICON_LOCK, 13), copy.protectedPage)
      card.append(note)
    } else {
      const isBusy = pendingAction !== null
      const btnLabel = isOwned
        ? copy.inKettuGroup
        : isBusy
          ? pendingAction === 'share'
            ? copy.sharingTab
            : copy.revokingTab
          : isPendingShare
            ? copy.pendingSharedTab
            : isShared
              ? copy.sharedTab
              : copy.shareTab
      const actionBtn = el(
        'button',
        {
          className: `k-btn ${isShared || isOwned ? 'k-btn--secondary' : 'k-btn--primary'}`,
        },
        svgIcon(isShared || isOwned ? ICON_CHECK : ICON_SHARE, 14),
        btnLabel,
      )
      actionBtn.type = 'button'
      actionBtn.style.width = '100%'
      actionBtn.disabled = isOwned || isBusy
      if (!isOwned) {
        actionBtn.addEventListener('click', () => {
          if (pendingAction !== null) return
          activeErrorNotice = null
          baselineFeedbackSeq = snap.desktop.actionFeedback?.seq ?? 0
          pendingAction = isShared ? 'revoke' : 'share'
          render(snap)
          const req: PopupRequest = isShared
            ? { type: 'popup:revokeTab', tabId }
            : { type: 'popup:shareTab', tabId }
          // 兜底刷新计时器：兼容旧版桌面端不主动推 stateSync 的情况。
          pendingActionTimer = setTimeout(() => {
            clearPendingAction()
            void refresh()
          }, 1500)
          void send(req)
            .then((res) => {
              const reply = res as { ok?: boolean } | undefined
              if (reply && reply.ok === false) {
                clearPendingAction()
                activeErrorNotice = copy.errShareFailed
                void refresh()
              }
            })
            .catch(() => {
              clearPendingAction()
              activeErrorNotice = copy.errShareFailed
              void refresh()
            })
        })
      }
      card.append(actionBtn)
      if (isPendingShare) {
        card.append(el('p', { className: 'pop-share-hint', text: copy.pendingShareHint }))
      }
      if (activeErrorNotice) {
        card.append(
          el(
            'div',
            { className: 'pop-error-note' },
            svgIcon(ICON_ALERT, 13),
            el('span', { text: activeErrorNotice }),
          ),
        )
      }
    }
    body.append(card)
  }

  body.append(renderKettuGroupRow(snap))

  const extensionUpdate = snap.desktop.extensionUpdate
  const hasStoreUpdateUrl = Boolean(chrome.runtime?.getManifest?.().update_url)
  if (
    extensionUpdate &&
    shouldShowExtensionUpdate(snap.extensionVersion, extensionUpdate, hasStoreUpdateUrl)
  ) {
    body.append(renderUpdateBar(snap.extensionVersion, extensionUpdate.latestVersion))
  }

  root.append(body, renderFoot(snap, copy.openKettu, () => void send({ type: 'popup:focusKettu' })))
}

function applySnapshot(snap: PopupSnapshot): void {
  const fb = snap.desktop.actionFeedback ?? null
  if (baselineFeedbackSeq === null) {
    baselineFeedbackSeq = fb?.seq ?? 0
  } else if (fb && fb.seq > baselineFeedbackSeq) {
    baselineFeedbackSeq = fb.seq
    clearPendingAction()
    activeErrorNotice = fb.kind === 'error' ? formatFeedbackError(fb) : null
  } else if (pendingAction !== null && snap.currentTab) {
    const isNowShared = snap.desktop.sharedTabIds.includes(snap.currentTab.tabId)
    if (
      (pendingAction === 'share' && isNowShared) ||
      (pendingAction === 'revoke' && !isNowShared)
    ) {
      clearPendingAction()
      activeErrorNotice = null
    }
  }
  render(snap)
}

async function refresh(wake = false): Promise<void> {
  const req: PopupRequest = wake ? { type: 'popup:getSnapshot', wake: true } : { type: 'popup:getSnapshot' }
  try {
    const snap = (await send(req)) as PopupSnapshot
    applySnapshot(snap)
  } catch {
    // Service worker starting up; retry once shortly.
    setTimeout(() => {
      void send(req)
        .then((snap) => applySnapshot(snap as PopupSnapshot))
        .catch(() => {})
    }, 250)
  }
}

// 监听 Service Worker 的实时状态推送，确保桌面端完成共享或接管后弹窗立即同步。
chrome.runtime.onMessage.addListener((msg: ServiceWorkerPushMessage) => {
  if (msg && msg.type === 'sw:stateChanged') {
    void refresh()
  }
})

void refresh(true)
