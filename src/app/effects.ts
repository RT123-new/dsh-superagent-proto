/**
 * Signals that an effect cannot run right now, such as when processing is paused or all worker slots are full.
 * Effects reschedules the row after the initial retry delay without incrementing its failure count, and DshExecutor throws it from launch and delivery handlers.
 */
export class Later extends Error {}
/** Consecutive failures before an effect kind reports an error, matching the Sources poll failure threshold. */
export const FAILURES_BEFORE_ERROR = 3
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import type { Store } from './store.ts'
import { Probe } from '../infra/metrics-probe.ts'
import { errorRecord, retryDecision, classifyError, healthErrorDetail, healthStoredError } from './retry-policy.ts'
import { AttemptUnknownError, SendNotAttempted } from '../sources/send.ts'

export interface EffectPayloads {
  /** Build an Eval's candidate card and relay it to the main Session; the key is the Eval ID. */
  assessment: { triggerId: string }
  /** Launch a pending Assignment; the key is the Assignment ID. */
  launch: { ticketId: string; assignmentId: string }
  /** Hand a ticket's waiting Inputs to its running Assignment; the key is the Ticket ID. */
  delivery: { ticketId: string }
  /** Steer a report or a candidate into the main Session; the key is the request ID. */
  relay: { text: string }
  /** Inject a notice into the main Session without waking it; the key names what it reports, such as `prompts`. */
  notice: { value: Record<string, unknown>; summary: string }
  /** Send a message for a Channel through its Source; the key is the message ID, whose receipt the Outbox keeps. */
  reply: Record<string, never>
}
export type EffectKind = keyof EffectPayloads
interface Handler<K extends EffectKind> {
  run: (payload: EffectPayloads[K], key: string) => Promise<void>
  /** How many may run at once now; 0 holds the kind, such as while processing is paused. */
  limit: () => number
  /** Initial and maximum retry backoff delays, in milliseconds. */
  retry: readonly [number, number]
  /** Effects run one at a time in queue order, and a failed one holds back later rows of the same kind. */
  ordered: boolean
  /** When true, repeated failures do not mark the effect kind's health entry as `error` (used when failures are already surfaced on a ticket). */
  quiet: boolean
  /** Write a durable attempt-start marker on the row before `run`, for handlers whose remote effect may happen before local settlement. */
  markAttempt: boolean
}
type Options<K extends EffectKind> = Partial<Pick<Handler<K>, 'limit' | 'retry' | 'ordered' | 'quiet' | 'markAttempt'>>
/**
 * Durable attempt markers, kept as a SUFFIX of the existing `error` column so they compose with failure text and never hide
 * the `blocked:` prefix. `[attempt-started]`: an attempt is in flight (or the host died in it). `[attempt-unknown]`: an
 * attempt began and the host stopped before its outcome was recorded, so the remote effect may have happened. Unknown is sticky:
 * later failures keep it. For replies, a recorded success removes the row; ordinary re-enqueue cannot erase an
 * attempt marker, because the key identifies an immutable outbox receipt. Other kinds may replace their payload.
 */
export const ATTEMPT_STARTED = '[attempt-started]'
export const ATTEMPT_UNKNOWN = '[attempt-unknown]'
// Markers are trusted only as the exact suffix we append. Remote failure text is neutralised first so it cannot spoof one.
const neutralise = (text: string): string => text.replaceAll('[attempt-', '(attempt-')
const hasMarker = (error: string, marker: string): boolean => error === marker || error.endsWith(` ${marker}`)
const withMarker = (error: string, marker: string): string => hasMarker(error, marker) ? error : error ? `${error} ${marker}` : marker
/** `seq` preserves the row's queue position; `generation` increments on payload updates so a running attempt does not delete a newer payload. */
interface Row { error: string; key: string; value: string; seq: number; generation: number; attempts: number; due: number; since?: string }
type Task = { kind: EffectKind; key: string; generation: number; done: Promise<void> }

/** Legacy timestamp interval on parked rows; blocked rows never dispatch until explicitly re-enqueued. */
export const BLOCKED_RECHECK_MS = 3600_000

/**
 * Durable SQLite-backed side-effect queue: ordered dispatch, coalescing, bounded retry jitter, visible blocked rows,
 * health reporting and transaction-safe generation guards. Explicit re-enqueue is the only blocked-row rearm.
 */
