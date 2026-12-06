/**
 * Offline harness for the Client half. client.js is a browser script that hands
 * a factory to `window.__ModuleLoader__`, so this file provides that loader, a
 * minimal React stand-in, and a fake document, then drives the real component
 * code to prove what it would put on screen.
 *
 *   node test/client-harness.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/* ---------------------------------------------------------------- React stub */

/**
 * Hooks need somewhere to live so a click can be followed by the re-render it
 * schedules. Slot indices are flat and reset at the start of every full-tree
 * render, which is stable because one tree renders its components in order.
 */
const hook = { slots: [], index: 0, root: null }

const FakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat() }
  },
  useState(initial) {
    const at = hook.index
    hook.index += 1
    if (!(at in hook.slots)) hook.slots[at] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      hook.slots[at] = typeof next === 'function' ? next(hook.slots[at]) : next
      if (hook.root !== null) rerender()
    }
    return [hook.slots[at], set]
  },
  useEffect(fn) { fn() },
  useCallback(fn) {
    return fn
  },
}

/** Re-render the mounted root so a state update becomes visible to the test. */
function rerender() {
  hook.index = 0
  return render(hook.root)
}

/** Mount one node as the tree root, so its state updates re-render it. */
function mount(node) {
  hook.slots = []
  hook.index = 0
  hook.root = node
  return rerender()
}

/** Depth-first walk over a rendered tree. */
function* walk(node) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child)
    return
  }
  if (typeof node !== 'object') {
    yield node
    return
  }
  yield node
  for (const child of node.children) yield* walk(child)
}

/**
 * Evaluate function components the way React would, so the harness sees the
 * final element tree rather than the outer wrapper element.
 */
function render(node) {
  if (node === null || node === undefined || node === false || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node.type === 'function') {
    const rendered = node.type({ ...node.props, children: node.children })
    return render(rendered)
  }
  return { ...node, children: node.children.map(render) }
}

function textOf(node) {
  const parts = []
  for (const item of walk(render(node))) {
    if (typeof item === 'string' || typeof item === 'number') parts.push(String(item))
  }
  return parts.join(' ')
}

function findAll(node, predicate) {
  const hits = []
  for (const item of walk(render(node))) if (typeof item === 'object' && predicate(item)) hits.push(item)
  return hits
}

/* ------------------------------------------------------------ DOM + env stubs */

function makeDocument() {
  const head = []
  return {
    head: { append: (node) => head.push(node) },
    createElement: (tag) => {
      const node = { tag, dataset: {}, textContent: '', remove() { const at = head.indexOf(node); if (at >= 0) head.splice(at, 1) } }
      return node
    },
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
    _styles: head,
  }
}

