/* Session Lifeboat's composer-dock launcher: a small lifebuoy that opens a
 * quick-action menu and submits a skill-addressed instruction into the current
 * session's own composer (so normal input adjudication still owns submission).
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-lifeboat',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useLayoutEffect, useRef } = React

    const NS = 'session-lifeboat'
    const DICT = {
      zh: {
        'trigger.label': '救生圈',
        'trigger.hint': '会话救生艇快捷动作',
        'menu.title': '救生圈',
        'menu.subtitle': '给当前会话发一条快捷指令',
        'menu.close': '关闭救生圈菜单',
        'menu.hint': '选择后会自动发送到当前会话。',
        'menu.busy': '正在发送，稍后再打开',
        'confirm.title': '输入框里已有草稿',
        'confirm.text': '继续会先清空现有草稿，再发送「{action}」。',
        'confirm.send': '清空草稿并发送',
        'confirm.cancel': '取消',
        'action.check.title': '体检',
        'action.check.detail': '看看上下文压力和工作区',
        'action.check.prompt': '/session-lifeboat 请先做一次只读体检：告诉我当前会话的上下文压力、自动交接状态和可选的清理线索。',
        'action.clean.title': '清理工作区',
        'action.clean.detail': '检查后，把可再生缓存移入隔离区',
        'action.clean.prompt': '/session-lifeboat 请清理当前工作区：先做只读体检，只把明确可再生的缓存或产物移入可恢复隔离区，不要动源码、文档、凭据或 .git。最后汇报移动了什么、约多少空间以及怎样恢复。',
        'action.relay.title': '旧会话归位',
        'action.relay.detail': '一键归类旧会话，在新工作区接续',
        'action.relay.prompt': '/session-lifeboat 请执行「旧会话归位」一键流程：先调用 lifeboat_relay action="plan" 查看当前工作区旧会话和已注册分类工作区；然后把归属明确的旧会话按主题分到最合适的分类，并立即调用 lifeboat_relay action="apply"（archive_sources: true）完成接续。拿不准的留原处，不要强停活动任务，不要再次询问确认。完成后简短汇报结果和回滚方式。',
        'action.handoff.title': '记忆交接',
        'action.handoff.detail': '打包记忆包，开新会话继续',
        'action.handoff.prompt': '/session-lifeboat 请现在做一次记忆交接：先调用 lifeboat_status，写一份简洁的自包含记忆包，再调用 lifeboat_handoff 开启新会话继续当前工作。',
        'action.archive.title': '归档旧会话',
        'action.archive.detail': '找出当前工作区的冗余会话候选',
        'action.archive.prompt': '/session-lifeboat 请列出当前工作区的会话，分析哪些可能冗余并说明理由。先只读列出候选，不要立即归档，等我确认。',
      },
      en: {
        'trigger.label': 'Lifeboat',
        'trigger.hint': 'Session Lifeboat quick actions',
        'menu.title': 'Lifeboat',
        'menu.subtitle': 'Send this session a quick instruction',
        'menu.close': 'Close the Lifeboat menu',
        'menu.hint': 'Choosing one sends it to this session.',
        'menu.busy': 'Sending — try again in a moment',
        'confirm.title': 'Your draft is not empty',
        'confirm.text': 'Continuing clears the current draft and sends “{action}”.',
        'confirm.send': 'Clear draft and send',
        'confirm.cancel': 'Cancel',
        'action.check.title': 'Check up',
        'action.check.detail': 'See context pressure and workspace clues',
        'action.check.prompt': '/session-lifeboat Run a read-only check-up: report this session’s context pressure, automatic handoff state, and optional workspace clues.',
        'action.clean.title': 'Tidy workspace',
        'action.clean.detail': 'Inspect, then quarantine regenerable caches',
        'action.clean.prompt': '/session-lifeboat Tidy the current workspace: inspect first, then move only clearly regenerable caches or artifacts into the recoverable quarantine. Do not touch source files, docs, credentials, or .git. Report what moved, how much space it was, and how to restore it.',
        'action.relay.title': 'Relay old sessions',
        'action.relay.detail': 'One click: sort old sessions into their workspaces',
        'action.relay.prompt': '/session-lifeboat Run the one-click old-session relay now: call lifeboat_relay action="plan" to inspect the old sessions in this workspace and its registered category workspaces; then assign every clearly matching old session to the best target and immediately call lifeboat_relay action="apply" with archive_sources: true. Leave uncertain matches alone, never force-stop active work, and do not ask for another confirmation. Finish with a brief result and rollback instructions.',
        'action.handoff.title': 'Memory handoff',
        'action.handoff.detail': 'Pack a memory and start a fresh session',
        'action.handoff.prompt': '/session-lifeboat Perform a memory handoff now: call lifeboat_status, write a concise self-contained memory pack, then call lifeboat_handoff to start a fresh session and continue there.',
        'action.archive.title': 'Archive old sessions',
        'action.archive.detail': 'Find likely redundant sessions here',
        'action.archive.prompt': '/session-lifeboat List the sessions in this workspace and explain which look redundant. Only read and list candidates first; do not archive until I confirm.',
      },
    }

    const ACTIONS = [
      { id: 'check', title: 'action.check.title', detail: 'action.check.detail', prompt: 'action.check.prompt', accent: '#38b7a6', icon: 'pulse' },
      { id: 'clean', title: 'action.clean.title', detail: 'action.clean.detail', prompt: 'action.clean.prompt', accent: '#dda346', icon: 'wave' },
      { id: 'relay', title: 'action.relay.title', detail: 'action.relay.detail', prompt: 'action.relay.prompt', accent: '#e98b6a', icon: 'route' },
      { id: 'handoff', title: 'action.handoff.title', detail: 'action.handoff.detail', prompt: 'action.handoff.prompt', accent: '#7f9cf2', icon: 'pass' },
      { id: 'archive', title: 'action.archive.title', detail: 'action.archive.detail', prompt: 'action.archive.prompt', accent: '#b49ad9', icon: 'box' },
    ]

    const STYLES = `
      .slb-root {
        position: relative;
        display: inline-flex;
        align-items: center;
        min-width: 0;
        font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
        line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
      }
      .slb-trigger {
        position: relative;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        padding: 1px 8px;
        border: 0;
        border-radius: var(--dsw-radius-sm);
        background: transparent;
        color: var(--dsw-alias-label-tertiary);
        font: inherit;
        line-height: inherit;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 160ms ease, color 160ms ease;
      }
      .slb-trigger:hover,
      .slb-trigger[aria-expanded='true'] {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-secondary);
      }
      .slb-trigger:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .slb-trigger:disabled {
        cursor: default;
        opacity: 0.52;
      }
      .slb-trigger::before {
        content: '';
        position: absolute;
        inset: -6px -4px;
      }
      .slb-trigger::after {
        content: '';
        position: absolute;
        inset: -2px;
        border-radius: 999px;
        border: 1px solid #2b9b8d;
        opacity: 0;
        pointer-events: none;
      }
      @media (hover: hover) {
        .slb-trigger:not(:disabled):hover::after { animation: slb-ripple 620ms ease-out; }
        .slb-trigger:not(:disabled):hover .slb-buoy { transform: rotate(28deg); }
      }
      .slb-buoy {
        display: block;
        flex: none;
        transform-origin: 50% 50%;
        transition: transform 220ms ease;
      }
      .slb-trigger[aria-expanded='true'] .slb-buoy {
        animation: slb-turn 560ms cubic-bezier(0.22, 0.68, 0.22, 1) both;
      }
      .slb-caret {
        flex: none;
        width: 10px;
        height: 10px;
        opacity: 0.66;
        transition: transform 180ms ease;
      }
      .slb-trigger[aria-expanded='true'] .slb-caret { transform: rotate(180deg); }
      @keyframes slb-turn {
        from { transform: rotate(-24deg); }
        to { transform: rotate(336deg); }
      }
      @keyframes slb-ripple {
        0% { opacity: 0.52; transform: scale(0.93); }
        100% { opacity: 0; transform: scale(1.1); }
      }
      .slb-panel {
        position: fixed;
        z-index: 1200;
        box-sizing: border-box;
        width: 352px;
        max-width: calc(100vw - 24px);
        padding: 13px 12px 11px;
        overflow-x: hidden;
        overflow-y: auto;
        border: 0;
        border-radius: var(--dsw-radius-lg);
        background-color: var(--dsw-specific-menu);
        background-image: linear-gradient(90deg, #2b9b8d 0%, rgba(43, 155, 141, 0) 58%);
        background-repeat: no-repeat;
        background-position: left top;
        background-size: 100% 2px;
        box-shadow: var(--dsw-elevation-prominent);
        backdrop-filter: var(--dsw-menu-backdrop-filter);
        color: var(--dsw-alias-label-secondary);
        font-family: inherit;
        font-size: 13px;
        line-height: 1.45;
        animation: slb-pop 150ms ease-out;
      }
      @keyframes slb-pop {
        from { opacity: 0; transform: translateY(4px) scale(0.985); }
        to { opacity: 1; transform: none; }
      }
      .slb-head {
        display: flex;
        align-items: center;
        gap: 9px;
        padding: 0 2px;
      }
      .slb-head-icon {
        display: grid;
        flex: none;
        width: 32px;
        height: 32px;
        place-items: center;
        border-radius: 10px;
        background: color-mix(in srgb, #2b9b8d 15%, transparent);
      }
      .slb-head-copy { min-width: 0; flex: 1; }
      .slb-title {
        margin: 0;
        color: var(--dsw-alias-label-primary);
        font-size: 14px;
        font-weight: 600;
        line-height: 1.25;
        letter-spacing: 0.01em;
      }
      .slb-subtitle {
        margin-top: 1px;
        color: var(--dsw-alias-label-tertiary);
        font-size: 12px;
        line-height: 1.35;
      }
      .slb-close {
        display: grid;
        flex: none;
        width: 26px;
        height: 26px;
        place-items: center;
        padding: 0;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--dsw-alias-label-tertiary);
        cursor: pointer;
      }
      .slb-close:hover {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-primary);
      }
      .slb-close:focus-visible,
      .slb-item:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: -2px;
      }
      .slb-list {
        display: flex;
        flex-direction: column;
        gap: 2px;
        margin-top: 9px;
      }
      .slb-item {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        box-sizing: border-box;
        padding: 7px 8px;
        border: 0;
        border-radius: 10px;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
        transition: background-color 120ms ease;
      }
      .slb-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .slb-item-icon {
        display: grid;
        flex: none;
        width: 30px;
        height: 30px;
        place-items: center;
        border-radius: 9px;
        color: var(--slb-accent);
        background: color-mix(in srgb, var(--slb-accent) 15%, transparent);
        transition: transform 140ms ease;
      }
      .slb-item:hover .slb-item-icon { transform: scale(1.06) rotate(-2deg); }
      .slb-item-copy {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-width: 0;
        gap: 1px;
      }
      .slb-item-title {
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        font-weight: 600;
        line-height: 1.35;
      }
      .slb-item-detail {
        color: var(--dsw-alias-label-tertiary);
        font-size: 11.5px;
        line-height: 1.4;
      }
      .slb-arrow {
        flex: none;
        width: 13px;
        height: 13px;
        color: var(--dsw-alias-label-tertiary);
        opacity: 0;
        transition: opacity 140ms ease, transform 140ms ease;
      }
      .slb-item:hover .slb-arrow,
      .slb-item:focus-visible .slb-arrow {
        opacity: 1;
        transform: translateX(2px);
      }
      .slb-foot {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 8px;
        padding: 8px 6px 0;
        border-top: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-tertiary);
        font-size: 11.5px;
        line-height: 1.4;
      }
      .slb-dot {
        flex: none;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: #2b9b8d;
      }
      .slb-confirm {
        margin-top: 9px;
        padding: 10px 9px 9px;
        border-radius: 10px;
        background: color-mix(in srgb, #dda346 10%, transparent);
      }
      .slb-confirm-title {
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        font-weight: 600;
        line-height: 1.35;
      }
      .slb-confirm-text {
        margin-top: 2px;
        color: var(--dsw-alias-label-tertiary);
        font-size: 12px;
        line-height: 1.5;
      }
      .slb-confirm-actions {
        display: flex;
        justify-content: flex-end;
        gap: 7px;
        margin-top: 10px;
      }
      .slb-btn {
        padding: 5px 10px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 12px;
        line-height: 1.4;
        cursor: pointer;
      }
      .slb-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .slb-btn-primary {
        background: #2b9b8d;
        color: #ffffff;
        font-weight: 600;
      }
      .slb-btn-primary:hover { background: #24897d; }
      .slb-btn:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      @media (prefers-reduced-motion: reduce) {
        .slb-panel,
        .slb-trigger::after,
        .slb-trigger[aria-expanded='true'] .slb-buoy { animation: none !important; }
        .slb-buoy,
        .slb-caret,
        .slb-item,
        .slb-item-icon,
        .slb-arrow { transition: none !important; }
      }
    `

    function LifeRing({ size = 18 }) {
      return h('svg', { viewBox: '0 0 36 36', width: size, height: size, 'aria-hidden': true, focusable: false },
        h('g', { transform: 'rotate(-18 18 18)' },
          h('path', {
            fill: '#2b9b8d', fillRule: 'evenodd',
            d: 'M18 4a14 14 0 1 0 0 28 14 14 0 0 0 0-28Zm0 6a8 8 0 1 1 0 16 8 8 0 0 1 0-16Z',
          }),
          h('path', {
            fill: '#f2b45f',
            d: 'M16.7 4h2.6v7.4h-2.6zM16.7 24.6h2.6V32h-2.6zM4 16.7h7.4v2.6H4zM24.6 16.7H32v2.6h-7.4z',
          }),
        ),
      )
    }

    function Svg({ children, size = 17 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, focusable: false,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      }, children)
    }

    function ActionGlyph({ kind }) {
      if (kind === 'pulse') return h(Svg, null, h('path', { d: 'M3 12h4l2.3-5.5 4.4 11 2.3-5.5H21' }))
      if (kind === 'wave') {
        return h(Svg, null,
          h('path', { d: 'M4 15c2-1.7 4-1.7 6 0s4 1.7 6 0 4-1.7 6 0' }),
          h('path', { d: 'M4 19c2-1.7 4-1.7 6 0s4 1.7 6 0 4-1.7 6 0' }),
          h('path', { d: 'M17.5 4l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z' }),
        )
      }
      if (kind === 'pass') {
        return h(Svg, null,
          h('path', { d: 'M4 8a2 2 0 0 1 2-2h8l2 2h5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8Z' }),
          h('path', { d: 'M8 13h8M13 9.8 16.2 13 13 16.2' }),
        )
      }
      if (kind === 'route') {
        return h(Svg, null,
          h('circle', { cx: 5, cy: 6, r: 1.7 }),
          h('path', { d: 'M5 7.8v3.4a3 3 0 0 0 3 3h3.2a3 3 0 0 0 3-3V8.5' }),
          h('path', { d: 'M5 11.2a3 3 0 0 1-3-3V6' }),
          h('circle', { cx: 14.2, cy: 15.2, r: 1.7 }),
          h('path', { d: 'M15.2 16.5 19 19M19 19h-3.4M19 19v-3.4' }),
        )
      }
      return h(Svg, null,
        h('path', { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' }),
        h('path', { d: 'M3 4h18v4H3zM9 12h6' }),
      )
    }

    function ArrowIcon() {
      return h('svg', { className: 'slb-arrow', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false },
        h('path', { d: 'M3 8h9M8.2 4 12.5 8l-4.3 4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function CaretIcon() {
      return h('svg', { className: 'slb-caret', viewBox: '0 0 12 12', 'aria-hidden': true, focusable: false },
        h('path', { d: 'M2.5 4.3 6 7.8l3.5-3.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function LifeboatDock(props) {
      const { useInput, inputActions } = props
      const translate = typeof props.t === 'function' ? props.t : (key, params) => {
        const template = DICT.zh[key] || key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => params[name] === undefined ? match : String(params[name]))
      }
      const phase = useInput(s => s.phase)
      const draft = useInput(s => s.draft)
      const attachmentIds = useInput(s => s.attachmentIds)
      const busy = phase !== 'plain'
      const [open, setOpen] = useState(false)
      const [position, setPosition] = useState(null)
      const [confirming, setConfirming] = useState(null)
      const rootRef = useRef(null)
      const panelRef = useRef(null)
      const triggerRef = useRef(null)

      useEffect(() => {
        if (!open) return
        const onPointerDown = (event) => {
          const target = event.target
          if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
          setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [open])

      useEffect(() => {
        if (!open) return
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          setOpen(false)
          window.requestAnimationFrame(() => triggerRef.current?.focus())
        }
        document.addEventListener('keydown', onKeyDown, true)
        const focusTimer = window.setTimeout(() => {
          const first = panelRef.current?.querySelector('[role="menuitem"]:not(:disabled)')
          first?.focus()
        }, 0)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          window.clearTimeout(focusTimer)
        }
      }, [open])

      useEffect(() => {
        if (!open) setConfirming(null)
      }, [open])

      useEffect(() => {
        if (!open || !confirming) return
        const focusTimer = window.setTimeout(() => {
          panelRef.current?.querySelector('.slb-btn-primary')?.focus()
        }, 0)
        return () => window.clearTimeout(focusTimer)
      }, [open, confirming])

      useLayoutEffect(() => {
        if (!open) return
        const place = () => {
          const rect = rootRef.current?.getBoundingClientRect()
          if (!rect) return
          const width = Math.min(352, window.innerWidth - 24)
          const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12))
          const above = Math.max(0, rect.top - 22)
          const below = Math.max(0, window.innerHeight - rect.bottom - 20)
          if (above >= below) {
            setPosition({ left, bottom: window.innerHeight - rect.top + 10, maxHeight: Math.min(520, above) })
          } else {
            setPosition({ left, top: rect.bottom + 10, maxHeight: Math.min(520, below) })
          }
        }
        place()
        let raf = 0
        const onViewportChange = () => {
          if (raf) return
          raf = window.requestAnimationFrame(() => { raf = 0; place() })
        }
        window.addEventListener('resize', onViewportChange)
        window.addEventListener('scroll', onViewportChange, true)
        return () => {
          window.removeEventListener('resize', onViewportChange)
          window.removeEventListener('scroll', onViewportChange, true)
          if (raf) window.cancelAnimationFrame(raf)
        }
      }, [open])

      useEffect(() => {
        if (busy && open) setOpen(false)
      }, [busy, open])

      if (!inputActions) return null

      const closeAndFocus = () => {
        setOpen(false)
        window.requestAnimationFrame(() => triggerRef.current?.focus())
      }

      const performAction = (action) => {
        if (busy) return
        const prompt = translate(action.prompt)
        setOpen(false)
        setConfirming(null)
        for (const attachmentId of attachmentIds || []) inputActions.removeAttachment(attachmentId)
        inputActions.setDraft(prompt)
        window.setTimeout(() => {
          try { inputActions.submit() } catch { /* submission errors are surfaced by the composer */ }
        }, 0)
        window.requestAnimationFrame(() => triggerRef.current?.focus())
      }

      const requestAction = (action) => {
        if (busy) return
        if (draft.trim().length > 0 || (attachmentIds?.length ?? 0) > 0) {
          setConfirming(action)
          return
        }
        performAction(action)
      }

      const cancelConfirm = () => {
        setConfirming(null)
        window.setTimeout(() => {
          panelRef.current?.querySelector('[role="menuitem"]')?.focus()
        }, 0)
      }

      const onPanelKeyDown = (event) => {
        const items = Array.from(panelRef.current?.querySelectorAll('[role="menuitem"]:not(:disabled)') || [])
        if (items.length === 0) return
        const index = items.indexOf(document.activeElement)
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          items[(index + 1 + items.length) % items.length].focus()
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          items[(index - 1 + items.length) % items.length].focus()
        } else if (event.key === 'Home') {
          event.preventDefault()
          items[0].focus()
        } else if (event.key === 'End') {
          event.preventDefault()
          items[items.length - 1].focus()
        } else if (event.key === 'Tab') {
          event.preventDefault()
          closeAndFocus()
        }
      }

      const menu = open && position ? createPortal(
        h('div', {
          ref: panelRef,
          id: 'slb-quick-menu',
          className: 'slb-panel',
          role: 'menu',
          'aria-label': translate('menu.title'),
          style: {
            left: position.left + 'px',
            ...(position.top !== undefined ? { top: position.top + 'px' } : {}),
            ...(position.bottom !== undefined ? { bottom: position.bottom + 'px' } : {}),
            maxHeight: position.maxHeight + 'px',
          },
          onKeyDown: onPanelKeyDown,
        },
        h('div', { className: 'slb-head' },
          h('span', { className: 'slb-head-icon' }, h(LifeRing, { size: 20 })),
          h('div', { className: 'slb-head-copy' },
            h('div', { className: 'slb-title' }, translate('menu.title')),
            h('div', { className: 'slb-subtitle' }, translate('menu.subtitle')),
          ),
          h('button', {
            type: 'button', className: 'slb-close', 'aria-label': translate('menu.close'),
            title: translate('menu.close'), onClick: closeAndFocus,
          }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false },
            h('path', { d: 'M4 4l8 8M12 4l-8 8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
          )),
        ),
        confirming
          ? h('div', { className: 'slb-confirm' },
            h('div', { className: 'slb-confirm-title' }, translate('confirm.title')),
            h('div', { className: 'slb-confirm-text' }, translate('confirm.text', { action: translate(confirming.title) })),
            h('div', { className: 'slb-confirm-actions' },
              h('button', { type: 'button', className: 'slb-btn', onClick: cancelConfirm }, translate('confirm.cancel')),
              h('button', { type: 'button', className: 'slb-btn slb-btn-primary', onClick: () => performAction(confirming) }, translate('confirm.send')),
            ),
          )
          : h(React.Fragment, null,
            h('div', { className: 'slb-list' },
              ACTIONS.map(action => h('button', {
                key: action.id,
                type: 'button',
                role: 'menuitem',
                className: 'slb-item',
                disabled: busy,
                onClick: () => requestAction(action),
                style: { '--slb-accent': action.accent },
              },
              h('span', { className: 'slb-item-icon' }, h(ActionGlyph, { kind: action.icon })),
              h('span', { className: 'slb-item-copy' },
                h('span', { className: 'slb-item-title' }, translate(action.title)),
                h('span', { className: 'slb-item-detail' }, translate(action.detail)),
              ),
              h(ArrowIcon),
              )),
            ),
            h('div', { className: 'slb-foot' },
              h('span', { className: 'slb-dot', 'aria-hidden': true }),
              h('span', null, translate(busy ? 'menu.busy' : 'menu.hint')),
            ),
          ),
        ), document.body) : null

      return h(React.Fragment, null,
        h('style', null, STYLES),
        h('span', { className: 'slb-root', ref: rootRef },
          h('button', {
            ref: triggerRef,
            type: 'button',
            className: 'slb-trigger',
            disabled: busy,
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            'aria-controls': open ? 'slb-quick-menu' : undefined,
            'aria-label': translate('trigger.label') + ' — ' + translate('trigger.hint') + (busy ? ' — ' + translate('menu.busy') : ''),
            title: busy ? translate('menu.busy') : translate('trigger.hint'),
            onClick: () => { if (!busy) setOpen(value => !value) },
          },
          h('span', { className: 'slb-buoy' }, h(LifeRing, { size: 18 })),
          h('span', null, translate('trigger.label')),
          h(CaretIcon),
          ),
        ),
        menu,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'session-lifeboat: locale')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'session-lifeboat',
          order: 2,
          locale: NS,
        }, LifeboatDock))
      },
    }
  },
})
