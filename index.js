/**
 * Host half of the session-health bundle: measures every stored session and
 * serves one read-only JSON snapshot for the Client half to render.
 *
 * Measurements come from three places, cheapest first:
 *  - `sessionPersistence.list()`  → log bytes and event count (zero extra I/O)
 *  - `sessionProjectionCache`     → last known title and context pressure,
 *                                    including for cold sessions
 *  - `rewind-snapshots/<id>/`     → snapshot-directory explosion, sampled
 *                                    slowly and only for already-heavy rows
 */

import { readdir, readFile, access, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

export const name = 'session-health'

export const inject = ['sessionPersistence', 'webServer']

/**
 * The bundled handoff template. The asset keeps its original CJK filename
 * so the chat reference reads naturally; the constant holds that name once.
 */
export const HANDOFF_TEMPLATE_FILE = '项目交接单模板.md'

const TEMPLATE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'assets')

function handoffTemplatePath(settings) {
  const configured = typeof settings.handoffTemplatePath === 'string' ? settings.handoffTemplatePath.trim() : ''
  const source = configured.length > 0 ? configured : join(TEMPLATE_DIR, HANDOFF_TEMPLATE_FILE)
  return { source, bundled: configured.length === 0 }
}

async function handoffTemplateMeta(settings) {
  const { source, bundled } = handoffTemplatePath(settings)
  try {
    await access(source)
    return { available: true, source, bundled }
  } catch {
    return { available: false, source, bundled }
  }
}

const MB = 1024 * 1024

/** Read a small JSON request body; the delete route is the only writer. */
function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const DEFAULTS = {
  routePath: '/plugin/session-health/snapshot',
  cacheMs: 5000,
  warnBytes: 20 * MB,
  dangerBytes: 40 * MB,
  warnEvents: 10000,
  dangerEvents: 20000,
  warnSnapshots: 5000,
  dangerSnapshots: 10000,
  warnPressure: 0.65,
  dangerPressure: 0.85,
  rewindRoot: '',
  rewindSampleMs: 300000,
  snapshotBudget: 10000,
  handoffTemplatePath: '',
  sessionsRoot: '',
  projectionRoot: '',
  diagLimit: 40,
}

const LEVEL_WEIGHT = { danger: 0, warn: 1, ok: 2 }

const CACHE_KEYS = ['title', 'contextPressure', 'tokenUsage']

function settingsOf(config) {
  const merged = { ...DEFAULTS }
  if (config && typeof config === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      const value = config[key]
      if (value === undefined || value === null) continue
      if (typeof value === typeof DEFAULTS[key]) merged[key] = value
    }
  }
  return merged
}

function grade(row, settings) {
  const reasons = []
  let level = 'ok'
  const raise = (next) => {
    if (next === 'danger') level = 'danger'
    else if (next === 'warn' && level === 'ok') level = 'warn'
  }

  if (typeof row.sizeBytes === 'number') {
    if (row.sizeBytes >= settings.dangerBytes) {
      raise('danger')
      reasons.push({ code: 'log', level: 'danger', value: row.sizeBytes })
    } else if (row.sizeBytes >= settings.warnBytes) {
      raise('warn')
      reasons.push({ code: 'log', level: 'warn', value: row.sizeBytes })
    }
  }

  if (typeof row.eventCount === 'number') {
    if (row.eventCount >= settings.dangerEvents) {
      raise('danger')
      reasons.push({ code: 'events', level: 'danger', value: row.eventCount })
    } else if (row.eventCount >= settings.warnEvents) {
      raise('warn')
      reasons.push({ code: 'events', level: 'warn', value: row.eventCount })
    }
  }

  if (typeof row.snapshotCount === 'number') {
    if (row.snapshotCount >= settings.dangerSnapshots) {
      raise('danger')
      reasons.push({ code: 'snapshots', level: 'danger', value: row.snapshotCount })
    } else if (row.snapshotCount >= settings.warnSnapshots) {
      raise('warn')
      reasons.push({ code: 'snapshots', level: 'warn', value: row.snapshotCount })
    }
  }

  if (typeof row.pressureRatio === 'number' && Number.isFinite(row.pressureRatio)) {
    if (row.pressureRatio >= settings.dangerPressure) {
      raise('danger')
      reasons.push({ code: 'pressure', level: 'danger', value: row.pressureRatio })
    } else if (row.pressureRatio >= settings.warnPressure) {
      raise('warn')
      reasons.push({ code: 'pressure', level: 'warn', value: row.pressureRatio })
    }
  }

  return { level, reasons }
}