const SNAPSHOT = {
  generatedAt: Date.now(),
  thresholds: {
    warnBytes: 20 * 1024 * 1024,
    dangerBytes: 40 * 1024 * 1024,
    warnEvents: 10000,
    dangerEvents: 20000,
    warnSnapshots: 5000,
    dangerSnapshots: 10000,
    warnPressure: 0.65,
    dangerPressure: 0.85,
  },
  counts: { total: 3, danger: 1, warn: 1, ok: 1, archivedHidden: 1, archivedTotal: 1, blankTotal: 1 },
  handoff: { available: true, source: 'D:\\AI一次性对话\\dsh-session-health\\assets\\项目交接单模板.md', bundled: true, route: '/plugin/session-health/snapshot/handoff-template' },
  sessions: [
    {
      id: 'session-draft',
      cwd: 'D:\work',
      sizeBytes: 400,
      eventCount: 0,
      live: false,
      level: 'ok',
      reasons: [],
      blank: true,
    },
    {
      id: 'session-old',
      title: '归档的旧会话',
      cwd: 'D:\MyApp',
      sizeBytes: 2 * 1024 * 1024,
      eventCount: 200,
      live: false,
      level: 'ok',
      reasons: [],
      archived: true,
    },
    {
      id: 'session-heavy',
      title: '优化悬浮窗口查看器UI',
      cwd: 'D:\\MyApp',
      createdAt: 1792744872440,
      sizeBytes: 93254978,
      eventCount: 128506,
      pressureTokens: 132890,
      contextWindow: 1048576,
      pressureRatio: 0.12673377990722656,
      live: true,
      snapshotCount: 10000,
      snapshotCountCapped: true,
      level: 'danger',
      reasons: [
        { code: 'log', level: 'danger', value: 93254978 },
        { code: 'events', level: 'danger', value: 128506 },
        { code: 'snapshots', level: 'danger', value: 10000 },
      ],
    },
    {
      id: 'session-near',
      title: '准备交接的会话',
      cwd: 'D:\\MyApp',
      sizeBytes: 25 * 1024 * 1024,
      eventCount: 4000,
      live: false,
      level: 'warn',
      reasons: [{ code: 'log', level: 'warn', value: 25 * 1024 * 1024 }],
    },
    {
      id: 'session-fine',
      title: '健康会话',
      cwd: 'D:\\work',
      sizeBytes: 1024 * 1024,
      eventCount: 100,
      live: true,
      level: 'ok',
      reasons: [],
    },
  ],
}

function loadModule({ localeBinds = true } = {}) {
  let module = null
  const window = {
    __ModuleLoader__: {
      load(entry) {
        module = entry
      },
    },
  }
  const document = makeDocument()
  const require = (id) => {
    if (id === 'react') return FakeReact
    throw new Error(`unexpected require(${id})`)
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'fetch', 'console', SOURCE)(window, document, globalThis.fetch, console)
  assert.ok(module, 'the module registered itself with the loader')
  assert.equal(module.id, 'dsh-session-health')

  const registrations = []
  const disposers = []
  const translated = []
  const openedSessions = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    slots: {
      inject(name, callback) {
        callback()
        return () => {}
      },
      register(meta, Component) {
        registrations.push({ meta, Component })
        return () => {}
      },
    },
    uiWorkspace: {
      openSession(id) {
        openedSessions.push(String(id))
      },
    },
    locale: {
      register(ns, dict) {
        assert.equal(ns, 'sessionHealth')
        assert.ok(dict.en && dict.zh)
      },
      bind(ns) {
        assert.equal(ns, 'sessionHealth')
        if (!localeBinds) throw new Error('no dictionaries')
        return (key) => {
          translated.push(key)
          return `zh:${key}`
        }
      },
    },
  }
  const exported = module.factory(require)
  assert.deepEqual(exported.inject, ['slots', 'locale', 'uiWorkspace'])
  exported.apply(ctx)
  return { registrations, disposers, document, translated, exported, openedSessions }
}

/* ------------------------------------------------------------------- the tests */

const cases = []
const test = (name, fn) => cases.push([name, fn])

/** Render a mounted tree from the top, resetting the hook cursor so state slots line up. */
function viewOf(node) {
  hook.index = 0
  return render(node)
}

/** Invoke the composer.dock trigger component with a pending dispatch. */
const dispatchInput = { setDraft: null }

function fakeStore() {
  let state = { phase: 'ready', data: SNAPSHOT, error: null, refreshing: false }
  const listeners = new Set()
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      listener(state)
      return () => listeners.delete(listener)
    },
    refresh: () => {},
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

let fetchCalls = 0
const diagCalls = []
globalThis.fetch = async (url, init) => {
  if (init && init.method === 'POST') {
    deleteCalls.push({ url, body: JSON.parse(init.body) })
    const next = deleteReplies.shift()
    const reply = next || { status: 200, body: { ok: true, removed: { log: 2048, snapshots: 1024, projection: 256 } } }
    return { ok: reply.status === 200, status: reply.status, json: async () => reply.body }
  }
  const path = url.split('?')[0]
  if (path.endsWith('/diag')) {
    diagCalls.push(url)
    return { ok: true, status: 200, json: async () => ({ entries: [] }) }
  }
  fetchCalls += 1
  assert.equal(path, '/plugin/session-health/snapshot', 'reads the Host route')
  return { ok: true, status: 200, json: async () => SNAPSHOT }
}

