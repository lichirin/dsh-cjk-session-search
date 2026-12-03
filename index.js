/**
 * dsh-cjk-session-search — a `ctx.sessionQuery` provider that lets the Web
 * sidebar search match Chinese (and any CJK) message content.
 *
 * The shipped provider indexes with SQLite FTS5 `unicode61`, which treats a run
 * of Han characters between punctuation as one token. Chinese has no spaces, so
 * a whole sentence becomes a single token and ordinary word queries never
 * match. This provider keeps the same service contract but ranks with literal
 * substring containment, which behaves the same in every script.
 *
 * Only `searchSessions` and `searchEvents` are overridden; every exact read,
 * filter, and lineage trace is inherited from the official engine.
 *
 * @module dsh-cjk-session-search
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

/**
 * Resolve bundled DSH packages from the running installation. The profile's
 * node_modules holds only third-party bundles, so a bare specifier cannot see
 * `@deepseek-ai/*`; the installation anchor always can.
 */
const requireFromInstall = createRequire(path.join(process.env.DSH_INSTALL_DIR ?? process.cwd(), 'package.json'))

const sessionQuery = requireFromInstall('@deepseek-ai/dsh-session-query')
const schemastery = requireFromInstall('@deepseek-ai/schemastery')

const {
  SessionQueryEngine,
  SessionQueryError,
  SessionSearchCursor,
  buildSessionEventSearchDocuments,
  extractSessionEventText,
  readColdSessionLog,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
  filterSessionResults,
} = sessionQuery

const z = schemastery.default ?? schemastery

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const EVENT_CANDIDATE_CAP = 5000
const SNIPPET_CHARS = 240
const REFRESH_INTERVAL_MS = 2000
/**
 * How long one index pass may run before yielding. Decompressing the whole
 * corpus costs seconds, so a pass is budgeted and repeated instead of run to
 * completion: recent sessions land in the first pass and the older tail fills
 * in behind the user.
 */
const FIRST_PASS_BUDGET_MS = 800
const REFRESH_BUDGET_MS = 600
/** The sidebar calls listSessions and then two search pages within milliseconds. */
const RECORD_CACHE_MS = 1500
/** Sessions ranked per request; enough for the sidebar's two pages plus retries. */
const RANKED_CACHE_SIZE = 60
const RANKED_CACHE_MS = 10_000

/** Index conversational text, not tool payloads, which dominate storage and add no recall. */
const DEFAULT_TYPES = ['user/message', 'assistant/message', 'tool/call', 'todo/write']

export const Config = z.object({
  path: z.string().required(),
  defaultLimit: z.number().step(1).min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  maxLimit: z.number().step(1).min(1).max(MAX_LIMIT).default(MAX_LIMIT),
  snippetChars: z.number().step(1).min(1).default(SNIPPET_CHARS),
  types: z.array(z.string()).default(DEFAULT_TYPES),
  /** Build the derived index in the background at activation instead of on the first search. */
  warmOnStartup: z.boolean().default(true),
})

function normalizeQuery(query) {
  if (typeof query !== 'string') {
    throw new SessionQueryError('session search query must be a string', 'SESSION_QUERY_INVALID_QUERY')
  }
  const trimmed = query.trim()
  if (trimmed.length === 0) {
    throw new SessionQueryError('session search query must not be empty', 'SESSION_QUERY_INVALID_QUERY')
  }
  return trimmed
}

function queryParts(query) {
  const parts = query.toLowerCase().split(/\s+/u).filter(Boolean)
  if (parts.length === 0) {
    throw new SessionQueryError('session search query must contain non-whitespace text', 'SESSION_QUERY_INVALID_QUERY')
  }
  return parts
}