/** A projection value may be the bare string or a record carrying `title`. */
function titleOf(value) {
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  if (value && typeof value === 'object') {
    const title = value.title ?? value.text ?? value.value
    if (typeof title === 'string' && title.length > 0) return title
  }
  return undefined
}

function pressureOf(value) {
  if (!value || typeof value !== 'object') return undefined
  const tokens = value.pressureTokens ?? value.tokens
  const window = value.contextWindow ?? value.window
  // A zero-token pressure means "no request measured yet", not "0% full"; the
  // panel must say so instead of drawing an empty meter.
  if (typeof tokens !== 'number' || typeof window !== 'number') return undefined
  if (tokens <= 0 || window <= 0) return undefined
  return { tokens, window }
}

export function apply(ctx, config) {
  const settings = settingsOf(config)
  const sessions = ctx.get('sessions')
  const sessionTitle = ctx.get('sessionTitle')
  const tokenMeter = ctx.get('tokenMeter')
  const projectionCache = ctx.get('sessionProjectionCache')
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const rewindRoot = settings.rewindRoot || join(homedir(), '.dsh', 'rewind-snapshots')
  const sessionsRoot = settings.sessionsRoot || join(homedir(), '.dsh', 'sessions')
  const projectionRoot =
    settings.projectionRoot || join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')

  let cache = null
  let cacheAt = 0
  let pending = null

  /**
   * The desktop shell hides the renderer console, so the Client half posts its
   * dispatch pipeline into this ring buffer and the panel (or a support report)
   * can read it back through GET <routePath>/diag.
   */
  const diagEntries = []

  function recordDiag(entry) {
    diagEntries.push({ ...entry, at: Date.now() })
    const limit = Math.max(1, settings.diagLimit)
    while (diagEntries.length > limit) diagEntries.shift()
  }

  /** id -> { count, at }; sampled on a slow cadence, never per poll. */
  const snapshotCounts = new Map()

  function liveSessions() {
    const map = new Map()
    if (!sessions) return map
    try {
      for (const session of sessions.list()) map.set(String(session.id), session)
    } catch {
      /* a listing failure must not break the snapshot */
    }
    return map
  }

  /**
   * Snapshot directories nest one level per revision, so the meaningful number
   * is the file count below the Session's directory, not its top-level entry
   * count. The walk stops at a budget: any value at or past the danger
   * threshold grades the same way, and a huge tree must not stall a poll. A
   * capped walk reports `capped`, so the UI can say "10,000+" instead of
   * pretending the count is exact.
   */
  async function countSnapshots(id) {
    const root = join(rewindRoot, id)
    const budget = settings.snapshotBudget
    const stack = [root]
    let files = 0
    let reached = false
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
        reached = true
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(join(current, entry.name))
        } else {
          files += 1
          if (files >= budget) return { count: files, capped: true }
        }
      }
    }
    return reached ? { count: files, capped: false } : undefined
  }

  /** Refresh snapshot counts only for rows already heavy enough to matter. */
  async function sampleSnapshots(candidates) {
    const now = Date.now()
    await Promise.all(
      candidates.map(async (id) => {
        const known = snapshotCounts.get(id)
        if (known && now - known.at < settings.rewindSampleMs) return
        const measured = await countSnapshots(id)
        if (measured) snapshotCounts.set(id, { count: measured.count, capped: measured.capped, at: now })
      }),
    )
  }

  function cachedProjection(header) {
    if (!projectionCache) return undefined
    try {
      return projectionCache.cachedSnapshot(header, CACHE_KEYS)
    } catch {
      return undefined
    }
  }

  /**
   * Archived Sessions are hidden from every grouping surface, so they must not
   * appear here either: a handoff for an archived Session would only bounce the
   * user to an unrelated view. The registry keeps the authoritative archive set.
   */
  function archivedSet() {
    const set = new Set()
    if (!workspaceRegistry) return set
    try {
      const ids = workspaceRegistry.archivedSessionIds
      if (Array.isArray(ids)) for (const id of ids) set.add(String(id))
    } catch {
      /* an unreadable archive set must not hide every Session */
    }
    return set
  }

  async function build() {
    const snapshots = await ctx.sessionPersistence.list()
    const live = liveSessions()
    const archived = archivedSet()
    const rows = []
    let archivedHidden = 0

    for (const snapshot of snapshots) {
      const header = snapshot.header
      if (header.origin === 'subagent') continue

      const id = String(header.id)
      if (archived.has(id)) {
        archivedHidden += 1
        continue
      }
      const session = live.get(id)
      const cached = session ? undefined : cachedProjection(header)

      let title
      if (session && sessionTitle) {
        try {
          title = sessionTitle.get(session)?.title
        } catch {
          /* title is best effort */
        }
      }
      if (!title && cached) title = titleOf(cached.values?.title)
      if (!title && projectionCache) {
        try {
          title = titleOf(projectionCache.cachedPredecessorTitle(header)?.values?.title)
        } catch {
          /* predecessor title is a hint only */
        }
      }

      let pressure
      if (session && tokenMeter) {
        try {
          pressure = pressureOf(tokenMeter.contextPressure(session))
        } catch {
          /* pressure is best effort */
        }
      }
      if (!pressure && cached) {
        pressure = pressureOf(cached.values?.contextPressure)
      }

      // A live Session's log offset is the exact count of its own events; a
      // cold snapshot may omit the field, in which case the size stands alone.
      const eventCount =
        typeof snapshot.eventCount === 'number'
          ? snapshot.eventCount
          : session && typeof session.seq === 'number'
            ? session.seq
            : undefined

      const row = {
        id,
        title,
        cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
        createdAt: header.createdAt,
        sizeBytes: snapshot.sizeBytes,
        eventCount,
        pressureTokens: pressure?.tokens,
        contextWindow: pressure?.window,
        pressureRatio: pressure ? pressure.tokens / pressure.window : undefined,
        live: session !== undefined,
        snapshotCount: snapshotCounts.get(id)?.count,
      }

      rows.push(row)
    }

    // Only heavy rows are worth a directory read; everything else keeps its
    // last sampled value, so a poll never turns into 200 readdir calls.
    const heavy = rows.filter((row) => typeof row.sizeBytes === 'number' && row.sizeBytes >= settings.warnBytes)
    await sampleSnapshots(heavy.map((row) => row.id))
    for (const row of rows) {
      const known = snapshotCounts.get(row.id)
      if (known) {
        row.snapshotCount = known.count
        if (known.capped) row.snapshotCountCapped = true
      }
    }

    for (const row of rows) {
      const graded = grade(row, settings)
      row.level = graded.level
      row.reasons = graded.reasons
    }

    rows.sort((a, b) => {
      const byLevel = LEVEL_WEIGHT[a.level] - LEVEL_WEIGHT[b.level]
      if (byLevel !== 0) return byLevel
      return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)
    })

    return {
      generatedAt: Date.now(),
      handoff: {
        ...(await handoffTemplateMeta(settings)),
        route: `${settings.routePath.replace(/\/+$/, '')}/handoff-template`,
      },
      thresholds: {
        warnBytes: settings.warnBytes,
        dangerBytes: settings.dangerBytes,
        warnEvents: settings.warnEvents,
        dangerEvents: settings.dangerEvents,
        warnSnapshots: settings.warnSnapshots,
        dangerSnapshots: settings.dangerSnapshots,
        warnPressure: settings.warnPressure,
        dangerPressure: settings.dangerPressure,
      },
      counts: {
        total: rows.length,
        danger: rows.filter((row) => row.level === 'danger').length,
        warn: rows.filter((row) => row.level === 'warn').length,
        ok: rows.filter((row) => row.level === 'ok').length,
        archivedHidden,
      },
      sessions: rows,
    }
  }

  async function snapshot() {
    const now = Date.now()
    if (cache && now - cacheAt < settings.cacheMs) return cache
    if (pending) return pending
    pending = build()
      .then((value) => {
        cache = value
        cacheAt = Date.now()
        return value
      })
      .finally(() => {
        pending = null
      })
    return pending
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: settings.routePath,
        resource: async (request) => {
          const method = (request?.method ?? 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            return new Response('method not allowed', {
              status: 405,
              headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
            })
          }

          let body
          try {
            body = await snapshot()
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: 'snapshot-failed',
                message: String(error?.message ?? error),
              }),
              {
                status: 500,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                },
              },
            )
          }

          return new Response(method === 'HEAD' ? null : JSON.stringify(body), {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      }),
    'session-health: snapshot route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${settings.routePath.replace(/\/+$/, '')}/handoff-template`,
        resource: async (request) => {
          const method = (request?.method ?? 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            return new Response('method not allowed', {
              status: 405,
              headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
            })
          }
          const { source } = handoffTemplatePath(settings)
          try {
            const body = await readFile(source)
            return new Response(method === 'HEAD' ? null : body, {
              headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(HANDOFF_TEMPLATE_FILE)}`,
                'cache-control': 'no-store',
              },
            })
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: 'handoff-template-unavailable',
                message: String(error?.message ?? error),
                source,
              }),
              { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } },
            )
          }
        },
      }),
    'session-health: handoff template route',
  )

  /**
   * Resolve the directory that holds one Session's log. The persistence
   * snapshot names the exact file, which is both cheaper and generation-safe;
   * a Session whose snapshot is gone is located by scanning the sessions root
   * one level deep, because project directories are named after their path.
   */
  async function sessionLogDir(id, snapshots) {
    const snapshot = snapshots?.find((item) => String(item.header.id) === id)
    const path = snapshot?.location?.path
    if (typeof path === 'string' && path.length > 0) return dirname(path)
    const root = sessionsRoot
    let projects
    try {
      projects = await readdir(root, { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const candidate = join(root, project.name, id)
      try {
        await access(candidate)
        return candidate
      } catch {
        /* keep scanning: the Session may live under another project */
      }
    }
    return undefined
  }

  async function deleteSession(id, force) {
    let snapshots
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch {
      snapshots = undefined
    }

    // A Session the host still holds in memory would write its log back on the
    // next turn, so deleting it silently would only look like it worked.
    if (!force && liveSessions().has(id)) {
      recordDiag({ stage: 'delete-session-live', detail: { sessionId: id } })
      return { sessionId: id, live: true, removed: {}, failed: [] }
    }

    const logDir = await sessionLogDir(id, snapshots)
    const snapshotDir = join(rewindRoot, id)
    const projectionFile = join(projectionRoot, `${id}.json`)

    const targets = [
      ['log', logDir],
      ['snapshots', snapshotDir],
      ['projection', projectionFile],
    ]
    const removed = {}
    const failed = []
    for (const [key, target] of targets) {
      if (target === undefined) {
        removed[key] = 0
        continue
      }
      let bytes = 0
      try {
        bytes = await directoryBytes(target)
      } catch {
        bytes = 0
      }
      try {
        await rm(target, { recursive: true, force: true })
        removed[key] = bytes
      } catch (error) {
        failed.push({ target: key, message: String(error?.message ?? error) })
      }
    }

    snapshotCounts.delete(id)
    cache = null
    cacheAt = 0
    recordDiag({ stage: 'delete-session', detail: { sessionId: id, removed, failed } })
    return { sessionId: id, removed, failed }
  }

  /** Best-effort byte total, used only to report how much a delete reclaimed. */
  async function directoryBytes(target) {
    const stack = [target]
    let total = 0
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch {
        // A plain file (the projection cache) is measured directly.
        try {
          const { size } = await stat(current)
          total += size
        } catch {
          /* already gone */
        }
        continue
      }
      for (const entry of entries) {
        const next = join(current, entry.name)
        if (entry.isDirectory()) stack.push(next)
        else {
          try {
            total += (await stat(next)).size
          } catch {
            /* raced with the removal */
          }
        }
      }
    }
    return total
  }

  /**
   * Manual deletion route. A packet-scoped `resource` route only ever sees
   * GET/HEAD, so deletion needs the raw `handler` form, which owns the whole
   * request and can therefore take a POST with a JSON body.
   */
  ctx.effect(
    () => {
      const base = settings.routePath.replace(/\/+$/, '')
      return ctx.webServer.register({
        kind: 'exact',
        path: `${base}/delete`,
        handler: async (req, res) => {
          const reply = (status, body) => {
            const text = JSON.stringify(body)
            res.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'content-length': Buffer.byteLength(text),
            })
            res.end(text)
          }

          if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
            res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
            res.end()
            return
          }

          let payload
          try {
            payload = JSON.parse(await readBody(req))
          } catch (error) {
            reply(400, { error: 'invalid-body', message: String(error?.message ?? error) })
            return
          }

          const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
          if (!/^session-[0-9a-fA-F-]{8,}$/.test(sessionId)) {
            reply(400, { error: 'invalid-session-id' })
            return
          }
          if (payload?.confirm !== true) {
            reply(400, { error: 'confirmation-required' })
            return
          }

          try {
            const result = await deleteSession(sessionId, payload?.force === true)
            if (result.live) {
              reply(409, {
                error: 'session-live',
                message: 'The Session is still open in this window; close it first or confirm a forced delete.',
                ...result,
              })
              return
            }
            reply(result.failed.length > 0 ? 500 : 200, { ok: result.failed.length === 0, ...result })
          } catch (error) {
            reply(500, { error: 'delete-failed', message: String(error?.message ?? error) })
          }
        },
      })
    },
    'session-health: delete route',
  )

  ctx.effect(
    () => {
      const base = settings.routePath.endsWith('/')
        ? settings.routePath.slice(0, -1)
        : settings.routePath
      return ctx.webServer.register({
        kind: 'exact',
        path: `${base}/diag`,
        resource: async (request) => {
          const method = (request?.method ?? 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            return new Response('method not allowed', {
              status: 405,
              headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
            })
          }
          // Packet-scoped routes only accept GET/HEAD, so a report rides in the
          // query string: ?stage=<name>&detail=<urlencoded json>.
          let url
          try {
            url = new URL(request.url)
          } catch {
            url = null
          }
          const stage = url?.searchParams.get('stage')
          if (typeof stage === 'string' && stage.length > 0) {
            let detail = null
            const raw = url.searchParams.get('detail')
            if (typeof raw === 'string' && raw.length > 0) {
              try {
                detail = JSON.parse(raw)
              } catch {
                detail = raw.slice(0, 400)
              }
            }
            recordDiag({ stage: stage.slice(0, 80), detail })
          }
          const body = JSON.stringify({ entries: diagEntries })
          return new Response(method === 'HEAD' ? null : body, {
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      })
    },
    'session-health: dispatch diagnostics route',
  )
}