/** Queue of canned delete replies, consumed one per POST. */
const deleteReplies = []
const deleteCalls = []

test('registers the row mark, the panel icon, the panel body, the composer dock and the header action', () => {
  const { registrations, disposers } = loadModule()
  const names = registrations.map((r) => r.meta.name)
  assert.deepEqual(names.sort(), [
    'conversation.composer.dock',
    'conversation.session.header.utilities',
    'main',
    'sidebar.panellist',
    'sidebar.session.row.trailing',
  ])

  const mark = registrations.find((r) => r.meta.name === 'sidebar.session.row.trailing')
  assert.equal(mark.meta.id, 'session-health-mark')
  assert.equal(mark.meta.order, 30)

  const icon = registrations.find((r) => r.meta.name === 'sidebar.panellist')
  assert.equal(icon.meta.id, 'session-health')

  const panel = registrations.find((r) => r.meta.name === 'main')
  assert.equal(panel.meta.key, 'session-health', 'the panel key matches the icon id')

  const header = registrations.find((r) => r.meta.name === 'conversation.session.header.utilities')
  assert.equal(header.meta.id, 'session-health-header-dispatch')

  for (const dispose of disposers) dispose()
})

test('polls the Host route once on start', async () => {
  const before = fetchCalls
  const { disposers } = loadModule()
  await flush()
  assert.equal(fetchCalls, before + 1)
  for (const dispose of disposers) dispose()
})

test('the row mark renders nothing for a healthy Session', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const mark = registrations.find((r) => r.meta.name === 'sidebar.session.row.trailing')
  assert.equal(render(mark.Component({ sessionId: 'session-fine' })), null)
  assert.equal(render(mark.Component({ sessionId: 'session-unknown' })), null)
  for (const dispose of disposers) dispose()
})

test('the row mark paints amber for warn and red for danger', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const mark = registrations.find((r) => r.meta.name === 'sidebar.session.row.trailing')

  const danger = render(mark.Component({ sessionId: 'session-heavy' }))
  assert.equal(danger.props.style.color, 'var(--dsw-alias-state-error-primary)')
  assert.match(danger.props.title, /zh:badgeDanger/)
  assert.match(danger.props['aria-label'], /zh:reasonLog/)

  const warn = render(mark.Component({ sessionId: 'session-near' }))
  assert.equal(warn.props.style.color, 'var(--dsw-alias-state-warn-primary)')
  assert.match(warn.props.title, /zh:badgeWarn/)
  for (const dispose of disposers) dispose()
})

test('row accents target the sidebar row key of each flagged Session', async () => {
  const { document, disposers } = loadModule()
  await flush()
  const style = document._styles.find((s) => s.dataset.dshPlugin === 'session-health-rows')
  assert.ok(style, 'the accent stylesheet is installed')
  const danger = /\[data-row-key="session:session-heavy"\]\[data-row-key="session:session-heavy"\]\{border-inline-start-color:var\(--dsw-alias-state-error-primary\)\}/
  const warn = /\[data-row-key="session:session-near"\]\[data-row-key="session:session-near"\]\{border-inline-start-color:var\(--dsw-alias-state-warn-primary\)\}/
  assert.match(style.textContent, danger)
  assert.match(style.textContent, warn)
  assert.doesNotMatch(style.textContent, /session-fine/, 'a healthy row is left alone')
  assert.match(style.textContent, /color-mix\(in srgb/, 'the row also gets a tinted fill')
  assert.match(
    style.textContent,
    /:not\(\[aria-selected="true"\]\)\{background-color/,
    'the selected row keeps the shell highlight',
  )
  for (const dispose of disposers) dispose()
})

test('the panel lists every Session with its measurements', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const text = textOf(panel.Component({}))

  assert.match(text, /zh:panelTitle/)
  assert.match(text, /优化悬浮窗口查看器UI/)
  assert.match(text, /88\.9 MB/, 'log size is formatted in binary units')
  assert.match(text, /128,506/, 'event count is grouped')
  assert.match(text, /10,000\+/, 'a capped snapshot walk reads as a lower bound')
  assert.match(text, /准备交接的会话/)
  assert.match(text, /健康会话/)
  for (const dispose of disposers) dispose()
})

test('the panel orders danger before warn before healthy', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const cards = findAll(panel.Component({}), (node) => node.props.className === 'dsh-sh-card')
  assert.deepEqual(
    cards.map((card) => card.props['data-level']),
    ['danger', 'warn', 'ok'],
  )
  for (const dispose of disposers) dispose()
})

