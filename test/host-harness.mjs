/**
 * Offline harness: drives the Host half's apply() with stubbed services so the
 * grading and row-building logic can be checked without a DSH restart.
 *
 *   node test/host-harness.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, access } from 'node:fs/promises'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function makeCtx({ snapshots, live = [], titles = {}, pressures = {}, cached = {}, predecessor = {}, archived = [] }) {
  const routes = []
  const liveById = new Map(live.map((s) => [String(s.id), s]))
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
    get(key) {
      if (key === 'sessions') {
        return { list: () => [...liveById.values()] }
      }
      if (key === 'sessionTitle') {
        return {
          get(session) {
            const title = titles[String(session.id)]
            return title === undefined ? undefined : { title }
          },
        }
      }
      if (key === 'tokenMeter') {
        return {
          contextPressure(session) {
            return pressures[String(session.id)]
          },
        }
      }
      if (key === 'sessionProjectionCache') {
        return {
          cachedSnapshot(header) {
            const value = cached[String(header.id)]
            return value === undefined ? undefined : { asOfSeq: 0, values: value }
          },
          cachedPredecessorTitle(header) {
            const value = predecessor[String(header.id)]
            return value === undefined ? undefined : { asOfSeq: 0, values: { title: value } }
          },
        }
      }
      if (key === 'workspaceRegistry') {
        return { archivedSessionIds: [...archived] }
      }
      return undefined
    },
    sessionPersistence: {
      async list() {
        return snapshots
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          routes.splice(routes.indexOf(route), 1)
        }
      },
    },
  }
  return { ctx, routes }
}


/** The snapshot route regardless of registration order. */
function snapshotRouteOf(routes) {
  const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path.endsWith('/snapshot'))
  if (route === undefined) throw new Error('snapshot route missing')
  return route
}

const header = (id, extra = {}) => ({
  version: 4,
  id,
  createdAt: 1_700_000_000_000,
  isSeeded: false,
  cwd: 'D:/work',
  ...extra,
})

async function snapshotOf(options, config) {
  const { ctx, routes } = makeCtx(options)
  // Never let a test read this machine's real Session logs through the title
  // fallback; a case that exercises the log passes its own sessionsRoot.
  apply(ctx, { sessionsRoot: join(tmpdir(), 'session-health-no-sessions'), ...(config ?? {}) })
  assert.equal(routes.length, 4, 'snapshot, handoff template, delete and diagnostics routes are registered')
  const diagRoute = routes.find((candidate) => candidate.kind === 'exact' && candidate.path.endsWith('/diag'))
  assert.ok(diagRoute !== undefined, 'diagnostics route is registered')
  const posted = await diagRoute.resource(
    new Request(
      `http://x/plugin/session-health/snapshot/diag?stage=panel-click&detail=${encodeURIComponent(JSON.stringify({ sessionId: 's1', opened: true }))}`,
    ),
  )
  assert.equal(posted.status, 200, 'diagnostics accepts a report')
  const diagBody = await diagRoute.resource(new Request('http://x/plugin/session-health/snapshot/diag'))
  const diagJson = JSON.parse(await diagBody.text())
  assert.equal(diagJson.entries.length, 1, 'diagnostics keeps the reported entry')
  assert.equal(diagJson.entries[0].stage, 'panel-click', 'diagnostics keeps the stage')
  assert.deepEqual(diagJson.entries[0].detail, { sessionId: 's1', opened: true }, 'diagnostics keeps the detail')
  const response = await snapshotRouteOf(routes).resource(
    new Request('http://x/plugin/session-health/snapshot'),
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/json/)
  return { body: await response.json(), routes }
}

const cases = []
const test = (name, fn) => cases.push([name, fn])

test('grades log size into warn and danger', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-ok'), sizeBytes: 5 * 1024 * 1024, eventCount: 100 },
      { header: header('s-warn'), sizeBytes: 25 * 1024 * 1024, eventCount: 100 },
      { header: header('s-danger'), sizeBytes: 90 * 1024 * 1024, eventCount: 100 },
    ],
  })
  const byId = new Map(body.sessions.map((s) => [s.id, s]))
  assert.equal(byId.get('s-ok').level, 'ok')
  assert.equal(byId.get('s-warn').level, 'warn')
  assert.equal(byId.get('s-danger').level, 'danger')
  assert.equal(byId.get('s-danger').reasons[0].code, 'log')
  assert.equal(body.counts.danger, 1)
  assert.equal(body.counts.warn, 1)
  assert.equal(body.counts.ok, 1)
})

