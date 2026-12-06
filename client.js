/**
 * Client half of the session-health bundle.
 *
 * Three contributions, all fed by one read-only snapshot the Host half serves:
 *   - a status dot in every session row (`sidebar.session.row.trailing`);
 *   - row accents painted on the sidebar row's existing paint-inset border;
 *   - a panel (`sidebar.panellist` icon + `main` key) that lists every Session
 *     with its measurements and handoff advice.
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-health',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const NS = 'sessionHealth'
    const PANEL_ID = 'session-health'
    const ROUTE = '/plugin/session-health/snapshot'
    const POLL_MS = 10000
    const DOCK_ID = 'session-health-dispatch'
    const HEADER_ID = 'session-health-header-dispatch'
    const HANDOFF_INSTRUCTION = '按《项目交接单模板》生成交接单'
    const HANDOFF_TEMPLATE_FILE = '项目交接单模板.md'
    const DIAG = `${ROUTE}/diag`
    const DELETE_ROUTE = `${ROUTE}/delete`
    const BUILD = '1.6.0'

    /**
     * The desktop shell exposes no renderer console, so the dispatch path
     * reports into a Host-side ring buffer served at <route>/diag. A failure
     * stays observable instead of vanishing into a warning nobody can read.
     */
    const diag = (stage, detail) => {
      try {
        const query = `stage=${encodeURIComponent(stage)}&detail=${encodeURIComponent(JSON.stringify(detail ?? null))}`
        fetch(`${DIAG}?${query}`, { cache: 'no-store' }).catch(() => {})
      } catch (error) {
        /* diagnostics must never break the UI */
      }
    }

    // Template path the Host half reports, plus the session opener. Both live
    // at factory scope because the palette panel and the composer dock are
    // separate components that share this one module instance.
    let handoffTemplatePath
    let openSessionImpl = null
    const handoffPath = () => handoffTemplatePath
    const openSession = (id) => {
      const target = String(id)
      try {
        if (typeof openSessionImpl !== 'function') {
          diag('open-session-no-impl', { target })
          return false
        }
        const result = openSessionImpl(target)
        if (result && typeof result.then === 'function') {
          result.then(
            () => diag('open-session-ok', { target }),
            (error) => diag('open-session-rejected', { target, message: String((error && error.message) || error) }),
          )
        } else {
          diag('open-session-called', { target })
        }
        return true
      } catch (error) {
        diag('open-session-threw', { target, message: String((error && error.message) || error) })
        return false
      }
    }

    // Panel button → composer trigger signal. One pending dispatch at a time;
    // both components live in the same module instance, so a plain bus is
    // enough (no cross-package messaging involved).
    const dispatchBus = (() => {
      let pending = null
      const listeners = new Set()
      const acks = new Map()
      const emit = () => {
        for (const listener of listeners) {
          try {
            listener()
          } catch (error) {
            /* one bad listener must not break dispatch */
          }
        }
      }
      return {
        request(sessionId) {
          pending = { sessionId: String(sessionId), at: Date.now() }
          emit()
        },
        take(sessionId) {
          if (pending === null || pending.sessionId !== String(sessionId)) return null
          const taken = pending
          pending = null
          return taken
        },
        ack(sessionId) {
          acks.set(String(sessionId), Date.now())
          emit()
        },
        ackedAt(sessionId) {
          return acks.get(String(sessionId)) || 0
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    const DICT = {
      en: {
        panelLabel: 'Session health',
        panelTitle: 'Session health',
        panelHint: 'Amber: prepare a handoff. Red: start a new Session.',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        autoRefresh: 'Refreshes every 10s',
        updatedAt: 'Updated',
        loading: 'Measuring Sessions…',
        failed: 'Could not read the snapshot',
        retry: 'Retry',
        empty: 'No stored Sessions yet.',
        total: 'Total',
        danger: 'Replace',
        warn: 'Handoff soon',
        ok: 'Healthy',
        log: 'log',
        events: 'events',
        pressure: 'context',
        snapshots: 'rewind',
        reasonLog: 'Log file is {size}',
        reasonEvents: '{count} recorded events',
        reasonPressure: 'Prompt is {percent} of the context window',
        reasonSnapshots: '{count} rewind snapshots',
        badgeWarn: 'Handoff soon',
        badgeDanger: 'Start a new Session',
        thresholds: 'Thresholds: {warn} MB / {danger} MB · {warnEvents} / {dangerEvents} events · {warnSnapshots} / {dangerSnapshots} rewind snapshots · {warnPct}% / {dangerPct}% context',
        noLive: 'not loaded',
        dispatch: 'Project handoff',
        dispatchHint: 'Opens the Session and fills the composer with the bundled handoff template',
        dispatchReady: 'Handoff draft ready: reference plus instruction inserted, review and send.',
        dispatchMissing: 'Bundled handoff template is unavailable on this install.',
        dispatchSent: 'Draft ready',
        dispatchFailed: 'Open the Session manually',
        archivedHidden: '{count} archived Sessions are hidden',
        showArchived: 'Show archived',
        hideArchived: 'Hide archived',
        archivedTag: 'Archived',
        archivedChip: 'Archived',
        blankTag: 'Empty',
        blankChip: 'Empty',
        blankHint: 'A draft Session that never received a message; there is nothing to open',
        showBlank: 'Show empty',
        hideBlank: 'Hide empty',
        openBlankHint: 'An empty draft has no content; opening it starts a new blank Session',
        untitled: 'Untitled',
        untitledHint: 'This Session has no title to show (usually an empty Session that never received a message). The suffix is the last 8 characters of its ID so you can match it against the sidebar.',
        open: 'Open',
        openHint: 'Open this Session',
        openArchivedHint: 'Un-archive this Session in the sidebar before opening it',
        remove: 'Delete',
        removeHint: 'Delete this Session’s log, rewind snapshots and projection cache',
        removeConfirm: 'Delete permanently?',
        removeDetail: 'Removes the log, {snapshots} rewind snapshots and the projection cache. This cannot be undone.',
        removeCancel: 'Cancel',
        removeConfirmYes: 'Delete now',
        removeWorking: 'Deleting…',
        removeDone: 'Deleted {size}',
        removeFailed: 'Delete failed: {message}',
        removeLive: 'This Session is still open in the window. Close it first, or force the delete.',
        removeForce: 'Force delete',
        removeLiveDone: 'Deleted, but the open window may write the log back when you send a message.',
      },
      zh: {
        panelLabel: '会话健康',
        panelTitle: '会话健康',
        panelHint: '黄色＝准备交接，红色＝该换新会话',
        refresh: '刷新',
        refreshing: '刷新中…',
        autoRefresh: '每 10 秒自动刷新',
        updatedAt: '更新于',
        loading: '正在测量会话…',
        failed: '读取快照失败',
        retry: '重试',
        empty: '还没有已存储的会话。',
        total: '共',
        danger: '该换新会话',
        warn: '准备交接',
        ok: '健康',
        log: '日志',
        events: '事件',
        pressure: '上下文',
        snapshots: '快照',
        reasonLog: '日志 {size}',
        reasonEvents: '{count} 条事件',
        reasonPressure: '提示词已占上下文窗口 {percent}',
        reasonSnapshots: '{count} 个快照',
        badgeWarn: '准备交接',
        badgeDanger: '该换新会话',
        thresholds: '阈值：{warn} MB / {danger} MB · {warnEvents} / {dangerEvents} 条事件 · {warnSnapshots} / {dangerSnapshots} 个快照 · {warnPct}% / {dangerPct}% 上下文',
        noLive: '未加载',
        dispatch: '项目交接下发',
        dispatchHint: '打开该会话并在输入框放入插件自带的交接单模板引用',
        dispatchReady: '交接草稿已就绪：已插入文件引用与指令，确认后发送即可。',
        dispatchMissing: '本机安装缺少交接单模板文档。',
        dispatchSent: '草稿已就绪',
        dispatchFailed: '请手动打开会话',
        archivedHidden: '已隐藏 {count} 个已归档会话',
        showArchived: '显示已归档',
        hideArchived: '隐藏已归档',
        archivedTag: '已归档',
        archivedChip: '已归档',
        blankTag: '空会话',
        blankChip: '空会话',
        blankHint: '从未发过消息的空会话，没有内容可进入',
        showBlank: '显示空会话',
        hideBlank: '隐藏空会话',
        openBlankHint: '空会话没有内容，进入会新建空白会话',
        untitled: '未命名',
        untitledHint: '此会话没有可显示的标题（通常是从未发过消息的空会话）；括号内是会话 ID 的后 8 位，便于和侧栏对照。',
        open: '进入',
        openHint: '打开这个会话',
        openArchivedHint: '已归档会话需先在侧栏取消归档才能进入',
        remove: '删除',
        removeHint: '删除该会话的日志、rewind 快照与投影缓存',
        removeConfirm: '确认永久删除？',
        removeDetail: '将删除日志、{snapshots} 个 rewind 快照和投影缓存，无法撤销。',
        removeCancel: '取消',
        removeConfirmYes: '立即删除',
        removeWorking: '删除中…',
        removeDone: '已删除 {size}',
        removeFailed: '删除失败：{message}',
        removeLive: '该会话仍在本窗口打开，请先关闭，或强制删除。',
        removeForce: '强制删除',
        removeLiveDone: '已删除，但窗口内再次发消息可能把日志写回来。',
      },
    }

    const LEVELS = ['danger', 'warn', 'ok']

    const BASE_CSS = `
.dsh-sh-root{box-sizing:border-box;height:100%;overflow:auto;padding:28px 32px 48px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.dsh-sh-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.dsh-sh-title{margin:0;font-size:18px;font-weight:600;letter-spacing:.01em}
.dsh-sh-hint{color:var(--dsw-alias-label-secondary);font-size:12px}
.dsh-sh-counts{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0 0}
.dsh-sh-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:3px 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-sh-chip b{font-weight:600;color:var(--dsw-alias-label-primary)}
.dsh-sh-chip[data-level="danger"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dsh-sh-chip[data-level="warn"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.dsh-sh-chip[data-level="danger"] b,.dsh-sh-chip[data-level="warn"] b{color:inherit}
.dsh-sh-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:20px 0 14px}
.dsh-sh-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:4px 12px;font-size:12px;font-family:inherit;cursor:pointer;transition:background .15s ease}
.dsh-sh-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.dsh-sh-btn:disabled{opacity:.55;cursor:default}
.dsh-sh-meta{color:var(--dsw-alias-label-secondary);font-size:12px}
.dsh-sh-list{display:flex;flex-direction:column;gap:8px;margin-top:4px;width:100%;max-width:980px}
.dsh-sh-card{position:relative;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px 12px 17px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dsh-sh-card::before{content:"";position:absolute;inset-block:0;inset-inline-start:0;width:3px;background:var(--dsw-alias-border-l2)}
.dsh-sh-card[data-level="warn"]::before{background:var(--dsw-alias-state-warn-primary)}
.dsh-sh-card[data-level="danger"]::before{background:var(--dsw-alias-state-error-primary)}
.dsh-sh-card-head{display:flex;align-items:center;gap:8px;min-width:0}
.dsh-sh-dot{width:7px;height:7px;border-radius:999px;flex:none;background:var(--dsw-alias-border-l2)}
.dsh-sh-card[data-level="warn"] .dsh-sh-dot{background:var(--dsw-alias-state-warn-primary)}
.dsh-sh-card[data-level="danger"] .dsh-sh-dot{background:var(--dsw-alias-state-error-primary)}
.dsh-sh-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.dsh-sh-verdict{flex:none;font-size:11px;border-radius:999px;padding:1px 8px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.dsh-sh-card[data-level="warn"] .dsh-sh-verdict{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.dsh-sh-card[data-level="danger"] .dsh-sh-verdict{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dsh-sh-metrics{display:flex;gap:14px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-sh-metrics b{font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsh-sh-reasons{margin:6px 0 0;padding:0;list-style:none;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-sh-reasons li{display:flex;gap:6px;align-items:baseline}
.dsh-sh-reasons li::before{content:"";width:4px;height:4px;border-radius:999px;background:currentColor;flex:none;opacity:.6;transform:translateY(-2px)}
.dsh-sh-meter{margin-top:8px;height:4px;width:180px;max-width:45%;border-radius:999px;background:var(--dsw-alias-border-l1);overflow:hidden}
.dsh-sh-meter span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary)}
.dsh-sh-card[data-level="warn"] .dsh-sh-meter span{background:var(--dsw-alias-state-warn-primary)}
.dsh-sh-card[data-level="danger"] .dsh-sh-meter span{background:var(--dsw-alias-state-error-primary)}
.dsh-sh-dispatch{border:none;background:transparent;color:var(--dsw-alias-state-error-primary);font-size:12px;font-family:inherit;cursor:pointer;padding:0 2px;text-decoration:underline;text-underline-offset:3px}
.dsh-sh-dispatch:hover{opacity:.8}
.dsh-sh-build{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary);opacity:.7;font-family:var(--ds-font-family-code,monospace)}
.dsh-sh-open{margin-left:auto;flex:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:1px 10px;font-size:11px;font-family:inherit;line-height:1.6;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.dsh-sh-open:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.dsh-sh-open:disabled{opacity:.5;cursor:default}
.dsh-sh-open + .dsh-sh-remove{margin-left:6px}
.dsh-sh-remove{flex:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:1px 9px;font-size:11px;font-family:inherit;line-height:1.6;cursor:pointer;transition:color .15s ease,border-color .15s ease,background .15s ease}
.dsh-sh-remove:hover{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.dsh-sh-remove:disabled{opacity:.5;cursor:default}
.dsh-sh-confirm{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;padding:8px 10px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}
.dsh-sh-confirm[data-kind="done"]{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
.dsh-sh-confirm-text{font-size:12px;color:var(--dsw-alias-label-primary)}
.dsh-sh-confirm-detail{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-sh-danger-btn{border:1px solid var(--dsw-alias-state-error-primary);background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base);border-radius:6px;padding:2px 10px;font-size:12px;font-family:inherit;cursor:pointer}
.dsh-sh-danger-btn:disabled{opacity:.6;cursor:default}
.dsh-sh-header-dispatch{border:1px solid var(--dsw-alias-state-error-primary);background:transparent;color:var(--dsw-alias-state-error-primary);border-radius:6px;padding:2px 10px;font-size:12px;font-family:inherit;line-height:1.4;cursor:pointer;white-space:nowrap;transition:background .15s ease}
.dsh-sh-header-dispatch:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.dsh-sh-header-dispatch:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary);outline-offset:2px}
.dsh-sh-path{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-secondary);opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-sh-error{margin-top:14px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:10px;padding:10px 12px;font-size:12px;color:var(--dsw-alias-state-error-primary)}
.dsh-sh-empty{margin-top:18px;color:var(--dsw-alias-label-secondary);font-size:13px}
.dsh-sh-badge{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}
.dsh-sh-badge-dot{width:7px;height:7px;border-radius:999px;background:currentColor;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 20%,transparent)}
.dsh-sh-id{font-family:var(--ds-font-family-code,monospace);font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary);opacity:.8}
.dsh-sh-archived{flex:none;font-size:11px;border-radius:999px;padding:1px 8px;border:1px dashed var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.dsh-sh-card[data-archived="true"]{opacity:.78}
.dsh-sh-card[data-archived="true"]::before{background:var(--dsw-alias-border-l3);opacity:.7}
.dsh-sh-card[data-archived="true"] .dsh-sh-dot{background:var(--dsw-alias-border-l3)}
.dsh-sh-chip[data-archived="true"]{border-style:dashed}
.dsh-sh-chip[data-blank="true"]{border-style:dotted;opacity:.85}
`

    function formatBytes(value) {
      if (typeof value !== 'number' || !isFinite(value)) return '—'
      const units = ['B', 'KB', 'MB', 'GB']
      let size = value
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${unit === 0 ? size : size.toFixed(size >= 100 ? 0 : 1)} ${units[unit]}`
    }

    function formatCount(value) {
      if (typeof value !== 'number' || !isFinite(value)) return '—'
      return value.toLocaleString('en-US')
    }

    function formatSnapshotCount(row) {
      const text = formatCount(row.snapshotCount)
      return row.snapshotCountCapped ? `${text}+` : text
    }

    function formatPercent(ratio) {
      if (typeof ratio !== 'number' || !isFinite(ratio)) return '—'
      return `${Math.round(ratio * 100)}%`
    }

    function formatTime(ms) {
      if (typeof ms !== 'number' || !isFinite(ms)) return '—'
      const date = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /** Last 8 characters of a Session id, the shortest stable way to tell two untitled rows apart. */
    function shortId(id) {
      const text = String(id ?? '')
      return text.length > 8 ? text.slice(-8) : text
    }

    /** Name a row without inventing one: a title, else the localized untitled label plus its id suffix. */
    function displayNameOf(row, t) {
      if (row.title) return row.title
      return `${t('untitled')} ${shortId(row.id)}`
    }

    function cssAttributeValue(value) {
      return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    }

    function rowCss(data) {
      if (!data || !Array.isArray(data.sessions)) return ''
      const rules = []
      for (const session of data.sessions) {
        if (session.level !== 'warn' && session.level !== 'danger') continue
        const tone =
          session.level === 'danger'
            ? 'var(--dsw-alias-state-error-primary)'
            : 'var(--dsw-alias-state-warn-primary)'
        const attribute = `[data-row-key=${cssAttributeValue(`session:${session.id}`)}]`
        // Repeating the attribute raises specificity above the sidebar's own
        // `.sessionRow` rule, so the accent wins regardless of sheet order.
        const selector = `${attribute}${attribute}`
        rules.push(`${selector}{border-inline-start-color:${tone}}`)
        // The selected row keeps the shell's own highlight: its tint would
        // otherwise outrank `.sessionRow.selected` and erase the selection.
        rules.push(
          `${selector}:not([aria-selected="true"]){background-color:color-mix(in srgb,${tone} 9%,transparent)}`,
        )
        rules.push(`${selector} [class*="_title"]{color:${tone}}`)
      }
      return rules.join('\n')
    }

    /**
     * Composer draft carrying an atomic file reference to the bundled
     * template plus the instruction sentence. Mirrors the reference shape
     * the conversation shell itself builds for picked files.
     */
    function handoffDraft(templatePath) {
      const escaped = /\s/.test(templatePath) ? `"${templatePath}"` : templatePath
      const mention = `@${escaped}`
      const text = `${mention} ${HANDOFF_INSTRUCTION}`
      return {
        text,
        references: [
          {
            source: 'reference',
            ref: mention,
            offset: 0,
            length: mention.length,
            label: HANDOFF_TEMPLATE_FILE,
            appearance: 'file',
            clipboardText: mention,
          },
        ],
      }
    }

    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) =>
        params[key] === undefined ? match : String(params[key]),
      )
    }

    function describeReason(reason, t) {
      if (reason.code === 'log') return fill(t('reasonLog'), { size: formatBytes(reason.value) })
      if (reason.code === 'events') return fill(t('reasonEvents'), { count: formatCount(reason.value) })
      if (reason.code === 'pressure') return fill(t('reasonPressure'), { percent: formatPercent(reason.value) })
      if (reason.code === 'snapshots') return fill(t('reasonSnapshots'), { count: formatCount(reason.value) })
      return reason.code
    }

    /**
     * Manual deletion. The Host half owns the filesystem, so the button posts
     * one confirmation-bearing request and reports whatever came back; a live
     * Session is refused first, because the open window would write its log
     * back on the next turn and the delete would look like it failed.
     */
    async function deleteSession(sessionId, force) {
      const response = await fetch(DELETE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ sessionId: String(sessionId), confirm: true, force: force === true }),
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      return { status: response.status, body }
    }

    /** Total reclaimed bytes reported by the Host half, for the row's feedback. */
    function reclaimedOf(result) {
      const removed = result && result.body && result.body.removed
      if (!removed || typeof removed !== 'object') return 0
      let total = 0
      for (const key of Object.keys(removed)) {
        const value = removed[key]
        if (typeof value === 'number' && Number.isFinite(value)) total += value
      }
      return total
    }

    function createStore() {
      let state = { phase: 'loading', data: null, error: null, refreshing: false }
      const listeners = new Set()
      let inflight = null
      let timer = null
      let disposed = false

      const publish = (patch) => {
        state = { ...state, ...patch }
        for (const listener of listeners) listener(state)
      }

      const load = (force) => {
        if (inflight) return inflight
        publish({ refreshing: true })
        const url = force ? `${ROUTE}?at=${Date.now()}` : ROUTE
        inflight = fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await response.json()
            publish({ phase: 'ready', data, error: null, refreshing: false })
          })
          .catch((error) => {
            publish({ phase: 'error', error: String((error && error.message) || error), refreshing: false })
          })
          .then(() => {
            inflight = null
          })
        return inflight
      }

      const tick = () => {
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        load(false)
      }

      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        refresh: () => load(true),
        start() {
          disposed = false
          load(false)
          timer = setInterval(tick, POLL_MS)
          const onVisible = () => {
            if (document.visibilityState === 'visible') load(false)
          }
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
          return () => {
            disposed = true
            if (timer !== null) clearInterval(timer)
            timer = null
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
          }
        },
      }
    }

    function makeTranslator(ctx) {
      try {
        const bound = ctx.locale.bind(NS)
        return (key) => {
          try {
            const value = bound(key)
            return typeof value === 'string' && value.length > 0 ? value : key
          } catch {
            return key
          }
        }
      } catch {
        return (key) => DICT.zh[key] || DICT.en[key] || key
      }
    }

    function useSnapshot(store) {
      const [state, setState] = useState(store.get())
      useEffect(() => store.subscribe(setState), [store])
      return state
    }

    function HealthIcon({ size }) {
      const side = typeof size === 'number' && size > 0 ? size : 20
      return h(
        'svg',
        {
          width: side,
          height: side,
          viewBox: '0 0 20 20',
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('circle', { cx: 10, cy: 10, r: 7.1, stroke: 'currentColor', strokeWidth: 1.4, opacity: 0.45 }),
        h('path', {
          d: 'M10 3.4 A6.6 6.6 0 0 1 16.6 10',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', { d: 'M10 10 L13.1 6.9', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 10, cy: 10, r: 1.35, fill: 'currentColor' }),
      )
    }

    function SessionMark({ sessionId, store, t }) {
      const state = useSnapshot(store)
      const data = state.data
      const id = String(sessionId)
      let row = null
      if (data && Array.isArray(data.sessions)) {
        for (const candidate of data.sessions) {
          if (String(candidate.id) === id) {
            row = candidate
            break
          }
        }
      }
      if (!row || (row.level !== 'warn' && row.level !== 'danger')) return null

      const tone =
        row.level === 'danger' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-warn-primary)'
      const label = t(row.level === 'danger' ? 'badgeDanger' : 'badgeWarn')
      const detail = Array.isArray(row.reasons) && row.reasons.length > 0
        ? `${label} · ${row.reasons.map((reason) => describeReason(reason, t)).join(' / ')}`
        : label

      return h(
        'span',
        {
          className: 'dsh-sh-badge',
          style: { color: tone },
          title: detail,
          'aria-label': detail,
          role: 'img',
        },
        h('span', { className: 'dsh-sh-badge-dot' }),
      )
    }

    function SessionCard({ row, t, onDispatch, onOpen }) {
      const [sentAt, setSentAt] = useState(0)
      const [failedAt, setFailedAt] = useState(0)
      const [confirming, setConfirming] = useState(false)
      const [busy, setBusy] = useState(false)
      const [outcome, setOutcome] = useState(null)
      const reasons = Array.isArray(row.reasons) ? row.reasons : []
      // An archived Session cannot be opened, so offering a handoff that would
      // bounce the user is worse than offering nothing.
      const dispatchable =
        (row.level === 'warn' || row.level === 'danger') && row.archived !== true && row.blank !== true
      const unenterable = row.archived === true || row.blank === true
      const ratio = typeof row.pressureRatio === 'number' ? Math.max(0, Math.min(1, row.pressureRatio)) : null
      const snapshotLabel = typeof row.snapshotCount === 'number' ? formatSnapshotCount(row) : '0'

      const runDelete = async (force) => {
        setBusy(true)
        setOutcome(null)
        try {
          const result = await deleteSession(row.id, force)
          const status = result.status
          if (status === 409) {
            setConfirming(false)
            setOutcome({ kind: 'live' })
            return
          }
          if (status !== 200) {
            const message = (result.body && (result.body.message || result.body.error)) || `HTTP ${status}`
            setConfirming(false)
            setOutcome({ kind: 'error', message: String(message) })
            diag('panel-delete-failed', { sessionId: String(row.id), status, message: String(message) })
            return
          }
          setOutcome({ kind: 'done', size: formatBytes(reclaimedOf(result)), forced: force === true })
          setConfirming(false)
          diag('panel-delete-done', { sessionId: String(row.id), removed: result.body && result.body.removed })
        } catch (error) {
          const message = String((error && error.message) || error)
          setOutcome({ kind: 'error', message })
          diag('panel-delete-threw', { sessionId: String(row.id), message })
        } finally {
          setBusy(false)
        }
      }

      const confirmBar = confirming
        ? h(
            'div',
            { className: 'dsh-sh-confirm' },
            h('span', { className: 'dsh-sh-confirm-text' }, t('removeConfirm')),
            h('span', { className: 'dsh-sh-confirm-detail' }, fill(t('removeDetail'), { snapshots: snapshotLabel })),
            h(
              'button',
              { type: 'button', className: 'dsh-sh-danger-btn', disabled: busy, onClick: () => runDelete(false) },
              busy ? t('removeWorking') : t('removeConfirmYes'),
            ),
            h(
              'button',
              { type: 'button', className: 'dsh-sh-btn', disabled: busy, onClick: () => setConfirming(false) },
              t('removeCancel'),
            ),
          )
        : null

      const outcomeBar = outcome
        ? h(
            'div',
            { className: 'dsh-sh-confirm', 'data-kind': outcome.kind },
            outcome.kind === 'done'
              ? h(
                  'span',
                  { className: 'dsh-sh-confirm-text' },
                  fill(t('removeDone'), { size: outcome.size }),
                  outcome.forced ? ` · ${t('removeLiveDone')}` : '',
                )
              : outcome.kind === 'live'
                ? h('span', { className: 'dsh-sh-confirm-text' }, t('removeLive'))
                : h('span', { className: 'dsh-sh-confirm-text' }, fill(t('removeFailed'), { message: outcome.message })),
            outcome.kind === 'live'
              ? h(
                  'button',
                  { type: 'button', className: 'dsh-sh-danger-btn', disabled: busy, onClick: () => runDelete(true) },
                  busy ? t('removeWorking') : t('removeForce'),
                )
              : null,
            outcome.kind === 'live'
              ? h(
                  'button',
                  { type: 'button', className: 'dsh-sh-btn', disabled: busy, onClick: () => setOutcome(null) },
                  t('removeCancel'),
                )
              : null,
          )
        : null

      return h(
        'div',
        {
          className: 'dsh-sh-card',
          'data-level': row.level,
          'data-archived': String(row.archived === true),
        },
        h(
          'div',
          { className: 'dsh-sh-card-head' },
          h('span', { className: 'dsh-sh-dot' }),
          h(
            'span',
            { className: 'dsh-sh-name', title: displayNameOf(row, t) },
            row.title || t('untitled'),
            row.title ? null : h('span', { className: 'dsh-sh-id', title: row.id }, ` ${shortId(row.id)}`),
          ),
          row.archived === true ? h('span', { className: 'dsh-sh-archived' }, t('archivedTag')) : null,
          row.blank === true && row.archived !== true
            ? h('span', { className: 'dsh-sh-archived', title: t('blankHint') }, t('blankTag'))
            : null,
          h('span', { className: 'dsh-sh-verdict' }, t(row.level === 'danger' ? 'danger' : row.level === 'warn' ? 'warn' : 'ok')),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-sh-open',
              title: row.archived === true ? t('openArchivedHint') : row.blank === true ? t('openBlankHint') : t('openHint'),
              'aria-label': `${t('open')}：${displayNameOf(row, t)}`,
              disabled: unenterable,
              onClick: () => {
                if (unenterable) return
                const opened = typeof onOpen === 'function' ? onOpen(row) : openSession(String(row.id))
                diag('panel-open', { sessionId: String(row.id), opened: opened === true })
              },
            },
            t('open'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-sh-remove',
              title: t('removeHint'),
              'aria-label': `${t('remove')}：${displayNameOf(row, t)}`,
              disabled: busy || confirming,
              onClick: () => {
                setOutcome(null)
                setConfirming(true)
                diag('panel-delete-ask', { sessionId: String(row.id), level: row.level })
              },
            },
            t('remove'),
          ),
        ),
        h(
          'div',
          { className: 'dsh-sh-metrics' },
          h('span', null, `${t('log')} `, h('b', null, formatBytes(row.sizeBytes))),
          h('span', null, `${t('events')} `, h('b', null, formatCount(row.eventCount))),
          typeof row.snapshotCount === 'number'
            ? h('span', null, `${t('snapshots')} `, h('b', null, formatSnapshotCount(row)))
            : null,
          h('span', null, `${t('pressure')} `, h('b', null, formatPercent(row.pressureRatio))),
          row.live === false ? h('span', null, t('noLive')) : null,
          dispatchable && onDispatch
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sh-dispatch',
                  title: t('dispatchHint'),
                  'aria-label': `${t('dispatch')}：${displayNameOf(row, t)}`,
                  onClick: () => {
                    const opened = onDispatch(row)
                    diag('panel-click', {
                      sessionId: String(row.id),
                      level: row.level,
                      template: typeof handoffPath() === 'string',
                      opened: opened === true,
                    })
                    if (opened === true) setSentAt(Date.now())
                    else setFailedAt(Date.now())
                  },
                },
                failedAt > 0 && failedAt >= sentAt
                  ? t('dispatchFailed')
                  : sentAt > 0
                    ? t('dispatchSent')
                    : t('dispatch'),
              )
            : null,
        ),
        confirmBar,
        outcomeBar,
        ratio === null ? null : h('div', { className: 'dsh-sh-meter' }, h('span', { style: { width: `${Math.round(ratio * 100)}%` } })),
        reasons.length === 0
          ? null
          : h(
              'ul',
              { className: 'dsh-sh-reasons' },
              reasons.map((reason, index) => h('li', { key: `${reason.code}-${index}` }, describeReason(reason, t))),
            ),
        row.cwd ? h('div', { className: 'dsh-sh-path', title: row.cwd }, row.cwd) : null,
      )
    }

    function HealthPanel({ store, t, onDispatch, onOpen }) {
      const state = useSnapshot(store)
      const [showArchived, setShowArchived] = useState(false)
      const [showBlank, setShowBlank] = useState(false)
      const data = state.data
      const allSessions = data && Array.isArray(data.sessions) ? data.sessions : []
      const sessions = allSessions.filter(
        (row) => (showArchived || row.archived !== true) && (showBlank || row.blank !== true),
      )
      const counts = (data && data.counts) || { total: sessions.length, danger: 0, warn: 0, ok: 0 }
      const thresholds = (data && data.thresholds) || null

      const refresh = useCallback(() => {
        store.refresh()
      }, [store])

      const ordered = []
      for (const level of LEVELS) {
        for (const row of sessions) if (row.level === level) ordered.push(row)
      }

      return h(
        'div',
        { className: 'dsh-sh-root' },
        h(
          'div',
          { className: 'dsh-sh-head' },
          h('h1', { className: 'dsh-sh-title' }, t('panelTitle')),
          h('span', { className: 'dsh-sh-hint' }, t('panelHint')),
          h('span', { className: 'dsh-sh-build' }, `v${BUILD}`),
        ),
        h(
          'div',
          { className: 'dsh-sh-counts' },
          h('span', { className: 'dsh-sh-chip', 'data-level': 'danger' }, `${t('danger')} `, h('b', null, String(counts.danger ?? 0))),
          h('span', { className: 'dsh-sh-chip', 'data-level': 'warn' }, `${t('warn')} `, h('b', null, String(counts.warn ?? 0))),
          h('span', { className: 'dsh-sh-chip' }, `${t('ok')} `, h('b', null, String(counts.ok ?? 0))),
          h('span', { className: 'dsh-sh-chip' }, `${t('total')} `, h('b', null, String(counts.total ?? sessions.length))),
          typeof counts.archivedTotal === 'number' && counts.archivedTotal > 0
            ? h(
                'span',
                { className: 'dsh-sh-chip', 'data-archived': 'true' },
                `${t('archivedChip')} `,
                h('b', null, String(counts.archivedTotal)),
              )
            : null,
          typeof counts.blankTotal === 'number' && counts.blankTotal > 0
            ? h(
                'span',
                { className: 'dsh-sh-chip', 'data-blank': 'true' },
                `${t('blankChip')} `,
                h('b', null, String(counts.blankTotal)),
              )
            : null,
          typeof counts.archivedHidden === 'number' && counts.archivedHidden > 0
            ? h(
                'span',
                { className: 'dsh-sh-meta' },
                fill(t('archivedHidden'), { count: String(counts.archivedHidden) }),
              )
            : null,
        ),
        h(
          'div',
          { className: 'dsh-sh-toolbar' },
          h(
            'button',
            { type: 'button', className: 'dsh-sh-btn', onClick: refresh, disabled: state.refreshing },
            state.refreshing ? t('refreshing') : t('refresh'),
          ),
          h('span', { className: 'dsh-sh-meta' }, t('autoRefresh')),
          data && counts.archivedTotal > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sh-btn',
                  'aria-pressed': String(showArchived),
                  onClick: () => setShowArchived((value) => !value),
                },
                showArchived ? t('hideArchived') : t('showArchived'),
              )
            : null,
          data && counts.blankTotal > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sh-btn',
                  'data-control': 'blank',
                  'aria-pressed': String(showBlank),
                  onClick: () => setShowBlank((value) => !value),
                },
                showBlank ? t('hideBlank') : t('showBlank'),
              )
            : null,
          data ? h('span', { className: 'dsh-sh-meta' }, `${t('updatedAt')} ${formatTime(data.generatedAt)}`) : null,
        ),
        thresholds
          ? h(
              'div',
              { className: 'dsh-sh-meta' },
              fill(t('thresholds'), {
                warn: Math.round(thresholds.warnBytes / (1024 * 1024)),
                danger: Math.round(thresholds.dangerBytes / (1024 * 1024)),
                warnEvents: formatCount(thresholds.warnEvents),
                dangerEvents: formatCount(thresholds.dangerEvents),
                warnSnapshots: formatCount(thresholds.warnSnapshots),
                dangerSnapshots: formatCount(thresholds.dangerSnapshots),
                warnPct: Math.round(thresholds.warnPressure * 100),
                dangerPct: Math.round(thresholds.dangerPressure * 100),
              }),
            )
          : null,
        state.phase === 'error'
          ? h(
              'div',
              { className: 'dsh-sh-error' },
              `${t('failed')}: ${state.error}`,
              h(
                'button',
                { type: 'button', className: 'dsh-sh-btn', onClick: refresh, style: { marginLeft: 10 } },
                t('retry'),
              ),
            )
          : null,
        state.phase === 'loading' && !data ? h('div', { className: 'dsh-sh-empty' }, t('loading')) : null,
        state.phase === 'ready' && ordered.length === 0
          ? h('div', { className: 'dsh-sh-empty' }, t('empty'))
          : null,
        h(
          'div',
          { className: 'dsh-sh-list' },
          ordered.map((row) => h(SessionCard, { key: String(row.id), row, t, onDispatch, onOpen })),
        ),
      )
    }

    /**
     * Sits in the Session header of the Session it belongs to, so the handoff can
     * be dispatched without leaving the conversation. The header already holds
     * this Session's `inputActions`, so the draft lands in place: no navigation
     * and no cross-view handshake are involved.
     */
    function HeaderDispatch({ sessionId, inputActions, store, t }) {
      const state = useSnapshot(store)
      const [sentAt, setSentAt] = useState(0)
      const [failedAt, setFailedAt] = useState(0)
      const data = state.data
      const id = String(sessionId)

      let row = null
      if (data && Array.isArray(data.sessions)) {
        for (const candidate of data.sessions) {
          if (String(candidate.id) === id) {
            row = candidate
            break
          }
        }
      }
      if (!row || (row.level !== 'warn' && row.level !== 'danger')) return null

      const label =
        failedAt > 0 && failedAt >= sentAt
          ? t('dispatchFailed')
          : sentAt > 0
            ? t('dispatchSent')
            : t('dispatch')

      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-sh-header-dispatch',
          title: t('dispatchHint'),
          'aria-label': `${t('dispatch')}：${row.title || id}`,
          'data-level': row.level,
          onClick: () => {
            const templatePath = handoffPath()
            if (typeof templatePath !== 'string' || templatePath.length === 0) {
              diag('header-dispatch-no-template', { sessionId: id })
              setFailedAt(Date.now())
              return
            }
            try {
              inputActions.setDraft(handoffDraft(templatePath))
              setSentAt(Date.now())
              diag('header-draft-set', { sessionId: id, templatePath })
            } catch (error) {
              setFailedAt(Date.now())
              diag('header-set-draft-threw', {
                sessionId: id,
                message: String((error && error.message) || error),
              })
            }
          },
        },
        label,
      )
    }

    /**
     * Sits in the composer dock of every session view. When the panel
     * requests a dispatch for the session this dock belongs to, opens that
     * session and drops the handoff draft into the composer.
     */
    function DispatchTrigger({ sessionId, inputActions }) {
      useEffect(() => {
        if (inputActions === undefined) {
          diag('dock-no-input-actions', { sessionId: String(sessionId) })
          return undefined
        }
        diag('dock-mounted', { sessionId: String(sessionId) })
        const attempt = () => {
          const request = dispatchBus.take(sessionId)
          if (request === null) return
          const templatePath = handoffPath()
          if (typeof templatePath !== 'string' || templatePath.length === 0) {
            diag('dock-template-missing', { sessionId: String(sessionId) })
            return
          }
          try {
            inputActions.setDraft(handoffDraft(templatePath))
            dispatchBus.ack(String(sessionId))
            diag('dock-draft-set', { sessionId: String(sessionId), templatePath })
          } catch (error) {
            diag('dock-set-draft-threw', {
              sessionId: String(sessionId),
              message: String((error && error.message) || error),
            })
          }
        }
        attempt()
        return dispatchBus.subscribe(attempt)
      }, [sessionId, inputActions])
      return null
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        diag('client-boot', { build: BUILD })
        const store = createStore()
        const t = makeTranslator(ctx)

        openSessionImpl = (id) => {
          const service = ctx.uiWorkspace ?? (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined)
          if (service === undefined) {
            diag('ui-workspace-missing', { hasCtxGet: typeof ctx.get === 'function' })
            return undefined
          }
          return service.openSession(id)
        }

        ctx.effect(() => ctx.locale.register(NS, DICT), 'session-health: dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshPlugin = 'session-health'
          style.textContent = BASE_CSS
          document.head.append(style)
          return () => style.remove()
        }, 'session-health: base styles')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshPlugin = 'session-health-rows'
          document.head.append(style)
          const write = (state) => {
            style.textContent = rowCss(state.data)
          }
          write(store.get())
          const off = store.subscribe(write)
          return () => {
            off()
            style.remove()
          }
        }, 'session-health: row accents')

        ctx.effect(() => {
          const off = store.subscribe((state) => {
            const meta = state.data && state.data.handoff
            if (meta && meta.available && typeof meta.source === 'string') handoffTemplatePath = meta.source
          })
          return off
        }, 'session-health: handoff meta')

        ctx.effect(() => store.start(), 'session-health: snapshot polling')

        ctx.slots.inject('sidebar.session.row.trailing', () =>
          ctx.slots.register(
            {
              name: 'sidebar.session.row.trailing',
              id: 'session-health-mark',
              order: 30,
              locale: NS,
              label: () => t('panelLabel'),
            },
            (props) => h(SessionMark, { sessionId: props.sessionId, store, t }),
          ),
        )

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 40,
              locale: NS,
              label: () => t('panelLabel'),
            },
            HealthIcon,
          ),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            },
            () =>
              h(HealthPanel, {
                store,
                t,
                onOpen: (row) => openSession(String(row.id)),
                onDispatch: (row) => {
                  if (typeof handoffPath() !== 'string') {
                    diag('panel-dispatch-no-template', { sessionId: String(row.id) })
                    return false
                  }
                  dispatchBus.request(row.id)
                  return openSession(String(row.id))
                },
              }),
          ),
        )

        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: HEADER_ID,
              order: 20,
              locale: NS,
              label: () => t('dispatch'),
            },
            (props) =>
              h(HeaderDispatch, {
                sessionId: props.sessionId,
                inputActions: props.inputActions,
                store,
                t,
              }),
          ),
        )

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: DOCK_ID,
              order: 30,
              locale: NS,
              label: () => t('dispatch'),
            },
            (props) =>
              h(DispatchTrigger, {
                sessionId: props.sessionId,
                inputActions: props.inputActions,
              }),
          ),
        )
      },
    }
  },
})