test('the panel shows the thresholds it is graded against', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const text = textOf(panel.Component({}))
  assert.match(text, /zh:thresholds/)
  for (const dispose of disposers) dispose()
})

test('a failed read surfaces an error state instead of an empty list', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  try {
    const { registrations, disposers } = loadModule()
    await flush()
    const panel = registrations.find((r) => r.meta.name === 'main')
    const text = textOf(panel.Component({}))
    assert.match(text, /zh:failed/)
    assert.match(text, /HTTP 500/)
    for (const dispose of disposers) dispose()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the dock trigger leaves the composer alone with no pending dispatch', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const dock = registrations.find((entry) => entry.meta.name === 'conversation.composer.dock')
  assert.equal(dock.meta.id, 'session-health-dispatch')
  assert.equal(dock.meta.order, 30)

  const calls = []
  render(dock.Component({ sessionId: 'session-heavy', inputActions: { setDraft(d) { calls.push(d) } } }))
  assert.equal(calls.length, 0, 'no request, no draft')
  for (const dispose of disposers) dispose()
})

test('the panel dispatch click opens the session and the dock fills the composer', async () => {
  const { registrations, openedSessions, disposers } = loadModule()
  await flush()

  // Render the panel and click the danger row's dispatch button.
  const panel = registrations.find((r) => r.meta.name === 'main')
  const store = {
    get: () => ({ phase: 'ready', data: SNAPSHOT, error: null, refreshing: false }),
    subscribe() { return () => {} },
    refresh: () => {},
  }
  // HealthPanel takes {store, t, onDispatch}; apply wires onDispatch, so we
  // replicate the click by finding the button and calling its onClick.
  // The panel component ignores extra props it does not know; the real
  // onDispatch lives in the wrapper registered on 'main'. Render the
  // wrapper instead: it is the () => h(HealthPanel, {...}) closure.
  const wrapper = panel.Component
  // The wrapper is a zero-arg closure; calling it yields HealthPanel props
  // including onDispatch.
  const panelNode = wrapper()
  const panelProps = panelNode && panelNode.props ? panelNode.props : null
  assert.ok(panelProps && typeof panelProps.onDispatch === 'function', 'apply wires onDispatch into the panel')

  panelProps.onDispatch(SNAPSHOT.sessions.find((row) => row.id === 'session-heavy'))
  assert.deepEqual(openedSessions, ['session-heavy'], 'the session opens first')

  // The dock trigger for that session now picks the request up.
  const dock = registrations.find((entry) => entry.meta.name === 'conversation.composer.dock')
  const calls = []
  render(dock.Component({ sessionId: 'session-heavy', inputActions: { setDraft(draft) { calls.push(draft) } } }))
  await flush()
  assert.equal(calls.length, 1, 'the composer receives exactly one draft')
  const draft = calls[0]
  assert.ok(draft && typeof draft === 'object', 'the draft is the structured document form')
  assert.match(draft.text, /@.*项目交接单模板.md 按《项目交接单模板》生成交接单/)
  assert.equal(draft.references.length, 1)
  const ref = draft.references[0]
  assert.equal(ref.appearance, 'file')
  assert.equal(ref.label, '项目交接单模板.md')
  assert.equal(ref.length, ref.clipboardText.length, 'reference span matches the clipboard text')
  assert.equal(draft.text.slice(ref.offset, ref.offset + ref.length), ref.clipboardText, 'reference spans the mention')

  // A different session's dock trigger must not act.
  const calls2 = []
  render(dock.Component({ sessionId: 'session-fine', inputActions: { setDraft(d) { calls2.push(d) } } }))
  assert.equal(calls2.length, 0, 'the request is consumed by the matching session only')

  for (const dispose of disposers) dispose()
})