test('a danger row sorts above a warn row regardless of size', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('small-danger'), sizeBytes: 41 * 1024 * 1024, eventCount: 1 },
      { header: header('big-warn'), sizeBytes: 39 * 1024 * 1024, eventCount: 1 },
    ],
  })
  assert.equal(body.sessions[0].id, 'small-danger')
  assert.equal(body.sessions[1].id, 'big-warn')
})

test('falls back to a live Session seq when the snapshot omits eventCount', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-live'), sizeBytes: 1024 }],
    live: [{ id: 's-live', seq: 25_000 }],
  })
  assert.equal(body.sessions[0].eventCount, 25_000)
  assert.equal(body.sessions[0].level, 'danger')
  assert.equal(body.sessions[0].reasons[0].code, 'events')
})

test('reads a cold title from the projection cache', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-cold'), sizeBytes: 1024 }],
    cached: { 's-cold': { title: '冷会话标题' } },
  })
  assert.equal(body.sessions[0].title, '冷会话标题')
  assert.equal(body.sessions[0].live, false)
})

test('a title the projection cache cannot provide is recovered from the log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-titles-'))
  try {
    const id = 'session-logtitle'
    const dir = join(root, '--D-work--', id)
    await mkdir(dir, { recursive: true })
    const events = [
      { type: 'session', version: 4, id, createdAt: 1, cwd: 'D:/work', isSeeded: false },
      { type: 'session/title', seq: 17, data: { title: '日志里的标题', messageSeqs: [9], source: { kind: 'fallback' } } },
    ]
    const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
    const file = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(file, Buffer.concat(frames))
    const { body } = await snapshotOf(
      { snapshots: [{ header: header(id), sizeBytes: 1024, location: { path: file } }] },
      { sessionsRoot: root },
    )
    assert.equal(body.sessions[0].title, '日志里的标题', 'the logged title fills the empty cell')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a log without a title event falls back to its first human message', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-titles-'))
  try {
    const id = 'session-firstline'
    const dir = join(root, '--D-work--', id)
    await mkdir(dir, { recursive: true })
    const events = [
      { type: 'session', version: 4, id, createdAt: 1, cwd: 'D:/work', isSeeded: false },
      { type: 'user/message', seq: 9, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看一下这个报错' }] } },
    ]
    const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
    const file = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(file, Buffer.concat(frames))
    const { body } = await snapshotOf(
      { snapshots: [{ header: header(id), sizeBytes: 1024, location: { path: file } }] },
      { sessionsRoot: root },
    )
    assert.equal(body.sessions[0].title, '帮我看一下这个报错')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('falls back to a predecessor title when the record has none', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-fork'), sizeBytes: 1024 }],
    predecessor: { 's-fork': '前身标题' },
  })
  assert.equal(body.sessions[0].title, '前身标题')
})

test('accepts a record-shaped title projection', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-shape'), sizeBytes: 1024 }],
    cached: { 's-shape': { title: { title: '对象标题' } } },
  })
  assert.equal(body.sessions[0].title, '对象标题')
})

test('a live title outranks the cached one', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-live'), sizeBytes: 1024 }],
    live: [{ id: 's-live', seq: 10 }],
    titles: { 's-live': '实时标题' },
    cached: { 's-live': { title: '旧缓存标题' } },
  })
  assert.equal(body.sessions[0].title, '实时标题')
})

test('context pressure from a live Session grades and reports a ratio', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-hot'), sizeBytes: 1024 }],
    live: [{ id: 's-hot', seq: 10 }],
    pressures: { 's-hot': { pressureTokens: 900_000, contextWindow: 1_048_576 } },
  })
  const row = body.sessions[0]
  assert.equal(row.pressureTokens, 900_000)
  assert.equal(row.contextWindow, 1_048_576)
  assert.ok(Math.abs(row.pressureRatio - 900_000 / 1_048_576) < 1e-9)
  assert.equal(row.level, 'danger')
  assert.equal(row.reasons[0].code, 'pressure')
})

