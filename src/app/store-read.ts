/** Read-only Store queries for views, tools, and Source polling. */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { Decision, Thread, Ticket, Trigger } from '../core/index.ts'
import type { Dropped, Receipt, TimelinePlace } from './store.ts'

export function storeReads(db: DatabaseSync, prepare: (sql: string) => StatementSync = sql => db.prepare(sql)) {
  const values = <T>(sql: string, ...parameters: SQLInputValue[]): T[] => prepare(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  return {
  /** Newest first by arrival (`rowid`) order rather than trigger timestamp. */
  recentTriggers: (offset = 0, limit = 50): Trigger[] => prepare('SELECT value FROM trigger ORDER BY rowid DESC LIMIT ? OFFSET ?').all(limit, offset).map(row => JSON.parse(String(row.value)) as Trigger),
  /** Per-source trigger counts since `since`, plus the latest arrival timestamp across all time. */
  triggerStats: (since: string): Record<string, { received: number; filtered: number; lastAt: string }> => {
    const result: Record<string, { received: number; filtered: number; lastAt: string }> = {}
    // Loose index scan over distinct sources, then an index range per source: cost follows the window, not the whole history.
    const sources = prepare(`WITH RECURSIVE s(source) AS (SELECT MIN(source) FROM trigger UNION ALL
      SELECT (SELECT MIN(source) FROM trigger WHERE source > s.source) FROM s WHERE s.source IS NOT NULL) SELECT source FROM s WHERE source IS NOT NULL`).all()
    const last = prepare('SELECT MAX(at) AS last FROM trigger WHERE source = ?')
    const window = prepare(`SELECT COUNT(*) AS received, SUM(json_extract(d.value, '$.filtered') IS NOT NULL) AS filtered
      FROM trigger t LEFT JOIN disposition d ON d.id = t.id WHERE t.source = ? AND t.at >= ?`)
    for (const { source } of sources) {
      const counts = window.get(source as string, since)
      result[String(source)] = { received: Number(counts?.received ?? 0), filtered: Number(counts?.filtered ?? 0), lastAt: String(last.get(source as string)?.last ?? '') }
    }
    return result
  },
  /**
   * Counts triggers arriving at or after `since` that passed source filtering and reached a decision,
   * and how many accept/reopen decisions those same arrivals produced (driven from the arrival window through `decision_trigger`).
   */
  flow: (since: string): { judged: number; accepted: number } => {
    // One statement, so both counts come from a single read snapshot even when another connection commits meanwhile (no transaction needed, safe inside callers' own).
    const row = prepare(`SELECT
      (SELECT COUNT(DISTINCT t.id) FROM trigger t INDEXED BY trigger_at CROSS JOIN decision_trigger l ON l.trigger = t.id
        WHERE t.at >= ?1 AND NOT EXISTS (SELECT 1 FROM disposition s WHERE s.id = t.id AND json_extract(s.value, '$.filtered') IS NOT NULL)) AS judged,
      (SELECT COUNT(DISTINCT d.id) FROM trigger t INDEXED BY trigger_at CROSS JOIN decision_trigger l ON l.trigger = t.id JOIN decision d ON d.id = l.decision
        WHERE t.at >= ?1 AND json_extract(d.value, '$.kind') IN ('accept', 'reopen')) AS accepted`).get(since)
    return { judged: Number(row?.judged ?? 0), accepted: Number(row?.accepted ?? 0) }
  },
  triggers: (options: { source?: string; filtered?: boolean }, offset = 0, limit = 50): { items: Trigger[]; more: boolean } => {
    const where = [...(options.source ? ['t.source = ?'] : []), ...(options.filtered ? ['d.filtered = 1'] : [])]
    const rows = prepare(`SELECT t.value FROM trigger t LEFT JOIN disposition d ON d.id = t.id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.at DESC LIMIT ? OFFSET ?`).all(...(options.source ? [options.source] : []), limit + 1, offset)
    return { items: rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Trigger), more: rows.length > limit }
  },
  /** Latest `limit` triggers on a thread returned oldest-first, optionally bounded before (or through) `before`. */
  threadTriggers: (threadKeyValue: string, limit = 50, before?: TimelinePlace, through = false): Trigger[] => {
    const place = before ? `AND (x.at, x.id) ${through ? '<=' : '<'} (?, ?)` : ''
    return values<Trigger>(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = ? ${place}
      ORDER BY x.at DESC, x.id DESC LIMIT ?`, threadKeyValue, ...before ? [before.at, before.id] : [], limit).reverse()
  },
  threadPage: (threadKeyValue: string, offset: number, limit: number): Trigger[] => values(`SELECT t.value FROM trigger_thread x
    JOIN trigger t ON t.id = x.id WHERE x.thread = ? ORDER BY x.at DESC, t.rowid DESC LIMIT ? OFFSET ?`, threadKeyValue, limit, offset),
  /** Nearest non-CI triggers on a thread immediately before and after `(at, id)`. */
  neighbours: (threadKeyValue: string, at: string, id: string): { before?: Trigger; after?: Trigger } => {
    const nearest = (side: '<' | '>') => values<Trigger>(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id
      WHERE x.thread = ? AND (x.at, x.id) ${side} (?, ?) AND json_extract(t.value, '$.meta.ci') IS NULL
      ORDER BY x.at ${side === '<' ? 'DESC' : 'ASC'}, x.id ${side === '<' ? 'DESC' : 'ASC'} LIMIT 1`, threadKeyValue, at, id)[0]
    const before = nearest('<'), after = nearest('>')
    return { ...before ? { before } : {}, ...after ? { after } : {} }
  },
  /** Oldest trigger on a thread, used to title the thread in listings. */
  firstTrigger: (threadKeyValue: string, humanOnly = false): Trigger | undefined => {
    const row = prepare(`SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = ? ${humanOnly ? 'AND x.human = 1' : ''} ORDER BY x.at ASC, t.rowid ASC LIMIT 1`).get(threadKeyValue)
    return row ? JSON.parse(String(row.value)) as Trigger : undefined
  },
  search: (query: string, limit = 20): Trigger[] => {
    if (query.length >= 3) {
      const phrase = `"${query.replaceAll('"', '""')}"`
      const prefix = `${query.replace(/[\\%_]/g, match => `\\${match}`)}%`
      return values<Trigger>(
        `SELECT value FROM trigger WHERE id = ? OR message_id = ? OR json_extract(value, '$.url') LIKE ? ESCAPE '\\'
          OR id IN (SELECT id FROM trigger_fts WHERE trigger_fts MATCH ?) ORDER BY at DESC LIMIT ?`,
        query, query, prefix, phrase, limit,
      )
    }
    const pattern = `%${query.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return prepare("SELECT value FROM trigger WHERE id = ? OR json_extract(value, '$.url') LIKE ? ESCAPE '\\' OR message_id = ? OR json_extract(value, '$.text') LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT ?").all(query, `${query.replace(/[\\%_]/g, match => `\\${match}`)}%`, query, pattern, limit).map(row => JSON.parse(String(row.value)) as Trigger)
  },
  /** Paged slice of all tickets, newest first by `rowid`, pushed down into SQLite. */
  ticketsPage: (offset: number, limit: number): { items: Ticket[]; total: number } => {
    const total = Number(prepare('SELECT COUNT(*) AS n FROM ticket').get()?.n ?? 0)
    const items = values<Ticket>('SELECT value FROM ticket ORDER BY rowid DESC LIMIT ? OFFSET ?', limit, offset)
    return { items, total }
  },
  endedTicketsPage: (offset: number, limit: number): { items: Ticket[]; total: number } => {
    const total = Number(prepare('SELECT COUNT(*) AS n FROM ticket WHERE ended = 1').get()?.n ?? 0)
    const items = values<Ticket>('SELECT value FROM ticket WHERE ended = 1 ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?', limit, offset)
    return { items, total }
  },
  threadsPage: (options: { since?: string }, offset: number, limit: number): { items: Thread[]; total: number } => {
    const where = options.since ? 'WHERE last_at >= ?' : ''
    const params = options.since ? [options.since] : []
    const total = Number(prepare(`SELECT COUNT(*) AS n FROM thread ${where}`).get(...params)?.n ?? 0)
    const items = values<Thread>(`SELECT value FROM thread ${where} ORDER BY last_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
    return { items, total }
  },
  /** Subscribed threads that include `ticketId` in their `subscriptions` array, pushed down via `json_each` on the partial index. */
  threadsForTicket: (ticketId: string): Thread[] => values<Thread>(
    `SELECT t.value FROM thread t INDEXED BY thread_subscribed
     WHERE t.subscribed IS NOT NULL
       AND EXISTS (SELECT 1 FROM json_each(t.value, '$.subscriptions') j WHERE j.value = ?)
     ORDER BY t.rowid`,
    ticketId,
  ),
  searchTicketsByTitle: (query: string, limit = 10): Ticket[] => {
    if (query.length >= 3) {
      const phrase = `"${query.replaceAll('"', '""')}"`
      return values<Ticket>('SELECT t.value FROM ticket t WHERE t.id IN (SELECT id FROM ticket_fts WHERE ticket_fts MATCH ?) ORDER BY t.updated_at DESC, t.rowid DESC LIMIT ?', phrase, limit)
    }
    const pattern = `%${query.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return values<Ticket>("SELECT value FROM ticket WHERE lower(value ->> '$.title') LIKE lower(?) ESCAPE '\\' ORDER BY updated_at DESC, rowid DESC LIMIT ?", pattern, limit)
  },
  dismissAllUnavailable: (since?: string): number => {
    const at = new Date().toISOString()
    const where = since ? "AND d.at >= ?" : ''
    const params = since ? [JSON.stringify({ dismissed: at }), since] : [JSON.stringify({ dismissed: at })]
    return Number(prepare(`UPDATE decision AS d SET value = json_patch(value, ?) WHERE json_valid(d.value) AND d.kind = 'unavailable' AND d.dismissed IS NULL ${where}`).run(...params).changes)
  },
  recentDecisions: (offset = 0, limit = 50): Decision[] => prepare('SELECT value FROM decision ORDER BY rowid DESC LIMIT ? OFFSET ?').all(limit, offset).map(row => JSON.parse(String(row.value)) as Decision),
  /** Decisions matching `kinds` whose triggers arrived at or after `since`, aligned with `flow` window counts. */
  decisions: (options: { kinds: string[]; since: string }, offset: number, limit: number): { items: Decision[]; more: boolean } => {
    const where = [...(options.kinds.length ? [`json_extract(d.value, '$.kind') IN (${options.kinds.map(() => '?').join(',')})`] : []),
      ...(options.since ? ["EXISTS (SELECT 1 FROM decision_trigger l JOIN trigger t ON t.id = l.trigger WHERE l.decision = d.id AND t.at >= ?)"] : [])]
    const rows = prepare(`SELECT d.value FROM decision d ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.rowid DESC LIMIT ? OFFSET ?`)
      .all(...options.kinds, ...(options.since ? [options.since] : []), limit + 1, offset)
    return { items: rows.slice(0, limit).map(row => JSON.parse(String(row.value)) as Decision), more: rows.length > limit }
  },
  /** Newest decisions of the given kinds, for surfaces that must surface rare outcomes among many ignores. */
  decisionsOfKinds: (kinds: string[], limit = 30): Decision[] => prepare(`SELECT value FROM decision WHERE json_extract(value, '$.kind') IN (${kinds.map(() => '?').join(',')}) ORDER BY rowid DESC LIMIT ?`).all(...kinds, limit).map(row => JSON.parse(String(row.value)) as Decision),
  /** Newest-first latest decision per thread when it is an undismissed `unavailable` decision at or after `since`. */
  latestUnavailableDecisions: (since: string): Decision[] => values<Decision>(
    `SELECT d.value FROM decision d
     WHERE d.kind = 'unavailable' AND d.dismissed IS NULL AND d.at >= ?
       AND NOT EXISTS (SELECT 1 FROM decision d2 WHERE d2.thread = d.thread AND d2.rowid > d.rowid)
     ORDER BY d.rowid DESC`,
    since,
  ),
  /** Messages whose `reply` effect failed, with consecutive failure count and last error, oldest first. */
  failingReplies: (): (Receipt & { attempts: number; error: string })[] => prepare(`SELECT o.value, e.attempts, e.error FROM effect e
    JOIN outbox o ON o.id = e.key WHERE e.kind = 'reply' AND e.attempts > 0 ORDER BY e.seq`).all()
    .map(row => ({ ...JSON.parse(String(row.value)) as Receipt, attempts: Number(row.attempts), error: String(row.error) })),
  droppedReplies: (limit = 20): Dropped[] =>
    values('SELECT value FROM outbox WHERE dropped IS NOT NULL ORDER BY dropped DESC LIMIT ?', limit),
  droppedSince: (since: string): number => Number(prepare('SELECT COUNT(*) AS n FROM outbox WHERE dropped >= ?').get(since)?.n ?? 0),
  subscribedThreads: (source?: string): Thread[] => source
    ? values('SELECT value FROM thread WHERE subscribed = ? ORDER BY rowid', source)
    // Force the partial index so SQLite does not scan the entire table in rowid order.
    : values('SELECT value FROM thread INDEXED BY thread_subscribed WHERE subscribed IS NOT NULL ORDER BY rowid'),
  }
}
