/** SQLite persistence for domain aggregates, key-value state, settings history, and the channel outbox. */
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { key, threadKey, type ChannelRef, type Decision, type OutboundMessage, type ReplyStatus, type Repositories, type Thread, type ThreadFact,
  type ThreadFacts, type Ticket, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { KV, type Family, type Key } from '../kv.ts'
import { SettingsSchema, type Settings, type SettingsOrigin, type SettingsSave } from '../policy.ts'
import { OLDEST_SCHEMA, SCHEMA_VERSION, migrateTo11, tooOld } from './migration.ts'
import { Versions } from './versions.ts'
import { storeReads } from './store-read.ts'

/** Report returned by `Store.prune()` detailing deleted (or dry-run candidate) rows and KV keys. */
export interface PruneReport {
  dryRun: boolean
  cutoff: string
  deleted: {
    tickets: number; threads: number; triggers: number; decisions: number
    dispositions: number; deliveredMessages: number; outbox: number; prunedSubscriptions: number; kvKeys: number
  }
}
/** Result returned by `Store.integrityCheck()`. */
export interface IntegrityCheckResult {
  ok: boolean
  details: string[]
  stats: ReturnType<Store['stats']>
}
/** Result returned by `Store.backup()`. */
export interface BackupResult {
  fileName: string
  path: string
  sizeBytes: number
  createdAt: string
  prunedBackups: number
}

/** A Trigger's position on its thread timeline, ordered by timestamp and then `id` as tie-breaker. */
export interface TimelinePlace { at: string; id: string }
/** Why future delivery stopped; `withdrawnUnknown` retains a possible earlier send rather than claiming it was never delivered. */
export type DropReason = 'channelGone' | 'channelIgnored' | 'withdrawnUnknown'
/** Outbound message receipt tracked in the outbox from the moment it is queued (`pending`, `sent`, or `dropped`); delivery attempt counts live on its `reply` effect. */
export interface Receipt extends OutboundMessage { status: ReplyStatus; queuedAt?: string; dropped?: { at: string; reason: DropReason }
  /** True once a delivery dispatch reached the point where the provider may have been invoked; SendNotAttempted failures never set it. */
  providerContact?: boolean
  /** True once an operator explicitly acknowledged retrying past an expired provider idempotency window; cleared on the next ambiguous contact. */
  unknownAcknowledged?: boolean }
/** A dropped outbound message receipt, with the timestamp and reason it was dropped. */
export type Dropped = Receipt & { dropped: { at: string; reason: DropReason } }
/** Saved settings snapshot with the policy version and ticket notifications it produced (`internal` saves have no origin). */
export interface SettingsVersion {
  revision: number; savedAt: string; source: SettingsOrigin | 'internal'; block?: SettingsSave
  policyVersion: string; policyChanged: boolean; notified: string[]; settings: Settings
}
/**
 * Generated columns and partial indexes defining active working sets so passes scan only active rows.
 * Older databases missing a column get it added on open and populated by SQLite from stored JSON rows.
 */
const SETS: Record<string, Record<string, string>> = {
  trigger: {
    source: "TEXT AS (value ->> '$.source')",
    message_id: "TEXT AS (CASE WHEN json_valid(value) THEN value ->> '$.meta.messageId' END)",
  },
  disposition: {
    filtered: "INTEGER AS (CASE WHEN json_valid(value) AND value -> '$.filtered' IS NOT NULL THEN 1 END)",
  },
  ticket: {
    open: "INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)",
    // Only the latest assignment can be pending or running because the Engine closes one before adding the next.
    active: `INTEGER AS (CASE WHEN (json_array_length(value, '$.undelivered') > 0 AND (value -> '$.ended' IS NULL OR IFNULL(json_extract(value, '$.wakePending'), 1) != 0))
      OR value ->> '$.assignments[#-1].state' IN ('pending', 'running') THEN 1 END)`,
    ended: "INTEGER AS (CASE WHEN json_valid(value) AND value -> '$.ended' IS NOT NULL THEN 1 END)",
    updated_at: "TEXT AS (CASE WHEN json_valid(value) THEN value ->> '$.updatedAt' END)",
  },
  thread: {
    active: "INTEGER AS (CASE WHEN json_array_length(value, '$.pending') > 0 OR value -> '$.evaluating' IS NOT NULL THEN 1 END)",
    subscribed: "TEXT AS (CASE WHEN json_array_length(value, '$.subscriptions') > 0 THEN value ->> '$.ref.source' END)",
    last_at: "TEXT AS (CASE WHEN json_valid(value) THEN COALESCE(value ->> '$.lastAt', value ->> '$.createdAt') END)",
  },
  // Composite key (ticketId + thread) used to preserve per-conversation reply order.
  outbox: { dropped: "TEXT AS (value ->> '$.dropped.at')", pending: `TEXT AS (CASE WHEN value ->> '$.status' = 'pending'
    AND value ->> '$.ticketId' IS NOT NULL THEN (value ->> '$.ticketId') || ' ' || (value ->> '$.channel.thread') END)` },
  decision: {
    kind: "TEXT AS (CASE WHEN json_valid(value) THEN value ->> '$.kind' END)",
    dismissed: "INTEGER AS (CASE WHEN json_valid(value) AND value -> '$.dismissed' IS NOT NULL THEN 1 END)",
    at: "TEXT AS (CASE WHEN json_valid(value) THEN value ->> '$.at' END)",
  },
}
export { SCHEMA_VERSION }
/**
 * SQLite backing store implementing domain `Repositories`, view read queries, versioned settings, outbox receipts, and key-value state.
 * The Runtime opens it after locking the state directory and automatically migrates supported older schemas on startup.
 * The Engine mutates domain aggregates inside `atomic` transactions while Sources, views, and the Outbox read state or update their own records.
 */
export class Store implements Repositories {
  readonly db: DatabaseSync
  private readonly stmts = new Map<string, StatementSync>()
  private settingsCache?: { revRaw: string | undefined; verRaw: string | undefined; parsed: Settings }
  /**
   * Opens or creates the SQLite database at `path`, migrating schema 10 to schema 11 in a single transaction.
   * @param report - Receives errors thrown by `afterCommit` callbacks without failing the committed transaction.
   * @throws When the database schema is older than `OLDEST_SCHEMA` (10), newer than `SCHEMA_VERSION` (11), or when migration fails; in every case the database file is left unchanged and the SQLite handle is closed so a later attempt in the same process can open it.
   */
  constructor(path: string, private readonly report: (error: unknown) => void = () => {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.read = storeReads(this.db, sql => this.stmt(sql))
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.get(KV.store.schema)
      if (version !== undefined && version > SCHEMA_VERSION) throw new Error(`Unsupported orchestrator database version ${version}`)
      if (version !== undefined && version < OLDEST_SCHEMA) throw new Error(tooOld(version))
      const migrating = version !== undefined && version < SCHEMA_VERSION
      try {
        this.atomic(() => {
          const linked = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='decision_trigger'").get() !== undefined
          const maintained = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('decision_link_insert_v2','decision_link_update_v2','decision_link_delete_v2')").get()?.n === 3
          const ftsTriggerReady = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('trigger_fts_insert_v1','trigger_fts_update_v1','trigger_fts_delete_v1')").get()?.n === 3
          const ftsTicketReady = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('ticket_fts_insert_v1','ticket_fts_update_v1','ticket_fts_delete_v1')").get()?.n === 3
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS trigger_thread (thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
              PRIMARY KEY (thread, id));
            CREATE TABLE IF NOT EXISTS effect (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL,
              generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL,
              since TEXT NOT NULL, PRIMARY KEY (kind, key));
            CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
            CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread(thread, at);
            CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
            CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
            CREATE TABLE IF NOT EXISTS decision_trigger (trigger TEXT NOT NULL, decision TEXT NOT NULL, PRIMARY KEY (trigger, decision)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS delivered_message (session TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (session, id)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS budget_usage (
              day TEXT NOT NULL,
              scope TEXT NOT NULL,
              input_tokens INTEGER NOT NULL DEFAULT 0,
              cache_read_tokens INTEGER NOT NULL DEFAULT 0,
              output_tokens INTEGER NOT NULL DEFAULT 0,
              cache_write_tokens INTEGER NOT NULL DEFAULT 0,
              reasoning_tokens INTEGER NOT NULL DEFAULT 0,
              cost_usd REAL NOT NULL DEFAULT 0,
              calls INTEGER NOT NULL DEFAULT 0,
              unknown_cost_calls INTEGER NOT NULL DEFAULT 0,
              PRIMARY KEY (day, scope)
            ) WITHOUT ROWID;
            CREATE VIRTUAL TABLE IF NOT EXISTS trigger_fts USING fts5(id UNINDEXED, text, url, tokenize='trigram');
            CREATE VIRTUAL TABLE IF NOT EXISTS ticket_fts USING fts5(id UNINDEXED, title, tokenize='trigram');
          `)
          this.addColumns()
          // Keep the derived index correct for every writer, including direct SQL/imports and older clients.
          // Index by decision as well: updates/deletes must not scan all historical trigger links.
          this.db.exec(`
            CREATE INDEX IF NOT EXISTS decision_trigger_decision ON decision_trigger(decision);
            DROP TRIGGER IF EXISTS decision_link_insert_v1; DROP TRIGGER IF EXISTS decision_link_update_v1; DROP TRIGGER IF EXISTS decision_link_delete_v1;
            CREATE TRIGGER IF NOT EXISTS decision_link_insert_v2 AFTER INSERT ON decision BEGIN
              DELETE FROM decision_trigger WHERE decision = new.id;
              INSERT INTO decision_trigger SELECT DISTINCT j.value, new.id FROM json_each(CASE WHEN json_valid(new.value) AND json_type(new.value, '$.triggerIds') = 'array' THEN json_extract(new.value, '$.triggerIds') ELSE '[]' END) j WHERE j.type = 'text';
            END;
            CREATE TRIGGER IF NOT EXISTS decision_link_update_v2 AFTER UPDATE OF id,value ON decision BEGIN
              DELETE FROM decision_trigger WHERE decision = old.id;
              INSERT INTO decision_trigger SELECT DISTINCT j.value, new.id FROM json_each(CASE WHEN json_valid(new.value) AND json_type(new.value, '$.triggerIds') = 'array' THEN json_extract(new.value, '$.triggerIds') ELSE '[]' END) j WHERE j.type = 'text';
            END;
            CREATE TRIGGER IF NOT EXISTS decision_link_delete_v2 AFTER DELETE ON decision BEGIN
              DELETE FROM decision_trigger WHERE decision = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS trigger_fts_insert_v1 AFTER INSERT ON trigger BEGIN
              DELETE FROM trigger_fts WHERE id = new.id;
              INSERT INTO trigger_fts(id, text, url) VALUES (new.id,
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.text' END, ''),
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.url' END, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS trigger_fts_update_v1 AFTER UPDATE OF id, value ON trigger BEGIN
              DELETE FROM trigger_fts WHERE id = old.id;
              INSERT INTO trigger_fts(id, text, url) VALUES (new.id,
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.text' END, ''),
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.url' END, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS trigger_fts_delete_v1 AFTER DELETE ON trigger BEGIN
              DELETE FROM trigger_fts WHERE id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS ticket_fts_insert_v1 AFTER INSERT ON ticket BEGIN
              DELETE FROM ticket_fts WHERE id = new.id;
              INSERT INTO ticket_fts(id, title) VALUES (new.id,
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.title' END, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS ticket_fts_update_v1 AFTER UPDATE OF id, value ON ticket BEGIN
              DELETE FROM ticket_fts WHERE id = old.id;
              INSERT INTO ticket_fts(id, title) VALUES (new.id,
                COALESCE(CASE WHEN json_valid(new.value) THEN new.value ->> '$.title' END, ''));
            END;
            CREATE TRIGGER IF NOT EXISTS ticket_fts_delete_v1 AFTER DELETE ON ticket BEGIN
              DELETE FROM ticket_fts WHERE id = old.id;
            END;
          `)
          // One-time reconciliation also repairs any drift produced by the earlier application-only link writer.
          if (!maintained || !linked) this.db.exec(`DELETE FROM decision_trigger;
            INSERT OR IGNORE INTO decision_trigger SELECT j.value, d.id FROM decision d, json_each(CASE WHEN json_valid(d.value) AND json_type(d.value, '$.triggerIds') = 'array' THEN json_extract(d.value, '$.triggerIds') ELSE '[]' END) j WHERE j.type = 'text'`)
          if (!ftsTriggerReady) this.db.exec(`DELETE FROM trigger_fts;
            INSERT INTO trigger_fts(id, text, url) SELECT id,
              COALESCE(CASE WHEN json_valid(value) THEN value ->> '$.text' END, ''),
              COALESCE(CASE WHEN json_valid(value) THEN value ->> '$.url' END, '') FROM trigger`)
          if (!ftsTicketReady) this.db.exec(`DELETE FROM ticket_fts;
            INSERT INTO ticket_fts(id, title) SELECT id,
              COALESCE(CASE WHEN json_valid(value) THEN value ->> '$.title' END, '') FROM ticket`)
          if (migrating) migrateTo11(this)
          if (version !== SCHEMA_VERSION) this.set(KV.store.schema, SCHEMA_VERSION)
        })
      } catch (error) {
        if (!migrating) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`The orchestrator database is unchanged at schema ${version}: its migration to schema ${SCHEMA_VERSION} failed: ${reason}`, { cause: error })
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  /** Returns a cached prepared SQLite statement for synchronous `.get()`/`.all()`/`.run()` queries (never `.iterate()`). */
  stmt(sql: string): StatementSync {
    let prepared = this.stmts.get(sql)
    if (!prepared) {
      prepared = this.db.prepare(sql)
      this.stmts.set(sql, prepared)
    }
    return prepared
  }
  /** Reconciles generated working-set columns and indexes when opening databases created by earlier versions. */
  private addColumns(): void {
    const columns = (table: string) => new Set(this.db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => String(row.name)))
    let altered = false
    for (const [table, definitions] of Object.entries(SETS)) {
      // Drop generated columns whose definition changed or that were removed, along with their index, before adding current ones.
      const sql = String(this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? '')
      const generated = this.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table).map(row => String(row.name))
      for (const name of generated) {
        if (definitions[name] && sql.includes(`${name} ${definitions[name]}`)) continue
        if (table === 'decision' && (name === 'kind' || name === 'at')) this.db.exec('DROP INDEX IF EXISTS decision_kind_at')
        this.db.exec(`DROP INDEX IF EXISTS ${table}_${name}; ALTER TABLE ${table} DROP COLUMN ${name}`)
        altered = true
      }
      const existing = columns(table)
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
          altered = true
        }
        this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${name} ON ${table}(${name}) WHERE ${name} IS NOT NULL`)
      }
    }
    // Source-and-time index lets per-source counts and last-arrival read an index range instead of scanning every Trigger.
    this.db.exec('CREATE INDEX IF NOT EXISTS trigger_source_at ON trigger(source, at)')
    this.db.exec('CREATE INDEX IF NOT EXISTS decision_kind_at ON decision(kind, at)')
    this.db.exec('CREATE INDEX IF NOT EXISTS ticket_ended_updated ON ticket(ended, updated_at DESC)')
    this.db.exec('CREATE INDEX IF NOT EXISTS ticket_updated ON ticket(updated_at DESC)')
    this.db.exec('CREATE INDEX IF NOT EXISTS thread_last_at ON thread(last_at DESC)')
    if (!columns('effect').has('generation')) {
      this.db.exec('ALTER TABLE effect ADD COLUMN generation INTEGER NOT NULL DEFAULT 0')
      altered = true
    }
    if (!columns('budget_usage').has('unknown_cost_calls')) {
      this.db.exec('ALTER TABLE budget_usage ADD COLUMN unknown_cost_calls INTEGER NOT NULL DEFAULT 0')
      // Older rows mixed unknown prices into a zero contribution. Even a positive sum cannot establish that
      // every historical call was priced, so retain the total while marking its coverage as unverified.
      this.db.exec('UPDATE budget_usage SET unknown_cost_calls = calls WHERE calls > 0')
      altered = true
    }
    if (altered) this.stmts.clear()
  }
  /** Closes the underlying SQLite database connection and clears cached prepared statements. */
  close(): void { this.stmts.clear(); this.settingsCache = undefined; this.db.close() }
  /** Parses JSON `value` columns returned by `sql`. */
  private values<T>(sql: string, ...parameters: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  }
  /** Re-indexes which threads a Trigger belongs to, replacing any rows from an earlier save of the same Trigger. */
  private indexThreads(trigger: Trigger): void {
    this.stmt('DELETE FROM trigger_thread WHERE id=?').run(trigger.id)
    const insert = this.stmt('INSERT OR IGNORE INTO trigger_thread VALUES (?,?,?,?)')
    for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at, trigger.human ? 1 : 0)
  }
  private depth = 0
  /** Callbacks queued to run once the outermost transaction commits, indexed by savepoint level; rolling back a level discards its callbacks. */
  private readonly committed: (() => void)[][] = []
  /**
   * Executes `operation` in a savepoint transaction (nested inside the current transaction if any); a failure rolls back its changes.
   * Post-commit callbacks run only after the outermost transaction commits, and callback errors are reported without failing the committed transaction.
   */
  atomic<T>(operation: () => T): T {
    const level = this.depth
    const name = `orchestrator_atomic_${level}`
    this.db.exec(`SAVEPOINT ${name}`)
    this.depth++
    this.committed[level] = []
    let value: T
    try { value = operation(); this.db.exec(`RELEASE ${name}`) }
    catch (error) {
      this.committed.splice(level)
      this.settingsCache = undefined
      this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`)
      throw error
    }
    finally { this.depth-- }
    const actions = this.committed.splice(level)[0]!
    if (level) this.committed[level - 1]!.push(...actions)
    else for (const action of actions) { try { action() } catch (error) { this.report(error) } }
    return value
  }
  /**
   * Schedules `action` to run once the outermost transaction commits, or immediately if outside a transaction;
   * callbacks queued inside a transaction that rolls back are discarded and never run.
   * Use `afterCommit` for immediate in-memory follow-ups to a committed write (such as refreshing health or cancelling an in-memory turn) that cannot wait for the effect queue and need not survive a restart; use `Effects` for durable side effects that must survive a crash.
   */
  afterCommit(action: () => void): void {
    if (this.depth) this.committed[this.depth - 1]!.push(action)
    else action()
  }
  /** Reads the raw serialized JSON value for a KV key, or `undefined` when absent. */
  private rawKv(name: string): string | undefined {
    const row = this.stmt('SELECT value FROM kv WHERE key=?').get(name)
    return row === undefined ? undefined : String(row.value)
  }
  /** Reads a typed KV record by its key in `KV`. */
  get<V>(name: Key<V>): V | undefined {
    const raw = this.rawKv(name)
    return raw === undefined ? undefined : JSON.parse(raw) as V
  }
  /** Writes a typed KV record under `name`. */
  set<V>(name: Key<V>, value: V): void {
    if (name === KV.settings.revision || name.startsWith(KV.settings.version.prefix)) this.settingsCache = undefined
    this.stmt('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value))
  }
  /** Deletes the KV record at `name`. */
  delete(name: string): void {
    if (name === KV.settings.revision || name.startsWith(KV.settings.version.prefix)) this.settingsCache = undefined
    this.stmt('DELETE FROM kv WHERE key=?').run(name)
  }
  /** Returns all KV keys belonging to `family` or starting with `prefix`. */
  keys<V>(family: Family<V, never>): Key<V>[]
  keys(prefix: string): string[]
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    const pattern = `${prefix.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return this.stmt("SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\'").all(pattern).map(row => String(row.key))
  }

  /** Versioned settings snapshots; the current settings are the snapshot of the latest revision. */
  private readonly settingsVersions = new Versions<SettingsVersion>(this, KV.settings.revision, KV.settings.version)
  /** Current validated settings (cached against raw KV snapshot and cloned on return so callers cannot mutate cached state). */
  settings(): Settings {
    const revRaw = this.rawKv(KV.settings.revision)
    const rev = revRaw === undefined ? undefined : JSON.parse(revRaw) as number
    const verRaw = rev === undefined ? undefined : this.rawKv(KV.settings.version(rev))
    if (this.settingsCache && this.settingsCache.revRaw === revRaw && this.settingsCache.verRaw === verRaw) {
      return structuredClone(this.settingsCache.parsed)
    }
    const snapshot = verRaw === undefined ? undefined : (JSON.parse(verRaw) as SettingsVersion).settings
    const parsed = SettingsSchema.parse(snapshot ?? {})
    this.settingsCache = { revRaw, verRaw, parsed }
    return structuredClone(parsed)
  }
  /** Revision of one settings block; each configuration page saves against its own block for optimistic concurrency. */
  blockRevision(block: SettingsSave): number { return this.get(KV.settings.block(block)) ?? 0 }
  /** Saves settings as the next revision (making it current) and increments `record.block`'s revision counter when present. */
  saveSettings(value: unknown, record: Omit<SettingsVersion, 'revision' | 'savedAt' | 'settings'> = { source: 'internal', policyVersion: '', policyChanged: false, notified: [] }): Settings {
    const settings = SettingsSchema.parse(value)
    return this.atomic(() => {
      this.settingsCache = undefined
      this.settingsVersions.save(revision => ({ ...record, revision, savedAt: new Date().toISOString(), settings }))
      if (record.block) this.set(KV.settings.block(record.block), this.blockRevision(record.block) + 1)
      return settings
    })
  }
  /** Saved settings revisions, newest first; revisions predating settings history are absent. */
  settingsHistory(limit = 20): SettingsVersion[] { return this.settingsVersions.list(limit) }

  readonly triggers = {
    get: (id: string): Trigger | undefined => { const row = this.stmt('SELECT value FROM trigger WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Trigger : undefined },
    save: (trigger: Trigger): void => this.atomic(() => {
      this.stmt('INSERT INTO trigger VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, at=excluded.at').run(trigger.id, JSON.stringify(trigger), trigger.at)
      this.indexThreads(trigger)
    }),
    disposition: (id: string): TriggerDisposition | undefined => { const row = this.stmt('SELECT value FROM disposition WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as TriggerDisposition : undefined },
    saveDisposition: (id: string, value: TriggerDisposition): void => { this.stmt('INSERT INTO disposition VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(id, JSON.stringify(value)) },
  }
  readonly threads = {
    get: (keyValue: string): Thread | undefined => { const row = this.stmt('SELECT value FROM thread WHERE key=?').get(keyValue); return row ? JSON.parse(String(row.value)) as Thread : undefined },
    save: (thread: Thread): void => { this.stmt('INSERT INTO thread VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(thread.key, JSON.stringify(thread)) },
    list: (): Thread[] => this.stmt('SELECT value FROM thread ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as Thread),
    active: (): Thread[] => this.values('SELECT value FROM thread WHERE active = 1 ORDER BY rowid'),
    /** Updates human-facing thread metadata (`label`, `url`, and `facts`, where `null` removes a fact by ID); no-op if the thread does not exist. */
    describe: (keyValue: string, patch: { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }): void => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const facts: ThreadFacts = { ...(thread.meta.facts as ThreadFacts | undefined) }
      for (const [id, fact] of Object.entries(patch.facts ?? {})) { if (fact) facts[id] = fact; else delete facts[id] }
      const meta = { ...thread.meta, ...(patch.label === undefined ? {} : { label: patch.label }), ...(patch.url === undefined ? {} : { url: patch.url }), facts }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    },
    /** Atomically sets or removes (`undefined`) source-specific metadata keys on a thread after re-reading it; no-op if the thread does not exist. */
    patchMeta: (keyValue: string, patch: Record<string, unknown>): void => this.atomic(() => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const meta = { ...thread.meta }
      for (const [name, value] of Object.entries(patch)) { if (value === undefined) delete meta[name]; else meta[name] = value }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    }),
  }
  readonly tickets = {
    get: (id: string): Ticket | undefined => { const row = this.stmt('SELECT value FROM ticket WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Ticket : undefined },
    save: (ticket: Ticket): void => { this.stmt('INSERT INTO ticket VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(ticket.id, JSON.stringify(ticket)) },
    /** Newest first. */
    list: (): Ticket[] => this.values('SELECT value FROM ticket ORDER BY rowid DESC'),
    /** Newest first. */
    open: (): Ticket[] => this.values('SELECT value FROM ticket WHERE open = 1 ORDER BY rowid DESC'),
    /** Newest first. */
    active: (): Ticket[] => this.values('SELECT value FROM ticket WHERE active = 1 ORDER BY rowid DESC'),
  }
  readonly decisions = {
    get: (id: string): Decision | undefined => { const row = this.stmt('SELECT value FROM decision WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Decision : undefined },
    save: (decision: Decision): void => { this.stmt('INSERT INTO decision VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, thread=excluded.thread').run(decision.id, decision.threadKey, JSON.stringify(decision)) },
    byThread: (threadKeyValue: string): Decision[] => this.stmt('SELECT value FROM decision WHERE thread=? ORDER BY rowid').all(threadKeyValue).map(row => JSON.parse(String(row.value)) as Decision),
  }
  /** Read-only queries for management views, orchestrator tools, and source polling (see `storeReads`). */
  readonly read: ReturnType<typeof storeReads>

  /** Durable ledger of delivered DSH agent message IDs per session (supplements JSONL history). */
  readonly delivered = {
    has: (session: string, id: string): boolean =>
      !!this.stmt('SELECT 1 FROM delivered_message WHERE session = ? AND id = ?').get(session, id),
    record: (session: string, id: string): void => {
      this.stmt('INSERT OR IGNORE INTO delivered_message (session, id) VALUES (?, ?)').run(session, id)
    },
    clear: (session: string): void => {
      this.stmt('DELETE FROM delivered_message WHERE session = ?').run(session)
    },
  }

  /** Delivery status of a queued message; receipts are retained permanently so message IDs are idempotent. */
  replyStatus(id: string): ReplyStatus | undefined { return this.receipts.get(id)?.status }
  /** Outbox message receipts for channel delivery; only `Outbox` writes to `receipts`. */
  readonly receipts = {
    get: (id: string): Receipt | undefined => this.values<Receipt>('SELECT value FROM outbox WHERE id = ?', id)[0],
    /** Pending message receipts, oldest first. */
    waiting: (): Receipt[] => this.values("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid"),
    /** True if an earlier non-blocked message for the same ticket and conversation is still pending with fewer than `failures` consecutive failed `reply` effect attempts. */
    behind: (id: string, failures: number): boolean => !!this.stmt(`SELECT 1 FROM outbox earlier
      JOIN outbox message ON message.id = ? LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = earlier.id
      WHERE earlier.pending = message.pending AND earlier.rowid < message.rowid
        AND IFNULL(effect.attempts, 0) < ? AND IFNULL(effect.error, '') NOT LIKE 'blocked:%' LIMIT 1`).get(id, failures),
    /**
     * Records a new pending message receipt; an already-recorded message ID keeps its original receipt.
     * @returns Whether the message ID was newly recorded.
     */
    add: (message: OutboundMessage): boolean => {
      const receipt: Receipt = { ...message, status: 'pending', queuedAt: new Date().toISOString() }
      return Number(this.stmt('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)').run(message.id, JSON.stringify(receipt)).changes) > 0
    },
    /** Records that a dispatch of `id` may have reached the provider (an ambiguous failure); clears any prior expired-window acknowledgement. */
    markProviderContact: (id: string): void => {
      this.stmt("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
        .run(JSON.stringify({ providerContact: true, unknownAcknowledged: null }), id)
    },
    /** Records an operator's explicit acknowledgement to retry a pending receipt past an expired idempotency window once. */
    acknowledgeUnknown: (id: string): void => {
      this.stmt("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
        .run(JSON.stringify({ unknownAcknowledged: true }), id)
    },
    /**
     * Marks a pending receipt as sent or dropped (with drop reason and timestamp). A late definitive outcome may replace
     * a withdrawal tombstone, whose original payload is retained throughout; the ID can never be reused for new content.
     */
    settle: (message: OutboundMessage, outcome: 'sent' | DropReason): void => {
      const settled = outcome === 'sent' ? { status: 'sent' } : { status: 'dropped', dropped: { at: new Date().toISOString(), reason: outcome } }
      const { id, channel, text, kind, ticketId } = message
      const updated = this.stmt(`UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND
        (value ->> '$.status' = 'pending' OR (value ->> '$.status' = 'dropped' AND value ->> '$.dropped.reason' = 'withdrawnUnknown'))`)
        .run(JSON.stringify({ ...settled, ...outcome === 'sent' ? { dropped: null } : {} }), id)
      if (!Number(updated.changes)) this.stmt('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)')
        .run(id, JSON.stringify({ id, channel, text, kind, ...ticketId ? { ticketId } : {}, ...settled }))
    },
    /**
     * Withdraws a pending message that has not yet been sent.
     * @returns Whether a pending message with `id` was waiting and removed.
     */
    withdraw: (id: string): boolean =>
      Number(this.stmt("DELETE FROM outbox WHERE id = ? AND value ->> '$.status' = 'pending'").run(id).changes) > 0,
  }

  /** Returns SQLite database byte footprint and row counts per table for capacity diagnostics. */
  stats(): {
    bytes: number
    counts: {
      trigger: number; disposition: number; thread: number; ticket: number
      decision: number; outbox: number; effect: number; delivered_message: number; kv: number; budget_usage: number
    }
  } {
    const pageCount = Number(this.stmt('PRAGMA page_count').get()?.page_count ?? 0)
    const pageSize = Number(this.stmt('PRAGMA page_size').get()?.page_size ?? 0)
    const count = (table: string) => Number(this.stmt(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0)
    return {
      bytes: pageCount * pageSize,
      counts: {
        trigger: count('trigger'), disposition: count('disposition'), thread: count('thread'), ticket: count('ticket'),
        decision: count('decision'), outbox: count('outbox'), effect: count('effect'),
        delivered_message: count('delivered_message'), kv: count('kv'), budget_usage: count('budget_usage'),
      },
    }
  }

  /** Runs a bounded SQLite quick integrity check (`PRAGMA quick_check(10)`) alongside current table statistics. */
  integrityCheck(): IntegrityCheckResult {
    const rows = this.db.prepare('PRAGMA quick_check(10)').all() as Record<string, unknown>[]
    const details = rows.map(row => String(Object.values(row)[0] ?? ''))
    const ok = details.length === 1 && details[0] === 'ok'
    return { ok, details, stats: this.stats() }
  }

  /**
   * Creates an online atomic compacted SQLite backup via `VACUUM INTO` strictly inside `backupsDir`.
   * Rejects labels that contain path separators, traversal, or characters outside `[a-zA-Z0-9_-]{1,32}`.
   */
  backup(backupsDir: string, options?: { label?: string; keepLatest?: number }): BackupResult {
    if (!backupsDir || !backupsDir.trim()) throw new RangeError('backupsDir must be non-empty')
    const rawLabel = options?.label?.trim()
    if (rawLabel !== undefined && rawLabel !== '' && !/^[a-zA-Z0-9_-]{1,32}$/.test(rawLabel)) {
      throw new RangeError('Backup label must match /^[a-zA-Z0-9_-]{1,32}$/')
    }
    const keepLatest = options?.keepLatest
    if (keepLatest !== undefined && (!Number.isInteger(keepLatest) || keepLatest < 1)) {
      throw new RangeError('keepLatest must be an integer >= 1')
    }
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
    const realBackupsDir = realpathSync(backupsDir)
    const createdAt = new Date().toISOString()
    const stamp = createdAt.replace(/[-:.]/g, '')
    const suffix = rawLabel ? `-${rawLabel}` : ''
    let fileName = `orchestrator-${stamp}${suffix}.sqlite`
    let targetPath = resolve(realBackupsDir, fileName)
    let collision = 2
    while (existsSync(targetPath)) {
      fileName = `orchestrator-${stamp}-${collision++}${suffix}.sqlite`
      targetPath = resolve(realBackupsDir, fileName)
    }
    if (dirname(targetPath) !== realBackupsDir || !targetPath.startsWith(realBackupsDir + sep)) {
      throw new RangeError('Backup target escapes backups directory')
    }
    this.db.prepare('VACUUM INTO ?').run(targetPath)
    chmodSync(targetPath, 0o600)
    const sizeBytes = statSync(targetPath).size
    let prunedBackups = 0
    if (keepLatest !== undefined) {
      const existing = readdirSync(realBackupsDir)
        .filter(name => /^orchestrator-.*\.sqlite$/.test(name))
        .sort((a, b) => b.localeCompare(a))
      const keep = new Set<string>([fileName])
      for (const name of existing) {
        if (keep.size >= keepLatest) break
        keep.add(name)
      }
      for (const name of existing) {
        if (keep.has(name)) continue
        const candidate = resolve(realBackupsDir, name)
        if (dirname(candidate) !== realBackupsDir || !candidate.startsWith(realBackupsDir + sep)) continue
        rmSync(candidate, { force: true })
        prunedBackups++
      }
    }
    return { fileName, path: targetPath, sizeBytes, createdAt, prunedBackups }
  }

  /**
   * Removes stale ended tickets, unsubscribed idle threads, orphaned triggers/decisions/KV keys, and dead `human`-ended thread subscriptions
   * strictly older than `olderThanDays`, preserving every live ticket, pending outbox message, active effect, and referenced entity.
   */
  prune(options: { olderThanDays: number; now?: number; dryRun?: boolean; pruneOutbox?: boolean }): PruneReport {
    const days = Math.floor(options.olderThanDays)
    if (!Number.isFinite(days) || days < 1) throw new RangeError('olderThanDays must be an integer >= 1')
    const cutoff = new Date((options.now ?? Date.now()) - days * 86_400_000).toISOString()
    const dryRun = !!options.dryRun
    const report = this.atomic(() => {
      // 1. Prune `ended.by === 'human'` ticket subscriptions from threads since they can never auto-wake again.
      const ticketMetaCache = new Map<string, Ticket | undefined>()
      const getTicket = (id: string) => {
        if (!ticketMetaCache.has(id)) ticketMetaCache.set(id, this.tickets.get(id))
        return ticketMetaCache.get(id)
      }
      let prunedSubscriptions = 0
      const updatedSubscriptions = new Map<string, string[]>()
      const dropHumanSubs = new Map<string, { subs: string[]; context?: string[] }>()
      for (const thread of this.read.subscribedThreads()) {
        const drop = new Set(thread.subscriptions.filter(id => getTicket(id)?.ended?.by === 'human'))
        if (!drop.size) continue
        const nextSubs = thread.subscriptions.filter(id => !drop.has(id))
        const nextContext = thread.context?.filter(id => !drop.has(id))
        prunedSubscriptions += drop.size
        updatedSubscriptions.set(thread.key, nextSubs)
        dropHumanSubs.set(thread.key, { subs: nextSubs, ...(nextContext?.length ? { context: nextContext } : {}) })
      }

      // 2. Identify prunable ended tickets with no pending outbox or active effects.
      const hasPendingOutbox = this.stmt("SELECT 1 FROM outbox WHERE value ->> '$.status' = 'pending' AND value ->> '$.ticketId' = ? LIMIT 1")
      const hasActiveEffect = this.stmt("SELECT 1 FROM effect WHERE (kind = 'delivery' AND key = ?) OR (kind = 'launch' AND json_extract(value, '$.ticketId') = ?) LIMIT 1")
      const allTickets = this.tickets.list()
      const prunableTicketIds = new Set<string>()
      for (const t of allTickets) {
        if (!t.ended || t.ended.at >= cutoff || t.updatedAt >= cutoff) continue
        if (hasPendingOutbox.get(t.id) || hasActiveEffect.get(t.id, t.id)) continue
        prunableTicketIds.add(t.id)
      }

      // 3. Collect all triggers and threads protected by remaining tickets or active threads.
      const protectedTriggerIds = new Set<string>()
      const protectedThreadKeys = new Set<string>()
      for (const t of allTickets) {
        if (prunableTicketIds.has(t.id)) continue
        protectedTriggerIds.add(t.origin.triggerId)
        for (const id of t.origin.triggerIds) protectedTriggerIds.add(id)
        for (const input of t.inputs) if (input.kind === 'trigger') protectedTriggerIds.add(input.triggerId)
        for (const f of t.follows ?? []) protectedThreadKeys.add(f.thread)
      }

      // 4. Identify prunable threads (inactive, old last_at, not protected, and zero remaining non-prunable subscriptions).
      const prunableThreadKeys = new Set<string>()
      const threadRows = this.stmt('SELECT key, value FROM thread WHERE active IS NULL AND last_at < ?').all(cutoff) as { key: string; value: string }[]
      for (const row of threadRows) {
        if (protectedThreadKeys.has(row.key)) continue
        const subs = (updatedSubscriptions.get(row.key) ?? (JSON.parse(row.value) as Thread).subscriptions)
          .filter(id => !prunableTicketIds.has(id))
        if (subs.length === 0) prunableThreadKeys.add(row.key)
      }
      if (!dryRun) {
        for (const thread of this.read.subscribedThreads()) {
          if (prunableThreadKeys.has(thread.key)) continue
          const patch = dropHumanSubs.get(thread.key)
          const baseSubs = patch ? patch.subs : thread.subscriptions
          const baseCtx = patch ? patch.context : thread.context
          const nextSubs = baseSubs.filter(id => !prunableTicketIds.has(id))
          const nextCtx = baseCtx?.filter(id => !prunableTicketIds.has(id))
          if (patch || nextSubs.length !== baseSubs.length || (nextCtx?.length ?? 0) !== (baseCtx?.length ?? 0)) {
            const updated: Thread = { ...thread, subscriptions: nextSubs, ...(nextCtx?.length ? { context: nextCtx } : {}) }
            if (!nextCtx?.length) delete updated.context
            this.threads.save(updated)
          }
        }
      }
      const keptThreadsWithSubs = this.stmt('SELECT key FROM thread').all().map(r => String(r.key)).filter(k => !prunableThreadKeys.has(k))
      const keptThreadSet = new Set(keptThreadsWithSubs)

      // 5. Identify prunable triggers (at < cutoff, not protected by kept tickets, not linked to any kept thread).
      const linkStmt = this.stmt('SELECT thread FROM trigger_thread WHERE id = ?')
      const prunableTriggerIds = new Set<string>()
      const oldTriggers = this.stmt('SELECT id FROM trigger WHERE at < ?').all(cutoff) as { id: string }[]
      for (const { id } of oldTriggers) {
        if (protectedTriggerIds.has(id)) continue
        const links = linkStmt.all(id) as { thread: string }[]
        if (links.some(link => keptThreadSet.has(link.thread))) continue
        prunableTriggerIds.add(id)
      }

      // 6. Identify prunable decisions.
      const prunableDecisionIds = new Set<string>()
      const decisionLinksStmt = this.stmt('SELECT trigger FROM decision_trigger WHERE decision = ?')
      const oldDecisions = this.stmt('SELECT id, thread, kind FROM decision WHERE json_valid(value) AND at < ?').all(cutoff) as { id: string; thread: string; kind: string }[]
      for (const d of oldDecisions) {
        if (prunableThreadKeys.has(d.thread)) {
          prunableDecisionIds.add(d.id)
          continue
        }
        if (d.kind === 'ignore' || d.kind === 'unavailable') {
          const triggerIds = (decisionLinksStmt.all(d.id) as { trigger: string }[]).map(r => r.trigger)
          if (triggerIds.length > 0 && triggerIds.every(tid => prunableTriggerIds.has(tid))) {
            prunableDecisionIds.add(d.id)
          }
        }
      }

      // 7. Identify orphaned per-thread and per-worker KV keys belonging exclusively to pruned threads and tickets.
      const candidateKvKeys = new Set<string>()
      for (const keyVal of prunableThreadKeys) {
        if (keyVal.startsWith('github:')) {
          const num = Number(keyVal.slice('github:'.length))
          if (Number.isInteger(num) && num > 0) {
            candidateKvKeys.add(KV.github.cursor(num))
            candidateKvKeys.add(KV.github.ci(num))
          }
        } else if (keyVal.startsWith('feishu:')) {
          candidateKvKeys.add(KV.feishu.seen(keyVal))
          candidateKvKeys.add(KV.feishu.initialized(keyVal))
        }
      }
      for (const tid of prunableTicketIds) {
        const sessionId = `worker-${tid}`
        candidateKvKeys.add(KV.sessions.prompts(sessionId))
        candidateKvKeys.add(KV.sessions.worker(sessionId))
      }
      const hasKv = this.stmt('SELECT 1 FROM kv WHERE key = ?')
      const prunableKvKeys = [...candidateKvKeys].filter(k => !!hasKv.get(k))

      const deliveredToDelete = [...prunableTicketIds].reduce((sum, tid) =>
        sum + Number(this.stmt('SELECT COUNT(*) AS n FROM delivered_message WHERE session = ?').get(`worker-${tid}`)?.n ?? 0), 0)
      const dispositionsToDelete = [...prunableTriggerIds].filter(tid =>
        !!this.stmt('SELECT 1 FROM disposition WHERE id = ?').get(tid)).length
      const outboxToDelete = options.pruneOutbox
        ? Number(this.stmt("SELECT COUNT(*) AS n FROM outbox WHERE json_valid(value) AND value ->> '$.status' != 'pending' AND COALESCE(value ->> '$.dropped.at', value ->> '$.queuedAt', '') < ? AND COALESCE(value ->> '$.dropped.at', value ->> '$.queuedAt', '') != ''").get(cutoff)?.n ?? 0)
        : 0

      if (!dryRun) {
        const delTicket = this.stmt('DELETE FROM ticket WHERE id = ?')
        const delDelivered = this.stmt('DELETE FROM delivered_message WHERE session = ?')
        for (const tid of prunableTicketIds) { delTicket.run(tid); delDelivered.run(`worker-${tid}`) }
        const delThread = this.stmt('DELETE FROM thread WHERE key = ?')
        for (const keyVal of prunableThreadKeys) delThread.run(keyVal)
        const delTrig = this.stmt('DELETE FROM trigger WHERE id = ?')
        const delTrigThread = this.stmt('DELETE FROM trigger_thread WHERE id = ?')
        const delDisp = this.stmt('DELETE FROM disposition WHERE id = ?')
        for (const id of prunableTriggerIds) { delTrig.run(id); delTrigThread.run(id); delDisp.run(id) }
        const delDec = this.stmt('DELETE FROM decision WHERE id = ?')
        for (const id of prunableDecisionIds) delDec.run(id)
        for (const k of prunableKvKeys) this.delete(k)
        if (options.pruneOutbox) {
          this.stmt("DELETE FROM outbox WHERE json_valid(value) AND value ->> '$.status' != 'pending' AND COALESCE(value ->> '$.dropped.at', value ->> '$.queuedAt', '') < ? AND COALESCE(value ->> '$.dropped.at', value ->> '$.queuedAt', '') != ''").run(cutoff)
        }
      }

      return {
        dryRun,
        cutoff,
        deleted: {
          tickets: prunableTicketIds.size,
          threads: prunableThreadKeys.size,
          triggers: prunableTriggerIds.size,
          decisions: prunableDecisionIds.size,
          dispositions: dispositionsToDelete,
          deliveredMessages: deliveredToDelete,
          outbox: outboxToDelete,
          prunedSubscriptions,
          kvKeys: prunableKvKeys.length,
        },
      }
    })
    if (!dryRun) {
      this.db.exec('PRAGMA optimize')
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    }
    return report
  }
}
export { key, threadKey }
export type { ChannelRef }