test('cold pressure comes from the cache and never yields NaN', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-cached'), sizeBytes: 1024 },
      { header: header('s-none'), sizeBytes: 1024 },
    ],
    cached: { 's-cached': { contextPressure: { pressureTokens: 500_000, contextWindow: 1_000_000 } } },
  })
  const byId = new Map(body.sessions.map((s) => [s.id, s]))
  assert.equal(byId.get('s-cached').pressureRatio, 0.5)
  assert.equal(byId.get('s-cached').level, 'ok')
  const none = byId.get('s-none')
  assert.equal(none.pressureRatio, undefined)
  assert.equal(none.pressureTokens, undefined)
  assert.ok(!Number.isNaN(none.pressureRatio))
})

test('a zero-token pressure reads as unmeasured, not as an empty context', async () => {
  const { body } = await snapshotOf({
    snapshots: [{ header: header('s-zero'), sizeBytes: 1024 }],
    live: [{ id: 's-zero', seq: 7 }],
    pressures: { 's-zero': { pressureTokens: 0, contextWindow: 1_000_000 } },
  })
  const row = body.sessions[0]
  assert.equal(row.pressureTokens, undefined)
  assert.equal(row.pressureRatio, undefined)
  assert.equal(row.level, 'ok')
})

test('subagent sessions are excluded from the listing', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-main'), sizeBytes: 1024 },
      { header: header('s-sub', { origin: 'subagent' }), sizeBytes: 1024 },
    ],
  })
  assert.deepEqual(
    body.sessions.map((s) => s.id),
    ['s-main'],
  )
  assert.equal(body.counts.total, 1)
})

test('counts rewind snapshot files nested under each revision directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-rewind-'))
  try {
    const id = 's-heavy'
    // Two revision directories, each holding a couple of files.
    for (const revision of ['100', '200']) {
      const dir = join(root, id, revision)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'a.txt'), 'x')
      await writeFile(join(dir, 'b.txt'), 'x')
    }
    await mkdir(join(root, id, '.pending'), { recursive: true })

    const { body } = await snapshotOf(
      { snapshots: [{ header: header(id), sizeBytes: 30 * 1024 * 1024 }] },
      { rewindRoot: root, warnSnapshots: 4, dangerSnapshots: 100 },
    )
    assert.equal(body.sessions[0].snapshotCount, 4)
    assert.equal(body.sessions[0].snapshotCountCapped, undefined)
    assert.equal(body.sessions[0].level, 'warn')
    assert.ok(body.sessions[0].reasons.some((r) => r.code === 'snapshots'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing rewind directory leaves snapshotCount undefined', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-rewind-'))
  try {
    const { body } = await snapshotOf(
      { snapshots: [{ header: header('s-nothing'), sizeBytes: 30 * 1024 * 1024 }] },
      { rewindRoot: root },
    )
    assert.equal(body.sessions[0].snapshotCount, undefined)
    assert.equal(body.sessions[0].level, 'warn', 'graded on log size only')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the snapshot walk stops at its budget instead of reading a huge tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-rewind-'))
  try {
    const id = 's-big'
    const dir = join(root, id, '100')
    await mkdir(dir, { recursive: true })
    for (let index = 0; index < 20; index += 1) await writeFile(join(dir, `${index}.txt`), 'x')

    const { body } = await snapshotOf(
      { snapshots: [{ header: header(id), sizeBytes: 30 * 1024 * 1024 }] },
      { rewindRoot: root, snapshotBudget: 5, warnSnapshots: 4, dangerSnapshots: 10 },
    )
    assert.equal(body.sessions[0].snapshotCount, 5)
    assert.equal(body.sessions[0].snapshotCountCapped, true, 'a capped walk is flagged')
    assert.equal(body.sessions[0].level, 'warn', 'a capped count still grades below danger')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('light rows are never walked on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-rewind-'))
  try {
    const dir = join(root, 's-light', '100')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'a.txt'), 'x')

    const { body } = await snapshotOf(
      { snapshots: [{ header: header('s-light'), sizeBytes: 1024 }] },
      { rewindRoot: root, warnSnapshots: 1, dangerSnapshots: 2 },
    )
    assert.equal(body.sessions[0].snapshotCount, undefined)
    assert.equal(body.sessions[0].level, 'ok')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('config overrides thresholds and rejects a wrong type', async () => {
  const { body } = await snapshotOf(
    { snapshots: [{ header: header('s-1'), sizeBytes: 3 * 1024 * 1024 }] },
    { warnBytes: 2 * 1024 * 1024, dangerBytes: 'nope' },
  )
  assert.equal(body.thresholds.warnBytes, 2 * 1024 * 1024)
  assert.equal(body.thresholds.dangerBytes, 40 * 1024 * 1024, 'a string keeps the default')
  assert.equal(body.sessions[0].level, 'warn')
})