test('an already-mounted dock picks the request up through the bus', async () => {
  const { registrations, openedSessions, disposers } = loadModule()
  await flush()

  const dock = registrations.find((entry) => entry.meta.name === 'conversation.composer.dock')
  const calls = []
  // Mount the target composer BEFORE any dispatch: its effect runs with no
  // pending request, exactly like a Session the user already visited.
  render(dock.Component({ sessionId: 'session-heavy', inputActions: { setDraft(draft) { calls.push(draft) } } }))
  await flush()
  assert.equal(calls.length, 0, 'mounting alone writes nothing')

  const panel = registrations.find((r) => r.meta.name === 'main')
  const onDispatch = panel.Component().props.onDispatch
  onDispatch(SNAPSHOT.sessions.find((row) => row.id === 'session-heavy'))

  assert.deepEqual(openedSessions, ['session-heavy'], 'the session still opens')
  assert.equal(calls.length, 1, 'the mounted dock fills the composer through the bus')
  assert.match(calls[0].text, /项目交接单模板/)

  for (const dispose of disposers) dispose()
})

test('the header action fills the composer directly on a flagged Session', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const header = registrations.find((r) => r.meta.name === 'conversation.session.header.utilities')

  const inputActions = { setDraft() { throw new Error('must not be called') } }
  assert.equal(render(header.Component({ sessionId: 'session-fine', inputActions })), null, 'a healthy Session shows nothing')

  const calls = []
  const button = render(header.Component({ sessionId: 'session-heavy', inputActions: { setDraft(d) { calls.push(d) } } }))
  assert.ok(button, 'a danger Session renders the header button')
  assert.equal(button.type, 'button')
  assert.equal(button.props.className, 'dsh-sh-header-dispatch')
  assert.equal(button.props['data-level'], 'danger')
  assert.match(textOf(button), /zh:dispatch/)

  // Clicking fills the composer with the same structured reference draft.
  button.props.onClick()
  assert.equal(calls.length, 1)
  const draft = calls[0]
  assert.ok(draft && typeof draft === 'object')
  assert.match(draft.text, /@.*项目交接单模板.md 按《项目交接单模板》生成交接单/)
  assert.equal(draft.references.length, 1)
  const ref = draft.references[0]
  assert.equal(ref.appearance, 'file')
  assert.equal(ref.label, '项目交接单模板.md')
  assert.equal(draft.text.slice(ref.offset, ref.offset + ref.length), ref.clipboardText)

  // A warn Session renders the button too.
  const warnButton = render(header.Component({ sessionId: 'session-near', inputActions }))
  assert.ok(warnButton, 'a warn Session renders the header button')
  assert.equal(warnButton.props['data-level'], 'warn')

  for (const dispose of disposers) dispose()
})

test('the panel mentions how many archived Sessions were hidden', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const text = textOf(panel.Component({}))
  assert.match(text, /zh:archivedHidden/, 'the hidden-archive count is surfaced')
  for (const dispose of disposers) dispose()
})