function resolveLimit(requested, config) {
  const limit = requested ?? config.defaultLimit
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new SessionQueryError('session search limit must be a positive safe integer', 'SESSION_QUERY_INVALID_LIMIT')
  }
  if (limit > config.maxLimit) {
    throw new SessionQueryError(
      `session search limit ${limit} exceeds the configured maximum ${config.maxLimit}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return limit
}

/** Deterministic relevance: more occurrences first, then shorter documents. */
function scoreOf(text, parts) {
  const lower = text.toLowerCase()
  let total = 0
  for (const part of parts) {
    let at = 0
    for (;;) {
      const found = lower.indexOf(part, at)
      if (found < 0) break
      total += 1
      at = found + part.length
    }
  }
  return total
}

/** Excerpt centered on the first match, bounded to `maxChars` code points. */
function makeSnippet(text, parts, maxChars) {
  const characters = Array.from(text)
  if (characters.length <= maxChars) return text
  const lower = text.toLowerCase()
  let first = -1
  for (const part of parts) {
    const at = lower.indexOf(part)
    if (at >= 0 && (first < 0 || at < first)) first = at
  }
  const matched = first < 0 ? 0 : Array.from(text.slice(0, first)).length
  const start = Math.max(0, matched - Math.floor(maxChars / 3))
  return characters.slice(start, start + maxChars).join('')
}

function fingerprintOf(query, sessionFilters, eventFilters) {
  return JSON.stringify([query, sessionFilters ?? null, eventFilters ?? null])
}

function cursorValue(payload) {
  return SessionSearchCursor(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
}

function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Number.isSafeInteger(parsed.offset)) throw new Error('shape')
    return parsed
  } catch {
    throw new SessionQueryError('session search cursor is not decodable', 'SESSION_QUERY_INVALID_CURSOR')
  }
}

/**
 * Concrete `sessionQuery` provider: literal substring ranking over a derived
 * SQLite index, inheriting every exact read from the official engine.
 */
export default class CjkSessionQueryEngine extends SessionQueryEngine {
  static inject = ['sessions']
  static Config = Config

  constructor(ctx, config) {
    super(ctx, config)
    this.config = config
    this._db = undefined
    this._statements = {}
    this._generation = 0
    this._ready = undefined
    this._refreshing = undefined
    this._lastRefresh = 0
    this._records = undefined
    this._recordsAt = 0
    this._ranked = undefined
    this._building = false
    this._closed = false

    ctx.effect(() => () => this.close(), 'cjkSessionSearch.close')
    if (config.warmOnStartup) queueMicrotask(() => { this._ensureIndexed().catch(() => {}) })
  }

  /**
   * Serve listings from the shared cache so the host's own authorization read
   * does not walk every stored log again for each search.
   */
  async listSessions(signal) {
    return this._listRecords(signal)
  }

  async searchSessions(request, exec) {
    const signal = exec?.signal
    const query = normalizeQuery(request?.query)
    const parts = queryParts(query)
    const limit = resolveLimit(request?.limit, this.config)
    const sessionFilters = materializeSessionResultFilters(request?.sessionFilters ?? [])
    const eventFilters = materializeSessionEventResultFilters(request?.eventFilters ?? [])
    const fingerprint = fingerprintOf(query, sessionFilters, eventFilters)
    const offset = request?.cursor === undefined
      ? 0
      : this._readCursor(request.cursor, fingerprint, query, limit)

    // A cold index must finish before answering, otherwise the first search
    // silently returns nothing and the user retypes the query. The full build
    // happens once per launch and is reused afterwards.
    await this._ensureIndexed()
    void this._refresh().catch(() => {})
    signal?.throwIfAborted()

    const records = filterSessionResults(await this._listRecords(signal), sessionFilters)
    if (records.length === 0) return { items: [] }
    const byId = new Map(records.map(record => [record.header.id, record]))

    const clauses = parts.map(() => 'instr(lower(text), ?) > 0')
    const params = parts.map(part => part.toLowerCase())
    this._restrict(clauses, params, eventFilters)
    if (sessionFilters.length > 0) {
      const ids = records.map(record => record.header.id)
      clauses.push(`session_id IN (${ids.map(() => '?').join(', ')})`)
      params.push(...ids)
    }

    // The sidebar asks for page 1 and then page 2 of the same query. Ranking
    // twice costs a second full scan, so the ranked list is kept and sliced.
    const ranked = this._rankedPage(fingerprint, parts, clauses, params, limit, offset)
    if (signal?.aborted) signal.throwIfAborted()

    const items = []
    for (const best of ranked) {
      const record = byId.get(best.session_id)
      if (record === undefined) continue
      items.push({
        header: record.header,
        live: record.live,
        persisted: record.persisted,
        ...record.formatStatus === undefined ? {} : { formatStatus: record.formatStatus },
        bestMatch: {
          sessionId: best.session_id,
          seq: best.seq,
          type: best.type,
          time: best.time,
          surface: best.surface,
          snippet: makeSnippet(best.text, parts, this.config.snippetChars),
        },
      })
    }

    const consumed = offset + ranked.length
    const total = this._rankedTotal(fingerprint)
    return {
      items,
      ...consumed >= total
        ? {}
        : { nextCursor: cursorValue({ offset: consumed, fingerprint, query, limit, generation: this._generation }) },
    }
  }

  /**
   * Ranked session list for one request, cached across its pages.
   *
   * `limit` caps how many pages a single request can walk; the sidebar needs
   * about two. Reusing the ranking keeps page 2 free and makes a retry after
   * a stale cursor cheap.
   */
  _rankedPage(fingerprint, parts, clauses, params, limit, offset) {
    const cached = this._ranked
    const fresh = cached !== undefined
      && cached.fingerprint === fingerprint
      && Date.now() - cached.at < RANKED_CACHE_MS
    if (!fresh) {
      const rows = this._db.prepare(
        `WITH matched AS (
           SELECT session_id, seq, type, time, surface, text,
                  count(*) OVER (PARTITION BY session_id) AS hits,
                  row_number() OVER (
                    PARTITION BY session_id ORDER BY length(text) ASC, time DESC, seq DESC
                  ) AS rank
           FROM docs
           WHERE ${clauses.join(' AND ')}
         )
         SELECT session_id, seq, type, time, surface, text, hits
         FROM matched WHERE rank = 1
         ORDER BY hits DESC, time DESC, session_id ASC
         LIMIT ${RANKED_CACHE_SIZE}`,
      ).all(...params)
      this._ranked = { fingerprint, at: Date.now(), rows }
    }
    return this._ranked.rows.slice(offset, offset + limit)
  }

  _rankedTotal(fingerprint) {
    return this._ranked?.fingerprint === fingerprint ? this._ranked.rows.length : 0
  }

  /** Corpus listing shared with the host's own authorization read. */
  async _listRecords(signal) {
    if (this._records !== undefined && Date.now() - this._recordsAt < RECORD_CACHE_MS) return this._records
    const records = await this._listFresh(signal)
    this._records = records
    this._recordsAt = Date.now()
    return records
  }

  async _listFresh(signal) {
    return super.listSessions(signal)
  }

  async searchEvents(request, exec) {
    const signal = exec?.signal
    const query = normalizeQuery(request?.query)
    const parts = queryParts(query)
    const limit = resolveLimit(request?.limit, this.config)
    const filters = materializeSessionEventResultFilters(request?.filters ?? [])
    const fingerprint = fingerprintOf(query, undefined, filters)
    const offset = request?.cursor === undefined
      ? 0
      : this._readCursor(request.cursor, fingerprint, query, limit)

    const sessionId = request?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SessionQueryError('session event search requires a sessionId', 'SESSION_QUERY_INVALID_FILTER')
    }

    await this._ensureIndexed()
    void this._refresh().catch(() => {})
    signal?.throwIfAborted()

    const records = await this._listRecords(signal)
    const record = records.find(candidate => candidate.header.id === sessionId)
    if (record === undefined) {
      throw new SessionQueryError(`session "${sessionId}" was not found`, 'SESSION_QUERY_SESSION_NOT_FOUND')
    }

    const clauses = parts.map(() => 'instr(lower(text), ?) > 0')
    const params = parts.map(part => part.toLowerCase())
    clauses.push('session_id = ?')
    params.push(sessionId)
    this._restrict(clauses, params, filters)

    const rows = this._db.prepare(
      `SELECT session_id, seq, type, time, surface, text FROM docs
       WHERE ${clauses.join(' AND ')}
       LIMIT ${EVENT_CANDIDATE_CAP}`,
    ).all(...params)

    const ranked = rows
      .map(row => ({ row, score: scoreOf(row.text, parts) }))
      .sort((a, b) => b.score - a.score
        || a.row.text.length - b.row.text.length
        || b.row.time - a.row.time
        || b.row.seq - a.row.seq)

    const page = ranked.slice(offset, offset + limit)
    return {
      items: page.map(({ row }) => ({
        sessionId: row.session_id,
        seq: row.seq,
        type: row.type,
        time: row.time,
        surface: row.surface,
        snippet: makeSnippet(row.text, parts, this.config.snippetChars),
      })),
      ...offset + page.length >= ranked.length
        ? {}
        : {
            nextCursor: cursorValue({
              offset: offset + page.length,
              fingerprint,
              query,
              limit,
              generation: this._generation,
            }),
          },
      session: record.header,
    }
  }

  _readCursor(cursor, fingerprint, query, limit) {
    const decoded = decodeCursor(cursor)
    if (decoded.fingerprint !== fingerprint || decoded.query !== query || decoded.limit !== limit) {
      throw new SessionQueryError('session search cursor does not belong to this request', 'SESSION_QUERY_INVALID_CURSOR')
    }
    // Offsets stay valid while the cached ranking they came from is still in
    // use. The live session grows during typing, so failing every cursor whose
    // generation moved made the sidebar retry the whole search repeatedly.
    const ranked = this._ranked
    if (ranked === undefined || ranked.fingerprint !== fingerprint) {
      throw new SessionQueryError('session search corpus changed between pages', 'SESSION_QUERY_STALE_CURSOR')
    }
    return decoded.offset
  }

  /** Append metadata clauses from the host's event filters; `params` stays in SQL order. */
  _restrict(clauses, params, filters) {
    for (const filter of filters) {
      switch (filter.kind) {
        case 'type':
          clauses.push(`type IN (${filter.values.map(() => '?').join(', ')})`)
          params.push(...filter.values)
          break
        case 'surface':
          clauses.push(`surface IN (${filter.values.map(() => '?').join(', ')})`)
          params.push(...filter.values)
          break
        case 'seq':
          if (filter.from !== undefined) { clauses.push('seq >= ?'); params.push(filter.from) }
          if (filter.to !== undefined) { clauses.push('seq <= ?'); params.push(filter.to) }
          break
        case 'time':
          if (filter.from !== undefined) { clauses.push('time >= ?'); params.push(filter.from) }
          if (filter.to !== undefined) { clauses.push('time <= ?'); params.push(filter.to) }
          break
        default:
          throw new SessionQueryError(
            `session search cannot apply a "${String(filter.kind)}" filter`,
            'SESSION_QUERY_INVALID_FILTER',
          )
      }
    }
  }

  _openDatabase() {
    if (this._db !== undefined) return this._db
    const target = this.config.path
    if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true })
    const db = new DatabaseSync(target)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(`CREATE TABLE IF NOT EXISTS docs (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      time INTEGER NOT NULL,
      surface TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    )`)
    db.exec(`CREATE TABLE IF NOT EXISTS segments (
      session_id TEXT PRIMARY KEY,
      revision TEXT,
      last_seq INTEGER NOT NULL
    )`)
    this._statements.insert = db.prepare(
      'INSERT OR REPLACE INTO docs (session_id, seq, type, time, surface, text) VALUES (?, ?, ?, ?, ?, ?)',
    )
    this._statements.clear = db.prepare('DELETE FROM docs WHERE session_id = ?')
    this._statements.segment = db.prepare('SELECT revision, last_seq FROM segments WHERE session_id = ?')
    this._statements.allSegments = db.prepare('SELECT session_id FROM segments')
    this._statements.putSegment = db.prepare(
      'INSERT OR REPLACE INTO segments (session_id, revision, last_seq) VALUES (?, ?, ?)',
    )
    this._statements.dropSegment = db.prepare('DELETE FROM segments WHERE session_id = ?')
    this._db = db
    return db
  }

  async _ensureIndexed() {
    if (this._ready !== undefined) return this._ready
    const full = this._indexIsEmpty()
    this._ready = this._sync({ full, deadline: Date.now() + FIRST_PASS_BUDGET_MS }).catch((error) => {
      this._ready = undefined
      throw error
    })
    // A pass that hits its budget leaves sessions unindexed. Keep running passes
    // in the background until a pass finishes inside its budget, so the older
    // tail fills in without another user-visible wait.
    void this._drain().catch(() => {})
    return this._ready
  }

  /** Keep indexing in short slices until a slice completes without hitting its budget. */
  async _drain() {
    await this._ready
    for (;;) {
      if (this._closed) return
      if (this._refreshing !== undefined) {
        await this._refreshing.catch(() => {})
        continue
      }
      this._refreshing = this._sync({ deadline: Date.now() + REFRESH_BUDGET_MS })
      let completed = false
      try {
        completed = await this._refreshing
      } catch {
        return
      } finally {
        this._refreshing = undefined
        this._lastRefresh = Date.now()
        this._records = undefined
      }
      if (completed !== false) return
    }
  }

  /** True when the derived table holds no rows, so segment records cannot be trusted. */
  _indexIsEmpty() {
    this._openDatabase()
    if (this._db.prepare('SELECT 1 FROM docs LIMIT 1').get() === undefined) return true
    const segments = this._db.prepare('SELECT count(*) AS n FROM segments').get()
    return segments.n === 0
  }

  /** Re-read sessions whose log moved since the last pass; throttled so a keystroke burst stays cheap. */
  async _refresh() {
    if (Date.now() - this._lastRefresh < REFRESH_INTERVAL_MS) return
    if (this._refreshing !== undefined) return this._refreshing
    this._refreshing = this._sync({ deadline: Date.now() + REFRESH_BUDGET_MS }).finally(() => {
      this._refreshing = undefined
      this._lastRefresh = Date.now()
      // A listing cached before the sync no longer reflects what was indexed.
      this._records = undefined
    })
    return this._refreshing
  }

  /**
   * Index changed sessions, drop rows for sessions that disappeared, and bump
   * the generation on any change.
   *
   * Every session is replayed from its compressed log, and decompression costs
   * far more than everything else combined — the whole corpus takes seconds.
   * Work is therefore ordered newest-first and `deadline` stops the pass early,
   * so a startup build serves recent history immediately and the older tail is
   * picked up by later refreshes.
   *
   * @param options.full - re-read every session, ignoring stored segment records.
   * @param options.deadline - epoch milliseconds after which the pass yields.
   */
  async _sync(options = {}) {
    this._openDatabase()
    const records = await this._listFresh()
    const full = options.full === true
    const deadline = options.deadline ?? Infinity

    const revisions = new Map()
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      try {
        for (const snapshot of await persistence.list()) {
          revisions.set(snapshot.header.id, String(snapshot.revision))
        }
      } catch {
        // A missing listing only costs incremental reuse; the read path still works.
      }
    }

    const liveSeq = new Map(this.ctx.sessions.list().map(session => [session.id, session.seq]))
    const present = new Set(records.map(record => record.header.id))
    let changed = false
    let ranOut = false

    // Newest first: a recent session is both the likeliest search target and
    // the one the user just used.
    const ordered = records
      .slice()
      .sort((a, b) => (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0))

    for (const record of ordered) {
      if (Date.now() > deadline) {
        ranOut = true
        break
      }
      const id = record.header.id
      const stored = full ? undefined : this._statements.segment.get(id)
      const seq = liveSeq.get(id)
      const revision = revisions.get(id)

      if (seq !== undefined) {
        // A live session is compared by log length, which is exact and cheap.
        if (stored !== undefined && stored.last_seq === seq) continue
        const indexed = await this._indexSession(id)
        // A log the replay validator rejects would be retried on every refresh;
        // remember the failure so one bad session cannot cost a full re-read forever.
        this._statements.putSegment.run(id, stored?.revision ?? null, indexed ?? seq)
        changed = changed || indexed !== undefined
        continue
      }

      if (stored !== undefined) {
        // Stored rows are reusable when persistence reports the same revision,
        // or when it reports none at all — the latter is what happens after a
        // restart, so a warm index must not be rebuilt on every launch.
        if (revision === undefined || stored.revision === revision) continue
      }

      const indexed = await this._indexSession(id)
      this._statements.putSegment.run(id, revision ?? null, indexed ?? -1)
      changed = changed || indexed !== undefined
    }

    // Only prune when the listing actually proves absence. A listing that
    // returns nothing usually means persistence is not mounted yet or failed,
    // and treating that as "every session was deleted" would empty the index.
    if (present.size > 0) {
      for (const { session_id: id } of this._statements.allSegments.all()) {
        if (present.has(id)) continue
        this._statements.clear.run(id)
        this._statements.dropSegment.run(id)
        changed = true
      }
    }

    if (changed) {
      this._generation += 1
      // Rows moved, so a cached ranking no longer describes the index.
      this._ranked = undefined
    }

    return !ranOut
  }

  /** Replace one session's rows; returns its last indexed seq, or undefined when unreadable. */
  async _indexSession(sessionId) {
    this._openDatabase()
    const extracted = await this._extractDocuments(sessionId)
    if (extracted === undefined) return undefined
    const { documents, count } = extracted
    const keep = new Set(this.config.types)
    const db = this._db
    db.exec('BEGIN')
    try {
      this._statements.clear.run(sessionId)
      for (const document of documents) {
        if (!keep.has(document.type)) continue
        this._statements.insert.run(
          document.sessionId,
          document.seq,
          document.type,
          document.time,
          document.surface,
          document.text,
        )
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return count
  }

  /**
   * Extract searchable documents for one session.
   *
   * The base `readSession` lists every stored session before opening the one it
   * was asked for, which turns a full index into one listing per session.
   * Reading the single handle directly keeps a rebuild linear.
   *
   * Surface classification comes from the official document builder, which
   * folds the log. Logs written by older releases fail that fold, so they fall
   * back to per-event text extraction; such a transcript is still worth
   * searching, and its text is what the user remembers.
   */
  async _extractDocuments(sessionId) {
    const events = await this._readEvents(sessionId)
    if (events === undefined) return undefined
    try {
      return { documents: buildSessionEventSearchDocuments(sessionId, events), count: events.length }
    } catch {
      const documents = []
      for (const event of events) {
        let text
        try {
          text = extractSessionEventText(event)
        } catch {
          continue
        }
        if (text.length === 0) continue
        documents.push({
          sessionId,
          seq: event.seq,
          type: event.type,
          time: event.time,
          surface: 'current',
          text,
        })
      }
      return { documents, count: events.length }
    }
  }

  /** Read one session's events, preferring the in-memory log over storage. */
  async _readEvents(sessionId) {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      try {
        return (await this.readSession(sessionId)).events
      } catch {
        return undefined
      }
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    try {
      return (await readColdSessionLog(persistence, sessionId)).events
    } catch (error) {
      const reason = error?.code ?? error?.message ?? String(error)
      this.ctx.logger?.warn?.(`cjk-session-search: cannot read ${sessionId}: ${String(reason).slice(0, 120)}`)
      return undefined
    }
  }

  async close() {
    if (this._closed) return
    this._closed = true
    try {
      this._db?.close()
    } catch {
      // Closing an already-dropped handle is not actionable during disposal.
    }
    this._db = undefined
  }
}