test('the route rejects a write method', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [] })
  apply(ctx)
  const response = await routes[0].resource(
    new Request('http://x/plugin/session-health/snapshot', { method: 'POST' }),
  )
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'GET, HEAD')
})

test('HEAD returns the headers without a body', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [{ header: header('s-1'), sizeBytes: 1024 }] })
  apply(ctx)
  const response = await routes[0].resource(
    new Request('http://x/plugin/session-health/snapshot', { method: 'HEAD' }),
  )
  assert.equal(response.status, 200)
  assert.equal(await response.text(), '')
})

test('archived Sessions stay in the snapshot, flagged, but out of the headline counts', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-live'), sizeBytes: 50 * 1024 * 1024 },
      { header: header('s-archived'), sizeBytes: 90 * 1024 * 1024 },
    ],
    archived: ['s-archived'],
  })
  const byId = new Map(body.sessions.map((row) => [row.id, row]))
  assert.equal(byId.get('s-live').archived, false, 'an active row is explicitly not archived')
  assert.equal(byId.get('s-archived').archived, true, 'an archived row carries the flag')
  assert.equal(body.counts.total, 1, 'the default listing count covers active rows only')
  assert.equal(body.counts.danger, 1, 'the archived 90 MB row does not inflate the danger count')
  assert.equal(body.counts.archivedTotal, 1)
  assert.equal(body.counts.archivedHidden, 1, 'the legacy hidden counter still reports the same set')
})

test('services that register after apply are still used', async () => {
  const { ctx, routes } = makeCtx({
    snapshots: [{ header: header('s-late'), sizeBytes: 1024 }],
    cached: { 's-late': { title: '晚到的标题' } },
    archived: ['s-archived-late'],
  })
  const original = ctx.get
  let applied = false
  ctx.get = (key) => {
    // The bundle applies before these two services exist; later builds must
    // still see them instead of caching the startup miss forever.
    if (!applied && (key === 'sessionProjectionCache' || key === 'workspaceRegistry')) return undefined
    return original(key)
  }
  apply(ctx, { sessionsRoot: join(tmpdir(), 'session-health-no-sessions') })
  applied = true
  const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path.endsWith('/snapshot'))
  const body = await (await route.resource(new Request('http://x/plugin/session-health/snapshot'))).json()
  assert.equal(body.sessions[0].title, '晚到的标题', 'the late projection cache supplies the title')
})

test('an empty draft is flagged from the cache and kept out of the headline counts', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-draft'), sizeBytes: 400 },
      { header: header('s-named'), sizeBytes: 1024 },
    ],
    cached: { 's-draft': { sessionListMetadata: { blank: true, lastPromptAt: null } } },
  })
  const byId = new Map(body.sessions.map((row) => [row.id, row]))
  assert.equal(byId.get('s-draft').blank, true, 'the cache blank flag marks the draft')
  assert.equal(byId.get('s-named').blank, false, 'a stored Session without a cache hit is not a draft')
  assert.equal(body.counts.total, 1, 'the draft is excluded from the default count')
  assert.equal(body.counts.blankTotal, 1)
})

