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

import { readdir, readFile, access, rm, stat, open } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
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

/**
 * A Session log is a stream of independent zstd frames, one JSON event per
 * line after decompression. The first frames hold the header and the title
 * events, so a bounded head read is enough to recover a title without
 * inflating a 90 MB log on every poll.
 */
const TITLE_HEAD_BYTES = 1024 * 1024
const TITLE_FRAME_LIMIT = 400
const MAX_TITLE_HYDRATE = 40

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Locate the zstd frame starts in a log head and decode up to a frame cap. */
function decompressLogHead(buffer, maxFrames = TITLE_FRAME_LIMIT) {
  const starts = []
  for (let index = 0; index + 4 <= buffer.length; index += 1) {
    if (
      buffer[index] === ZSTD_MAGIC[0]
      && buffer[index + 1] === ZSTD_MAGIC[1]
      && buffer[index + 2] === ZSTD_MAGIC[2]
      && buffer[index + 3] === ZSTD_MAGIC[3]
    ) starts.push(index)
  }
  if (starts.length === 0) return ''
  let text = ''
  const limit = Math.min(starts.length, maxFrames)
  for (let index = 0; index < limit; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      text += zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8')
    } catch {
      /* one unreadable frame must not hide the title in the next one */
    }
  }
  return text
}

/**
 * Fold the latest logged title out of decoded JSONL, falling back to the
 * first human message exactly like the host's deterministic fallback.
 */
function titleFromLogText(text) {
  return logFactsFromText(text).title
}