export class Effects {
  private readonly handlers = new Map<EffectKind, Handler<never>>()
  private readonly health = new Map<EffectKind, HealthEntry>()
  private readonly tasks = new Set<Task>()
  /** Reply attempts whose outcome could not be written; retry persistence, never the provider operation. */
  private readonly unsettledReplies = new Map<string, Row>()
  /** Kinds whose last dispatch failed; the next dispatch that succeeds refreshes their health. */
  private readonly broken = new Set<EffectKind>()
  private seq: number
  private scheduled = false
  /** Effects run only between `start` and `drain`; rows queued before `start` wait, such as while setup is incomplete. */
  private started = false
  private stopped = false
  constructor(private readonly store: Store, private readonly board: Pick<HealthBoard, 'claim'>, private readonly now = () => Date.now(), private readonly probe: Probe = new Probe(undefined),
    /** Randomness source for retry jitter; tests inject a seeded PRNG for deterministic schedules. */
    private readonly rng: () => number = Math.random,
    /** Runtime closing signal (stopping or state lock lost): once true, no effect dispatches. */
    private readonly closing: () => boolean = () => false) {
    this.seq = Number(store.db.prepare('SELECT IFNULL(MAX(seq), 0) AS seq FROM effect').get()?.seq ?? 0)
  }
  /** Upserts an effect in the caller's transaction, coalescing mutable payloads while preserving in-flight or uncertain reply receipts. */
  enqueue<K extends EffectKind>(kind: K, key: string, payload: EffectPayloads[K]): void {
    // A crash-uncertain reply recovers only through explicit operator rearm: an ordinary enqueue (such as a coalesced
    // upsert) must never silently clear its block and make it automatically retryable. Other kinds keep coalescing.
    if (kind === 'reply') {
      const existing = this.store.db.prepare("SELECT error FROM effect WHERE kind = 'reply' AND key = ?").get(key) as { error: string } | undefined
      if (typeof existing?.error === 'string' && (existing.error.startsWith('blocked:unknown_outcome')
        || hasMarker(existing.error, ATTEMPT_STARTED) || hasMarker(existing.error, ATTEMPT_UNKNOWN))) {
        // An identical receipt has no new payload. Never erase the durable marker
        // while a send is in flight or after an operator acknowledged uncertainty.
        this.kick(); return
      }
    }
    this.store.db.prepare(`INSERT INTO effect (kind, key, value, seq, due, since) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, key) DO UPDATE
      SET value = excluded.value, generation = generation + 1, attempts = 0, error = '', due = excluded.due`)
      .run(kind, key, JSON.stringify(payload), ++this.seq, this.now(), new Date(this.now()).toISOString())
    this.kick()
  }
  handle<K extends EffectKind>(kind: K, run: Handler<K>['run'], options: Options<K> = {}): void {
    if (this.handlers.has(kind)) throw new Error(`The ${kind} effects already have a handler`)
    this.health.set(kind, this.board.claim(kind))
    const { limit = () => 1, retry = [2000, 60_000], ordered = false, quiet = false, markAttempt = false } = options
    this.handlers.set(kind, { run, limit: ordered ? () => Math.min(1, limit()) : limit, retry, ordered, quiet, markAttempt } as unknown as Handler<never>)
    this.report(kind)
    this.kick()
  }
  /** Reports the authoritative number of waiting effect rows (all kinds) to the metrics collector; call immediately before reading a snapshot. */
  measure(): void {
    if (!this.probe.enabled) return
    try {
      const total = Number(this.store.db.prepare('SELECT COUNT(*) AS total FROM effect').get()?.total ?? 0)
      const exists = this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? AND key = ? AND generation = ?')
      const running = [...this.tasks].filter(task => exists.get(task.kind, task.key, task.generation)).length
      this.probe.queueLength('effect', Math.max(0, total - running))
    } catch { this.probe.count('metrics_error') }
  }
  pending(kind: EffectKind, key?: string): boolean {
    return key === undefined ? !!this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? LIMIT 1').get(kind) : !!this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? AND key = ?').get(kind, key)
  }
  /** Rows parked as `blocked:` for a kind, oldest first. Remote text is already neutralised; callers may show it. */
  blocked(kind: EffectKind): { key: string; error: string; attempts: number; since: string; generation: number }[] {
    return this.store.db.prepare("SELECT key, error, attempts, since, generation FROM effect WHERE kind = ? AND error LIKE 'blocked:%' ORDER BY seq").all(kind) as never
  }
  /**
   * One bounded page of blocked rows across all kinds in deterministic global `seq` order; `after` is the last seen
   * seq (keyset: rows inserted or removed between pages never shift the continuation). `limit` is required.
   */
  blockedPage(opts: { limit: number; after?: number }): { kind: EffectKind; key: string; error: string; attempts: number; since: string; generation: number; seq: number }[] {
    return this.store.db.prepare("SELECT kind, key, error, attempts, since, generation, seq FROM effect WHERE error LIKE 'blocked:%' AND seq > ? ORDER BY seq LIMIT ?")
      .all(opts.after ?? 0, opts.limit) as never
  }
  /** The authoritative blocked-row total, independent of pagination. */
  blockedCount(): number {
    return Number((this.store.db.prepare("SELECT count(*) AS n FROM effect WHERE error LIKE 'blocked:%'").get() as { n: number }).n)
  }
  /**
   * Explicit operator recovery of a parked row: it becomes due now and is dispatched again (an ordered kind then resumes behind it).
   * Never called automatically. A sticky `[attempt-unknown]` marker is kept, since the earlier attempt's outcome is still not known.
   * Returns false when the row does not exist or is not blocked. The alternative, dropping the row, is `cancel`.
   */
  rearm(kind: EffectKind, key: string, acknowledgement?: { acknowledgeUnknownOutcome?: boolean; acknowledgeExpiredWindow?: boolean; expectedGeneration?: number }): { rearmed: boolean; requiresAcknowledgement?: boolean } {
    return this.store.atomic(() => {
      const row = this.store.db.prepare("SELECT error, generation FROM effect WHERE kind = ? AND key = ? AND error LIKE 'blocked:%'").get(kind, key) as { error: string; generation: number } | undefined
      if (typeof row?.error !== 'string') return { rearmed: false }
      // Refuse while an attempt is (or may be) in flight: rearming would drop its started marker and could run a concurrent duplicate.
      if (hasMarker(row.error, ATTEMPT_STARTED) || [...this.tasks].some(task => task.kind === kind && task.key === key)) return { rearmed: false }
      // A stale rearm request (issued against an older view of the row) must never modify a newer generation: when the
      // caller supplies the generation it saw, the conditional update below matches it atomically.
      if (acknowledgement?.expectedGeneration !== undefined && acknowledgement.expectedGeneration !== row.generation) return { rearmed: false }
      const unknown = hasMarker(row.error, ATTEMPT_UNKNOWN)
      // An unknown-outcome row may duplicate a remote send when retried: the operator must explicitly acknowledge that risk,
      // and the server validates it here rather than trusting a client-side dialog.
      if (unknown && acknowledgement?.acknowledgeUnknownOutcome !== true) return { rearmed: false, requiresAcknowledgement: true }
      const error = unknown ? ATTEMPT_UNKNOWN : ''
      // Conditional update on the exact blocked state (and generation when supplied) read above: a rearm cannot modify a
      // row that changed since (a newer generation, a fresh block, or a row another path already rearmed).
      const result = this.store.db.prepare('UPDATE effect SET error = ?, attempts = 0, due = ?, generation = generation + 1 WHERE kind = ? AND key = ? AND error = ? AND generation = ?')
        .run(error, this.now(), kind, key, row.error, row.generation)
      if (Number(result.changes) !== 1) return { rearmed: false }
      if (kind === 'reply' && acknowledgement?.acknowledgeUnknownOutcome === true && acknowledgement.acknowledgeExpiredWindow === true) {
        this.store.receipts.acknowledgeUnknown(key)
      }
      this.store.afterCommit(() => { this.kick() })
      return { rearmed: true }
    })
  }
  /** Bulk operator recovery across blocked rows, preserving crash/unknown-outcome and in-flight safety guards per row. */
  rearmAll(options?: {
    kind?: EffectKind
    errorClass?: string
    acknowledgeUnknownOutcome?: boolean
    acknowledgeExpiredWindow?: boolean
  }): { rearmed: number; skippedUnknown: number; skippedInFlight: number } {
    const clauses = ["error LIKE 'blocked:%'"]
    const params: (string | number)[] = []
    if (options?.kind) { clauses.push('kind = ?'); params.push(options.kind) }
    if (options?.errorClass) { clauses.push('error LIKE ?'); params.push(`blocked:${options.errorClass}:%`) }
    const rows = this.store.db.prepare(
      `SELECT kind, key, error, generation FROM effect WHERE ${clauses.join(' AND ')} ORDER BY seq`,
    ).all(...params) as Array<{ kind: EffectKind; key: string; error: string; generation: number }>
    let rearmed = 0, skippedUnknown = 0, skippedInFlight = 0
    for (const row of rows) {
      if (hasMarker(row.error, ATTEMPT_STARTED) || [...this.tasks].some(t => t.kind === row.kind && t.key === row.key)) {
        skippedInFlight++
        continue
      }
      if (hasMarker(row.error, ATTEMPT_UNKNOWN) && options?.acknowledgeUnknownOutcome !== true) {
        skippedUnknown++
        continue
      }
      const res = this.rearm(row.kind, row.key, {
        acknowledgeUnknownOutcome: options?.acknowledgeUnknownOutcome,
        acknowledgeExpiredWindow: options?.acknowledgeExpiredWindow,
        expectedGeneration: row.generation,
      })
      if (res.rearmed) rearmed++
    }
    return { rearmed, skippedUnknown, skippedInFlight }
  }
  /** Drops a queued row by kind and key; if it is already running, that attempt finishes normally. */
  cancel(kind: EffectKind, key: string): void {
    this.store.db.prepare('DELETE FROM effect WHERE kind = ? AND key = ?').run(kind, key)
    this.store.afterCommit(() => { this.report(kind) })
  }
  start(): void {
    // An interrupted remote send has an unknown outcome: retrying it automatically can post a duplicate.
    // Keep the existing receipt and row, but require explicit operator rearm for reply effects.
    // This also parks legacy unknown rows that an earlier version could retry automatically.
    const rows = this.store.db.prepare(`SELECT kind, key, error FROM effect WHERE error LIKE ? OR (kind = 'reply' AND error LIKE ?)`)
      .all(`%${ATTEMPT_STARTED}`, `%${ATTEMPT_UNKNOWN}`) as { kind: string; key: string; error: string }[]
    let interrupted = 0, parked = 0
    for (const row of rows) {
      if (row.kind === 'reply') {
        const receipt = this.store.receipts.get(row.key)
        if (receipt && receipt.status !== 'pending') {
          this.store.db.prepare('DELETE FROM effect WHERE kind = ? AND key = ? AND error = ?').run(row.kind, row.key, row.error)
          continue
        }
      }
      const wasStarted = hasMarker(row.error, ATTEMPT_STARTED)
      const wasUnknown = hasMarker(row.error, ATTEMPT_UNKNOWN)
      if (!wasStarted && !wasUnknown) continue
      if (wasStarted) interrupted++
      const settled = wasStarted ? withMarker(row.error.slice(0, -ATTEMPT_STARTED.length).trimEnd(), ATTEMPT_UNKNOWN) : row.error
      const mustPark = row.kind === 'reply' && !settled.startsWith('blocked:')
      const error = mustPark
        ? `blocked:unknown_outcome: remote send may have succeeded; explicit operator review required ${settled}`
        : settled
      if (mustPark) parked++
      if (error !== row.error) this.store.db.prepare('UPDATE effect SET error = ? WHERE kind = ? AND key = ? AND error = ?')
        .run(error, row.kind, row.key, row.error)
      // The attempt marker is the conservative upper bound of provider contact: a crash-parked reply must carry that
      // uncertainty onto its receipt so the pre-dispatch idempotency-window gate can never redispatch it blindly.
      if (mustPark) this.store.receipts.markProviderContact(row.key)
    }
    if (interrupted) this.probe.count('effect_attempt_unknown', interrupted)
    if (parked) {
      this.probe.count('effect_unknown_parked', parked)
      if (this.handlers.has('reply')) this.report('reply')
    }
    this.started = true; this.kick()
  }
  /** Whether the row's last attempt was interrupted before its outcome was recorded (duplicate remote effect possible on retry). */
  attemptUnknown(kind: EffectKind, key: string): boolean {
    if (kind === 'reply' && this.unsettledReplies.has(key)) return true
    const row = this.store.db.prepare('SELECT error FROM effect WHERE kind = ? AND key = ?').get(kind, key)
    return typeof row?.error === 'string' && hasMarker(row.error, ATTEMPT_UNKNOWN)
  }
  /** A running or crash-uncertain attempt cannot be withdrawn as if its provider contact never happened. */
  attemptUnsettled(kind: EffectKind, key: string): boolean {
    if (kind === 'reply' && this.unsettledReplies.has(key)) return true
    const row = this.store.db.prepare('SELECT error FROM effect WHERE kind = ? AND key = ?').get(kind, key)
    return [...this.tasks].some(task => task.kind === kind && task.key === key)
      || (typeof row?.error === 'string' && (hasMarker(row.error, ATTEMPT_STARTED) || hasMarker(row.error, ATTEMPT_UNKNOWN)))
  }
  kick(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; this.dispatch() })
  }
  /** Wakes capacity-deferred (`attempts = 0`) effects of `kinds` immediately without shortening failure backoff delays. */
  wake(kinds: readonly EffectKind[]): void {
    if (!this.started || this.stopped || this.closing() || !kinds.length) return
    const now = this.now()
    const placeholders = kinds.map(() => '?').join(',')
    const result = this.store.db.prepare(
      `UPDATE effect SET due = ? WHERE kind IN (${placeholders}) AND attempts = 0 AND due > ? AND error NOT LIKE 'blocked:%' AND error NOT LIKE ?`,
    ).run(now, ...kinds, now, `%${ATTEMPT_STARTED}`)
    if (Number(result.changes) > 0) this.kick()
  }
  /** Resolves once no effect of `kind` (or of any kind) is running and none can start because none is due or `limit()` has no room. */
  async idle(kind?: EffectKind): Promise<void> {
    for (;;) {
      this.dispatch()
      const running = [...this.tasks].filter(task => kind === undefined || task.kind === kind).map(task => task.done)
      if (!running.length) return
      await Promise.allSettled(running)
    }
  }
  /** Stops starting new effects and waits for running ones; waiting rows remain in SQLite for the next start. */
  async drain(): Promise<void> {
    this.stopped = true
    await Promise.allSettled([...this.tasks].map(task => task.done))
  }
  private dispatch(): void {
    if (!this.started || this.stopped || this.closing()) return
    for (const [kind, handler] of this.handlers) {
      try {
        if (kind === 'reply') this.parkUnsettledReplies()
        const running = new Set([...this.tasks].filter(task => task.kind === kind).map(task => task.key))
        // Ordered kinds block behind their oldest row even when it is not yet due; limit() is queried only after ready rows exist.
        const rows = (handler.ordered
          ? this.store.db.prepare('SELECT key, value, seq, generation, attempts, due, since, error FROM effect WHERE kind = ? ORDER BY seq LIMIT 1').all(kind)
          : this.store.db.prepare("SELECT key, value, seq, generation, attempts, due, since, error FROM effect WHERE kind = ? AND due <= ? AND error NOT LIKE 'blocked:%' ORDER BY seq LIMIT ?")
            .all(kind, this.now(), 16 + running.size)) as unknown as Row[]
        const ready = handler.ordered && running.size ? [] : rows.filter(row => !row.error.startsWith('blocked:') && row.due <= this.now() && !running.has(row.key))
        let room = ready.length ? handler.limit() - running.size : 0
        for (const row of ready) {
          if (room-- <= 0) break
          this.run(kind, handler, row)
        }
        if (this.broken.delete(kind)) this.report(kind)
      } catch (error) { this.failed(kind, error) }
    }
  }
  /** Reconcile failed local settlement once SQLite recovers, preserving the original generation and receipt. */
  private parkUnsettledReplies(): void {
    for (const [key, row] of this.unsettledReplies) {
      this.store.atomic(() => {
        const own = ['reply', key, row.seq, row.generation] as const
        const current = this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? AND key = ? AND seq = ? AND generation = ?').get(...own)
        if (!current) return // A newer, explicitly authorized generation or a settled receipt owns this key now.
        const receipt = this.store.receipts.get(key)
        if (receipt && receipt.status !== 'pending') {
          this.store.db.prepare('DELETE FROM effect WHERE kind = ? AND key = ? AND seq = ? AND generation = ?').run(...own)
          return
        }
        this.store.receipts.markProviderContact(key)
        this.store.db.prepare('UPDATE effect SET error = ?, attempts = MAX(attempts, ?), due = ? WHERE kind = ? AND key = ? AND seq = ? AND generation = ?')
          .run(`blocked:unknown_outcome: local delivery outcome could not be persisted ${ATTEMPT_UNKNOWN}`,
            row.attempts + 1, this.now() + BLOCKED_RECHECK_MS, ...own)
      })
      // A failed transaction leaves the guard in place. A later pump retries only this local repair.
      this.unsettledReplies.delete(key)
    }
  }
  private run(kind: EffectKind, handler: Handler<never>, row: Row): void {
    const task: Task = { kind, key: row.key, generation: row.generation, done: Promise.resolve() }
    task.done = this.attempt(kind, handler, row)
      .catch((error: unknown) => {
        if (kind === 'reply' && handler.markAttempt) this.unsettledReplies.set(row.key, row)
        this.failed(kind, error)
      })
      .finally(() => { this.tasks.delete(task); this.kick() })
    this.tasks.add(task)
  }
  private async attempt(kind: EffectKind, handler: Handler<never>, row: Row): Promise<void> {
    let failure: { error: unknown } | undefined
    // Wall-clock, persisted: `due` to start is scheduling lateness; `since` (first enqueue, kept across coalescing and retries) to
    // start is the total age including retry backoff. Neither is a monotonic measurement and both are clamped at 0.
    const startedAt = this.now(), since = row.since ? Date.parse(row.since) : Number.NaN
    this.probe.observe('effect_schedule_lateness', 'internal', Math.max(0, startedAt - row.due))
    if (Number.isFinite(since)) this.probe.observe('effect_total_age', 'internal', Math.max(0, startedAt - since))
    const stop = this.probe.timer('effect_run', 'internal')
    if (handler.markAttempt && !hasMarker(row.error, ATTEMPT_UNKNOWN)) {
      // Written before the remote effect so a crash after provider acceptance is not durably identical to "never attempted".
      // Applies to every attempt, including retries after failures; an existing unknown marker is kept, not replaced.
      this.store.db.prepare(`UPDATE effect SET error = ? WHERE kind = ? AND key = ? AND seq = ? AND generation = ?`)
        .run(withMarker(row.error, ATTEMPT_STARTED), kind, row.key, row.seq, row.generation)
    }
    const unknownBefore = hasMarker(row.error, ATTEMPT_UNKNOWN)
    try { await handler.run(JSON.parse(row.value) as never, row.key) } catch (error) { failure = { error } }
    stop(failure ? 'failed' : 'ok')
    if (failure) this.probe.count(failure.error instanceof Later ? 'effect_later' : 'effect_retry')
    // Match seq and generation so a row replaced or re-queued while running is not overwritten.
    const keep = (text: string): string => unknownBefore ? withMarker(text, ATTEMPT_UNKNOWN) : text
    const own = 'kind = ? AND key = ? AND seq = ? AND generation = ?', ownRow = [kind, row.key, row.seq, row.generation] as const
    if (!failure) this.store.db.prepare(`DELETE FROM effect WHERE ${own}`).run(...ownRow)
    else if (failure.error instanceof Later) {
      // `Later` means nothing was sent: drop only the in-flight marker, keep a sticky unknown one (even during drain).
      this.store.db.prepare(`UPDATE effect SET due = ?, error = ? WHERE ${own}`).run(this.now() + handler.retry[0], row.error, ...ownRow)
    } else if (failure.error instanceof SendNotAttempted && !failure.error.permanent && failure.error.cause === undefined) {
      // Proven not attempted for a LOCAL reason (liveness, validation): same treatment as Later (even during drain).
      this.store.db.prepare(`UPDATE effect SET due = ?, error = ? WHERE ${own}`).run(this.now() + handler.retry[0], row.error, ...ownRow)
    }
    // Leave running rows untouched on shutdown so they retry on the next start.
    else if (this.stopped) return
    else if (failure.error instanceof SendNotAttempted && !failure.error.permanent) {
      // Proven not attempted against the PROVIDER (a pre-send read failed): the original cause keeps its policy -
      // unauthorised parks visibly, a typed rate-limit embargo floors the next attempt - while no remote attempt
      // marker is written and no POST occurs. A retry DOES advance the retry counter and persist a bounded classified
      // error record: the counter is a read-failure count (never a remote-attempt marker) and without it the row would
      // retry forever at first-attempt jitter with health stuck at ready.
      const decision = retryDecision(failure.error.cause, row.attempts, handler.retry[0], handler.retry[1], this.rng, this.now())
      if (decision.retry) this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
        .run(keep(neutralise(errorRecord(failure.error.cause, decision.class))), this.now() + decision.delay, ...ownRow)
      else this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
        .run(keep(neutralise(`blocked:${decision.class}: ${errorRecord(failure.error.cause, decision.class)}`)), this.now() + BLOCKED_RECHECK_MS, ...ownRow)
    } else if (failure.error instanceof SendNotAttempted) {
      // Proven not attempted and permanently invalid: park visibly without an attempt marker; no retry can succeed.
      this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
        .run(keep(neutralise(`blocked:permanent: ${errorRecord(failure.error, 'permanent')}`)), this.now() + BLOCKED_RECHECK_MS, ...ownRow)
    } else if (failure.error instanceof AttemptUnknownError) {
      // A provider may have accepted the send and the channel has no proven idempotency: park exactly like the crash
      // path (blocked, unknown marker, explicit acknowledged rearm is the only recovery), never an automatic retry.
      this.probe.count('effect_attempt_unknown')
      this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
        .run(withMarker(neutralise(`blocked:unknown_outcome: ${errorRecord(failure.error.cause, classifyError(failure.error.cause))}`), ATTEMPT_UNKNOWN), this.now() + BLOCKED_RECHECK_MS, ...ownRow)
    } else {
      const decision = retryDecision(failure.error, row.attempts, handler.retry[0], handler.retry[1], this.rng, this.now())
      if (decision.retry) {
        // Bounded-jitter exponential backoff (Issue 15): keeps the kind's configured base/max as d_base/d_max.
        this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
          .run(keep(neutralise(errorRecord(failure.error, decision.class))), this.now() + decision.delay, ...ownRow)
      } else {
        // Permanent/unauthorised/cancelled/programming failures are never silently dropped: park the row visibly
        // (`blocked:<class>` surfaces in health at once), never dispatch them again until explicit re-enqueue,
        // whose upsert resets attempts and due. Policy-transition effects reach here only via real handler failures.
        this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
          .run(keep(neutralise(`blocked:${decision.class}: ${errorRecord(failure.error, decision.class)}`)), this.now() + BLOCKED_RECHECK_MS, ...ownRow)
      }
    }
    if (!this.stopped) this.report(kind)
  }
  private failed(kind: EffectKind, error: unknown): void {
    this.broken.add(kind)
    // §10: a typed class + whitelisted status only; arbitrary error prose (provider remote text) never reaches the operator panel.
    this.health.get(kind)?.set({ state: 'error', detail: `The effect queue failed: ${healthErrorDetail(error)}`, at: new Date(this.now()).toISOString() })
  }
  private report(kind: EffectKind): void {
    const row = this.store.db.prepare(`SELECT COUNT(*) AS waiting, MIN(since) AS since, MAX(attempts) AS attempts,
      (SELECT error FROM effect WHERE kind = ? AND attempts > 0 ORDER BY (error LIKE 'blocked:%') DESC, seq DESC LIMIT 1) AS error,
      SUM(CASE WHEN error LIKE 'blocked:%' THEN 1 ELSE 0 END) AS blocked FROM effect WHERE kind = ?`).get(kind, kind)
    const waiting = Number(row?.waiting ?? 0)
    const blocked = Number(row?.blocked ?? 0) > 0
    const failing = (Number(row?.attempts ?? 0) >= FAILURES_BEFORE_ERROR || blocked) && (!this.handlers.get(kind)?.quiet || blocked)
    const detail = waiting ? `${waiting} waiting since ${String(row?.since)}` : 'Nothing waiting'
    this.health.get(kind)?.set(failing
      ? { state: 'error', detail: `${detail}; the last failure: ${healthStoredError(row?.error)}`, at: new Date(this.now()).toISOString() }
      : { state: 'ready', detail, at: new Date(this.now()).toISOString() })
  }
}