test('a log with no human message marks its Session as an empty draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sh-blank-'))
  try {
    const id = 'session-draft-log'
    const dir = join(root, '--D-work--', id)
    await mkdir(dir, { recursive: true })
    const events = [{ type: 'session', version: 4, id, createdAt: 1, cwd: 'D:/work', isSeeded: false }]
    const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
    const file = join(dir, 'session.v4.jsonl.zstd')
    await writeFile(file, Buffer.concat(frames))
    const { body } = await snapshotOf(
      { snapshots: [{ header: header(id), sizeBytes: 1024, location: { path: file } }] },
      { sessionsRoot: root },
    )
    assert.equal(body.sessions[0].blank, true, 'no human message means an empty draft')
    assert.equal(body.counts.blankTotal, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('archived rows sort after every active row', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-archived-danger'), sizeBytes: 90 * 1024 * 1024 },
      { header: header('s-active-ok'), sizeBytes: 1024 },
    ],
    archived: ['s-archived-danger'],
  })
  assert.deepEqual(
    body.sessions.map((row) => row.id),
    ['s-active-ok', 's-archived-danger'],
    'the archived danger row is appended instead of leading',
  )
})

test('empty drafts sort between active rows and archived rows', async () => {
  const { body } = await snapshotOf({
    snapshots: [
      { header: header('s-archived'), sizeBytes: 90 * 1024 * 1024 },
      { header: header('s-draft'), sizeBytes: 400 },
      { header: header('s-active'), sizeBytes: 1024 },
    ],
    archived: ['s-archived'],
    cached: { 's-draft': { sessionListMetadata: { blank: true } } },
  })
  assert.deepEqual(
    body.sessions.map((row) => row.id),
    ['s-active', 's-draft', 's-archived'],
    'a draft never outranks a real Session, and an archived row stays last',
  )
})

test('an unreadable archive set flags nothing', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [{ header: header('s-1'), sizeBytes: 1024 }] })
  const get = ctx.get
  ctx.get = (key) => {
    if (key === 'workspaceRegistry') {
      return {
        get archivedSessionIds() {
          throw new Error('registry closed')
        },
      }
    }
    return get(key)
  }
  apply(ctx)
  const body = await (await routes[0].resource(new Request('http://x/plugin/session-health/snapshot'))).json()
  assert.equal(body.sessions.length, 1, 'a throwing getter must not empty the panel')
  assert.equal(body.sessions[0].archived, false, 'nothing is labelled archived when the set is unreadable')
  assert.equal(body.counts.archivedHidden, 0)
  assert.equal(body.counts.archivedTotal, 0)
})

test('a listing failure surfaces as a 500 instead of throwing', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [] })
  ctx.sessionPersistence.list = async () => {
    throw new Error('boom')
  }
  apply(ctx)
  const response = await routes[0].resource(new Request('http://x/plugin/session-health/snapshot'))
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.error, 'snapshot-failed')
  assert.match(body.message, /boom/)
})

/** A minimal Node-style request/response pair for the handler-form route. */
function fakeExchange(method, body) {
  const req = new Readable({ read() {} })
  req.method = method
  if (body !== undefined) req.push(typeof body === 'string' ? body : JSON.stringify(body))
  req.push(null)
  const chunks = []
  const res = {
    statusCode: 0,
    headers: {},
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = headers
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk))
    },
    get text() {
      return Buffer.concat(chunks).toString('utf8')
    },
    get json() {
      return JSON.parse(this.text)
    },
  }
  return { req, res }
}

function deleteRouteOf(routes) {
  const route = routes.find((candidate) => candidate.kind === 'exact' && candidate.path.endsWith('/delete'))
  if (route === undefined) throw new Error('delete route missing')
  return route
}

/** Two temp trees shaped like one Session's on-disk footprint. */
async function deleteFixture() {
  const root = await mkdtemp(join(tmpdir(), 'session-health-del-'))
  const sessionsRoot = join(root, 'sessions')
  const rewindRoot = join(root, 'rewind')
  const projectionRoot = join(root, 'proj')
  const id = 'session-1111aaaa-2222-3333-4444-555566667777'
  await mkdir(join(sessionsRoot, '--D-work--', id), { recursive: true })
  await writeFile(join(sessionsRoot, '--D-work--', id, 'session.v4.jsonl.zstd'), 'x'.repeat(2048))
  await mkdir(join(rewindRoot, id, 'rev-1'), { recursive: true })
  await writeFile(join(rewindRoot, id, 'rev-1', 'file.txt'), 'y'.repeat(1024))
  await mkdir(projectionRoot, { recursive: true })
  await writeFile(join(projectionRoot, `${id}.json`), 'z'.repeat(256))
  return { root, sessionsRoot, rewindRoot, projectionRoot, id }
}