/** Title plus whether the log contains any human message (an empty draft has none). */
function logFactsFromText(text) {
  let latest
  let firstHuman
  let hasHuman = false
  for (const line of text.split('\n')) {
    if (line.length === 0) continue
    if (!line.includes('session/title') && !line.includes('user/message')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title.length > 0) latest = title
      continue
    }
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      hasHuman = true
      if (firstHuman !== undefined) continue
      const content = Array.isArray(event.data.content) ? event.data.content : []
      const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join(' ')
        .trim()
      if (text.length > 0) firstHuman = text.slice(0, 80)
    }
  }
  return { title: latest ?? firstHuman, hasHuman }
}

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
  // Services can register after this bundle applies, so a value captured here
  // may be undefined forever. Resolve lazily and keep the last working one:
  // the projection cache and workspace registry both become available a moment
  // after startup, and caching the early miss silently dropped every title and
  // the whole archived set.
  const services = {
    sessions: ctx.get('sessions'),
    sessionTitle: ctx.get('sessionTitle'),
    tokenMeter: ctx.get('tokenMeter'),
    projectionCache: ctx.get('sessionProjectionCache'),
    workspaceRegistry: ctx.get('workspaceRegistry'),
  }
  function service(name) {
    try {
      const value = ctx.get(name)
      if (value !== undefined) services[name] = value
    } catch {
      /* keep the last known good service */
    }
    return services[name]
  }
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
    const sessions = service('sessions')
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

  function cachedProjection(header, keys = CACHE_KEYS) {
    const projectionCache = service('sessionProjectionCache')
    if (!projectionCache) return undefined
    try {
      return projectionCache.cachedSnapshot(header, keys)
    } catch {
      return undefined
    }
  }

  /**
   * Titles recovered from the log itself, keyed by Session id. A persisted
   * projection cache is the cheap path, but it can be absent, stale, or
   * unusable for a lifecycle it does not match; the log is the authoritative
   * fallback and keeps the panel in step with the sidebar.
   */
  const logTitles = new Map()

  /** Read at most TITLE_HEAD_BYTES from a file without inflating the whole log. */
  async function readHead(path, bytes) {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(bytes)
      const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  }

  /** The Session's zstd log file, using the persistence location when it is known. */
  async function logFileOf(id, snapshots) {
    const snapshot = snapshots?.find((item) => String(item.header.id) === id)
    const located = snapshot?.location?.path
    if (typeof located === 'string' && located.length > 0) return located
    const dir = await sessionLogDir(id, snapshots)
    if (dir === undefined) return undefined
    try {
      const entries = await readdir(dir)
      const name = entries.find((entry) => entry.endsWith('.jsonl.zstd'))
      return name === undefined ? undefined : join(dir, name)
    } catch {
      return undefined
    }
  }

  /** Cached log facts, re-read only when the log file changed. */
  async function logFactsOf(id, snapshots) {
    let file
    try {
      file = await logFileOf(id, snapshots)
    } catch {
      return undefined
    }
    if (file === undefined) return undefined
    let info
    try {
      info = await stat(file)
    } catch {
      return undefined
    }
    const known = logTitles.get(id)
    if (known && known.mtimeMs === info.mtimeMs && known.size === info.size) return known
    let facts = { title: undefined, hasHuman: false }
    try {
      const head = await readHead(file, TITLE_HEAD_BYTES)
      facts = logFactsFromText(decompressLogHead(head))
    } catch {
      /* an unreadable log keeps the empty facts; the cache path may still know */
    }
    const entry = { mtimeMs: info.mtimeMs, size: info.size, ...facts }
    logTitles.set(id, entry)
    return entry
  }

  /**
   * Fill in what the projection cache could not provide: a missing title and,
   * for a stored draft that never received a human message, its blank flag.
   */
  async function hydrateTitles(rows, snapshots) {
    const missing = rows
      .filter((row) => (!row.title || row.blank === undefined) && row.archived !== true)
      .slice(0, MAX_TITLE_HYDRATE)
    await Promise.all(
      missing.map(async (row) => {
        const facts = await logFactsOf(row.id, snapshots)
        if (facts === undefined) return
        if (facts.title !== undefined && facts.title.length > 0) row.title = facts.title
        if (row.blank === undefined) row.blank = facts.hasHuman !== true
      }),
    )
    for (const row of rows) if (row.blank === undefined) row.blank = false
  }

  /**
   * Archived Sessions are hidden from every grouping surface, so they must not
   * appear here either: a handoff for an archived Session would only bounce the
   * user to an unrelated view. The registry keeps the authoritative archive set.
   */
  function archivedSet() {
    const set = new Set()
    const workspaceRegistry = service('workspaceRegistry')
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
    const sessionTitle = service('sessionTitle')
    const tokenMeter = service('tokenMeter')
    const projectionCache = service('sessionProjectionCache')
    const live = liveSessions()
    const archived = archivedSet()
    const rows = []
    let archivedHidden = 0

    for (const snapshot of snapshots) {
      const header = snapshot.header
      if (header.origin === 'subagent') continue

      const id = String(header.id)
      // An archived Session is still measured and still carries its archived
      // flag: the panel can show the tag, and the user can opt into the listing
      // instead of the row disappearing without an explanation.
      const archivedRow = archived.has(id)
      if (archivedRow) archivedHidden += 1
      const session = live.get(id)
      // Ask for each projection separately: one unusable key must not discard
      // a title that the cache can still serve.
      const cachedTitle = session ? undefined : cachedProjection(header, ['title'])
      const cachedPressure = session ? undefined : cachedProjection(header, ['contextPressure'])
      // A draft Session that never received a human message is listed as blank
      // by the sidebar; opening it creates a fresh empty Session, so the panel
      // must not offer it as a normal destination.
      const cachedMeta = session ? undefined : cachedProjection(header, ['sessionListMetadata'])
      let blank
      const listMeta = cachedMeta?.values?.sessionListMetadata
      if (listMeta && typeof listMeta === 'object' && typeof listMeta.blank === 'boolean') {
        blank = listMeta.blank
      }

      let title
      if (session && sessionTitle) {
        try {
          title = sessionTitle.get(session)?.title
        } catch {
          /* title is best effort */
        }
      }
      if (!title && cachedTitle) title = titleOf(cachedTitle.values?.title)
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
      if (!pressure && cachedPressure) {
        pressure = pressureOf(cachedPressure.values?.contextPressure)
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
        archived: archivedRow,
        blank,
      }

      rows.push(row)
    }

    // The projection cache can be missing or unusable for a stored lifecycle;
    // recover those titles from the log so the panel never disagrees with the
    // sidebar about whether a Session has a name.
    await hydrateTitles(rows, snapshots)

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
      // Archived rows follow every active row so the default listing keeps its
      // urgency order and the opt-in rows read as an appendix.
      const rank = (row) => (row.archived === true ? 2 : row.blank === true ? 1 : 0)
      const byArchive = rank(a) - rank(b)
      if (byArchive !== 0) return byArchive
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
      // The headline counts describe the rows the panel shows by default.
      // Archived rows are measured and tagged, but they are reported apart so
      // an archived 90 MB log cannot inflate the live danger count.
      counts: {
        total: rows.filter((row) => row.archived !== true && row.blank !== true).length,
        danger: rows.filter((row) => row.archived !== true && row.blank !== true && row.level === 'danger').length,
        warn: rows.filter((row) => row.archived !== true && row.blank !== true && row.level === 'warn').length,
        ok: rows.filter((row) => row.archived !== true && row.blank !== true && row.level === 'ok').length,
        archivedHidden,
        archivedTotal: rows.filter((row) => row.archived === true).length,
        blankTotal: rows.filter((row) => row.archived !== true && row.blank === true).length,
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