test('archived Sessions are hidden by default and labelled once revealed', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')

  // Mount once so the toggle's state update re-renders the same tree.
  mount(panel.Component({}))
  // re-render the mounted tree from its component root, state slots aligned
  const view = () => rerender()
  const defaults = findAll(view(), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(defaults.length, 3, 'the archived row stays out of the default listing')
  assert.ok(
    !defaults.some((card) => card.props['data-archived'] === 'true'),
    'no archived card is painted by default',
  )
  const chip = textOf(view())
  assert.match(chip, /zh:archivedChip/, 'the archived total is reported as a chip')

  // Toggle the opt-in control; it is rendered in the toolbar.
  const toggle = findAll(view(), (node) => node.props && node.props['aria-pressed'] !== undefined)[0]
  assert.ok(toggle, 'the archived toggle is offered when the Host reports archived rows')
  assert.equal(toggle.props['aria-pressed'], 'false')
  toggle.props.onClick()

  const revealed = findAll(view(), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(revealed.length, 4, 'the archived row joins the listing')
  const archivedCard = revealed.find((card) => card.props['data-archived'] === 'true')
  assert.ok(archivedCard, 'the archived row is painted differently')
  assert.ok(
    findAll(archivedCard, (node) => node.props.className === 'dsh-sh-archived').length === 1,
    'the archived card carries the archived tag',
  )
  assert.match(textOf(archivedCard), /zh:archivedTag/, 'the tag copy comes from the dictionary')

  for (const dispose of disposers) dispose()
})

test('an untitled row names itself with the untitled label and its id suffix', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  SNAPSHOT.sessions.push({
    id: 'session-86b3b7bd-5e92-4299-9677-b449cba60044',
    cwd: 'D:\MyApp',
    sizeBytes: 1024,
    eventCount: 1,
    live: false,
    level: 'ok',
    reasons: [],
  })
  try {
    mount(panel.Component({}))
    const text = textOf(rerender())
    assert.match(text, /zh:untitled/, 'an empty title reads as the localized untitled label')
    assert.match(text, /cba60044/, 'the id suffix tells two untitled rows apart')
    const suffix = findAll(rerender(), (node) => node.props.className === 'dsh-sh-id')[0]
    assert.ok(suffix, 'the id suffix is rendered as its own span')
    assert.equal(suffix.props.title, 'session-86b3b7bd-5e92-4299-9677-b449cba60044')
  } finally {
    SNAPSHOT.sessions.pop()
    for (const dispose of disposers) dispose()
  }
})