test('a delete removes the log, snapshots and projection and reports the bytes', async () => {
  const fixture = await deleteFixture()
  try {
    const { ctx, routes } = makeCtx({ snapshots: [{ header: header(fixture.id), sizeBytes: 2048 }] })
    apply(ctx, {
      sessionsRoot: fixture.sessionsRoot,
      rewindRoot: fixture.rewindRoot,
      projectionRoot: fixture.projectionRoot,
    })
    const { req, res } = fakeExchange('POST', { sessionId: fixture.id, confirm: true })
    await deleteRouteOf(routes).handler(req, res)
    assert.equal(res.statusCode, 200, res.text)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.removed.log, 2048, 'the log bytes are reported')
    assert.equal(res.json.removed.snapshots, 1024, 'the snapshot bytes are reported')
    assert.equal(res.json.removed.projection, 256, 'the projection bytes are reported')
    await assert.rejects(access(join(fixture.sessionsRoot, '--D-work--', fixture.id)), 'the log directory is gone')
    await assert.rejects(access(join(fixture.rewindRoot, fixture.id)), 'the snapshot directory is gone')
    await assert.rejects(access(join(fixture.projectionRoot, `${fixture.id}.json`)), 'the projection file is gone')
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('the delete route refuses anything but POST', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [] })
  apply(ctx)
  const { req, res } = fakeExchange('GET')
  await deleteRouteOf(routes).handler(req, res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
})

test('a delete needs an explicit confirmation', async () => {
  const fixture = await deleteFixture()
  try {
    const { ctx, routes } = makeCtx({ snapshots: [{ header: header(fixture.id), sizeBytes: 2048 }] })
    apply(ctx, {
      sessionsRoot: fixture.sessionsRoot,
      rewindRoot: fixture.rewindRoot,
      projectionRoot: fixture.projectionRoot,
    })
    const { req, res } = fakeExchange('POST', { sessionId: fixture.id })
    await deleteRouteOf(routes).handler(req, res)
    assert.equal(res.statusCode, 400)
    assert.equal(res.json.error, 'confirmation-required')
    await access(join(fixture.rewindRoot, fixture.id))
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('an open Session is not deleted behind its back', async () => {
  const fixture = await deleteFixture()
  try {
    const { ctx, routes } = makeCtx({
      snapshots: [{ header: header(fixture.id), sizeBytes: 2048 }],
      live: [{ id: fixture.id, seq: 10 }],
    })
    apply(ctx, {
      sessionsRoot: fixture.sessionsRoot,
      rewindRoot: fixture.rewindRoot,
      projectionRoot: fixture.projectionRoot,
    })
    const { req, res } = fakeExchange('POST', { sessionId: fixture.id, confirm: true })
    await deleteRouteOf(routes).handler(req, res)
    assert.equal(res.statusCode, 409, res.text)
    assert.equal(res.json.error, 'session-live')
    await access(join(fixture.sessionsRoot, '--D-work--', fixture.id))
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('a forced delete removes an open Session footprint', async () => {
  const fixture = await deleteFixture()
  try {
    const { ctx, routes } = makeCtx({
      snapshots: [{ header: header(fixture.id), sizeBytes: 2048 }],
      live: [{ id: fixture.id, seq: 10 }],
    })
    apply(ctx, {
      sessionsRoot: fixture.sessionsRoot,
      rewindRoot: fixture.rewindRoot,
      projectionRoot: fixture.projectionRoot,
    })
    const { req, res } = fakeExchange('POST', { sessionId: fixture.id, confirm: true, force: true })
    await deleteRouteOf(routes).handler(req, res)
    assert.equal(res.statusCode, 200, res.text)
    await assert.rejects(access(join(fixture.sessionsRoot, '--D-work--', fixture.id)))
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('a malformed Session id is rejected before any file is touched', async () => {
  const { ctx, routes } = makeCtx({ snapshots: [] })
  apply(ctx)
  const { req, res } = fakeExchange('POST', { sessionId: '../../etc', confirm: true })
  await deleteRouteOf(routes).handler(req, res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.json.error, 'invalid-session-id')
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