test('every card offers an Open button that opens its Session', async () => {
  const { registrations, openedSessions, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  mount(panel.Component({}))
  const cards = findAll(rerender(), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(cards.length, 3)
  for (const card of cards) {
    const buttons = findAll(card, (node) => node.props.className === 'dsh-sh-open')
    assert.equal(buttons.length, 1, 'the card offers one Open button')
    assert.notEqual(buttons[0].props.disabled, true, 'an active Session can be opened')
    assert.match(textOf(buttons[0]), /zh:open/, 'the button reads as the localized Open label')
  }
  const first = findAll(cards[0], (node) => node.props.className === 'dsh-sh-open')[0]
  first.props.onClick()
  assert.ok(openedSessions.length >= 1, 'clicking Open asks the workspace to open the Session')
  assert.ok(
    openedSessions.includes('session-heavy') || openedSessions.includes('session-near') || openedSessions.includes('session-fine'),
    'the opened id is one of the rendered Sessions',
  )
  for (const dispose of disposers) dispose()
})

test('empty draft Sessions are hidden by default and cannot be entered', async () => {
  const { registrations, openedSessions, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  mount(panel.Component({}))
  const defaults = findAll(rerender(), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(defaults.length, 3, 'the empty draft stays out of the default listing')
  assert.ok(!defaults.some((card) => card.props['data-level'] === undefined), 'every card keeps its verdict')

  const toggle = findAll(rerender(), (node) => node.props && node.props['data-control'] === 'blank')[0]
  assert.ok(toggle, 'the empty-Session toggle is offered when the Host reports drafts')
  assert.equal(toggle.props['aria-pressed'], 'false')
  toggle.props.onClick()

  const revealed = findAll(rerender(), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(revealed.length, 4, 'the empty draft joins the listing on request')
  const draft = revealed.find((card) => {
    const open = findAll(card, (node) => node.props.className === 'dsh-sh-open')[0]
    return open !== undefined && open.props.disabled === true
  })
  assert.ok(draft, 'the empty draft cannot be entered')
  assert.match(textOf(draft), /zh:blankTag/, 'it is labelled as an empty Session')
  const open = findAll(draft, (node) => node.props.className === 'dsh-sh-open')[0]
  const before = openedSessions.length
  open.props.onClick()
  assert.equal(openedSessions.length, before, 'clicking it opens nothing')
  for (const dispose of disposers) dispose()
})

test('an archived card disables its Open button', async () => {
  const { registrations, openedSessions, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  mount(panel.Component({}))
  const toggle = findAll(rerender(), (node) => node.props && node.props['aria-pressed'] !== undefined)[0]
  toggle.props.onClick()
  const archivedCard = findAll(rerender(), (node) => node.props.className === 'dsh-sh-card' && node.props['data-archived'] === 'true')[0]
  assert.ok(archivedCard, 'the archived card is present once revealed')
  const open = findAll(archivedCard, (node) => node.props.className === 'dsh-sh-open')[0]
  assert.equal(open.props.disabled, true, 'an archived Session cannot be opened')
  const before = openedSessions.length
  open.props.onClick()
  assert.equal(openedSessions.length, before, 'a disabled Open button opens nothing')
  for (const dispose of disposers) dispose()
})

test('a card offers a delete button on every level, not only on warnings', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const cards = findAll(panel.Component({}), (node) => node.props.className === 'dsh-sh-card')
  assert.equal(cards.length, 3)
  for (const card of cards) {
    const buttons = findAll(card, (node) => node.props.className === 'dsh-sh-remove')
    assert.equal(buttons.length, 1, `the ${card.props['data-level']} card offers one delete button`)
    assert.match(textOf(buttons[0]), /zh:remove/)
    assert.match(buttons[0].props.title, /zh:removeHint/)
  }
  for (const dispose of disposers) dispose()
})

test('the delete button asks for confirmation before touching the Host', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  deleteCalls.length = 0
  const panel = registrations.find((r) => r.meta.name === 'main')
  const root = mount(panel.Component({}))

  const remove = findAll(root, (node) => node.props.className === 'dsh-sh-remove')[0]
  remove.props.onClick()
  assert.equal(deleteCalls.length, 0, 'the first click only reveals the confirmation')

  const afterAsk = rerender()
  const text = textOf(afterAsk)
  assert.match(text, /zh:removeConfirm/)
  assert.match(text, /zh:removeDetail/)
  const confirm = findAll(afterAsk, (node) => node.props.className === 'dsh-sh-danger-btn')[0]
  assert.ok(confirm, 'the confirmation bar offers the destructive action')
  assert.match(textOf(confirm), /zh:removeConfirmYes/)

  confirm.props.onClick()
  await flush()
  assert.equal(deleteCalls.length, 1, 'confirming posts exactly one delete')
  assert.equal(deleteCalls[0].url, '/plugin/session-health/snapshot/delete')
  assert.equal(deleteCalls[0].body.sessionId, 'session-heavy')
  assert.equal(deleteCalls[0].body.confirm, true)
  assert.equal(deleteCalls[0].body.force, false, 'a plain delete never forces a live Session')

  const done = rerender()
  assert.match(textOf(done), /zh:removeDone/)
  assert.doesNotMatch(textOf(done), /zh:removeConfirmYes/, 'the confirmation bar closes after a successful delete')
  for (const dispose of disposers) dispose()
})

test('a live Session offers the forced delete instead of failing silently', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  deleteCalls.length = 0
  deleteReplies.push({ status: 409, body: { error: 'session-live', live: true, removed: {} } })
  deleteReplies.push({ status: 200, body: { ok: true, removed: { log: 4096 } } })

  const panel = registrations.find((r) => r.meta.name === 'main')
  mount(panel.Component({}))
  findAll(rerender(), (node) => node.props.className === 'dsh-sh-remove')[0].props.onClick()
  findAll(rerender(), (node) => node.props.className === 'dsh-sh-danger-btn')[0].props.onClick()
  await flush()

  const live = rerender()
  assert.match(textOf(live), /zh:removeLive/)
  const force = findAll(live, (node) => node.props.className === 'dsh-sh-danger-btn')[0]
  assert.ok(force, 'a refused live delete offers the forced variant')
  assert.match(textOf(force), /zh:removeForce/)

  force.props.onClick()
  await flush()
  assert.equal(deleteCalls.length, 2)
  assert.equal(deleteCalls[1].body.force, true)
  assert.match(textOf(rerender()), /zh:removeLiveDone/, 'a forced delete warns about the log coming back')
  for (const dispose of disposers) dispose()
})

test('a failed delete reports the Host message', async () => {
  const { registrations, disposers } = loadModule()
  await flush()
  deleteCalls.length = 0
  deleteReplies.push({ status: 500, body: { error: 'delete-failed', message: 'EBUSY: resource busy' } })

  const panel = registrations.find((r) => r.meta.name === 'main')
  mount(panel.Component({}))
  findAll(rerender(), (node) => node.props.className === 'dsh-sh-remove')[0].props.onClick()
  findAll(rerender(), (node) => node.props.className === 'dsh-sh-danger-btn')[0].props.onClick()
  await flush()

  const tree = rerender()
  assert.match(textOf(tree), /zh:removeFailed/)
  const bar = findAll(tree, (node) => node.props.className === 'dsh-sh-confirm')[0]
  assert.ok(bar, 'the failed delete leaves its bar in place')
  assert.equal(bar.props['data-kind'], 'error', 'the bar reports the failure, not a success')
  for (const dispose of disposers) dispose()
})

test('falls back to built-in Chinese copy when locale binding throws', async () => {
  const { registrations, disposers } = loadModule({ localeBinds: false })
  await flush()
  const panel = registrations.find((r) => r.meta.name === 'main')
  const text = textOf(panel.Component({}))
  assert.match(text, /会话健康/, 'reads the bundled dictionary, not the key')
  assert.doesNotMatch(text, /zh:panelTitle/, 'no raw keys leak through')
  for (const dispose of disposers) dispose()
})

test('every translation key the source uses exists in both dictionaries', () => {
  const dictBlock = SOURCE.slice(SOURCE.indexOf('const DICT ='), SOURCE.indexOf('const LEVELS'))
  const enBlock = dictBlock.slice(dictBlock.indexOf('en:'), dictBlock.indexOf('zh:'))
  const zhBlock = dictBlock.slice(dictBlock.indexOf('zh:'))

  const keys = new Set()
  for (const match of SOURCE.matchAll(/\bt\('(\w+)'\)/g)) keys.add(match[1])
  for (const match of SOURCE.matchAll(/\? '(\w+)' : /g)) keys.add(match[1])
  for (const match of SOURCE.matchAll(/: '(\w+)'\)/g)) keys.add(match[1])
  assert.ok(keys.size >= 10, `found the copy keys (${keys.size})`)

  const missing = []
  for (const key of keys) {
    const pattern = new RegExp(`(^|[\\s{,])${key}:`, 'm')
    if (!pattern.test(enBlock)) missing.push(`en.${key}`)
    if (!pattern.test(zhBlock)) missing.push(`zh.${key}`)
  }
  assert.deepEqual(missing, [], 'no translation key is missing')
})

let passed = 0
for (const [name, fn] of cases) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.log(`FAIL ${name}\n     ${error.message}`)
    process.exitCode = 1
  }
}
console.log(`\n${passed}/${cases.length} passed`)
process.exit(process.exitCode || 0)
