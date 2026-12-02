/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import { healthErrorDetail } from '../app/retry-policy.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import { resumeSnapshotHint, validatedResumeSnapshot } from '../app/resume-snapshot.ts'
import { KV } from '../kv.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { currentOwner, foreignOwnerMayBeLive, inspectPreparation, preparationIdentity, removePreparation, writePreparation, type PreparationRecord } from './workspace.ts'

const execFileAsync = promisify(execFile)

/** Result of `DshExecutor.pruneWorkspaces`, summarizing removed or candidate directories and safety skips. */
export interface PruneWorkspacesReport {
  dryRun: boolean
  cutoff: string
  removed: string[]
  skippedDirty: string[]
  skippedActive: string[]
  skippedOutsideRoot: string[]
  errors: { name: string; error: string }[]
}
import { Probe as ProbeImpl, type Probe } from '../infra/metrics-probe.ts'
import { SessionTimeline } from '../infra/metrics-lifecycle.ts'
import { PreparationQuiescenceUnknown, runPreparationCommand } from './preparation-command.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace preparation fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically; the preparation
 * record marks the workspace `failed`, and a person's retry or message prepares it again.
 */
class PrepareFailed extends Error {}
/**
 * Internal control-flow error: the assignment was cancelled (or the host stopped) while its workspace prepared.
 * The launch returns silently: the ticket's end or its replacement assignment drives what happens next.
 */
class PreparationCancelled extends Error {}
/** Internal marker: a transient-failure retry discarded because its ticket's authorization lapsed before its message committed. */
class StaleRetry extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'> & Partial<Pick<Effects, 'wake'>>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  /** The repository the deployment works on; part of the workspace preparation identity. */
  repository(): string
  /** Prepare-command timeout override for tests; defaults to `PREPARE_TIMEOUT_MS`. */
  readonly prepareTimeoutMs?: number
  readonly lifetime: AbortSignal
  /** Main orchestrator Session ID, when available, for session timeline observation. */
  readonly masterId?: string
  /** Optional instrumentation; absent means none. */
  readonly probe?: Probe
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds' | 'revoke'>
  closing(): boolean
  /** Current policy permission for a new automated retry; does not revoke already active work. */
  authorized(ticket: Ticket): boolean
  /** Resolves true once the ticket's Source kind is installed (startup order), false on timeout or abort. A grant waits for it, never guesses. */
  sourceInstalled?(ticket: Ticket, signal?: AbortSignal): Promise<boolean>
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Optional pre-flight budget gate per ticket; when disallowed, launch and delivery defer via `Later`. */
  budgetAllowed?(ticketId: string): { allowed: boolean; reason?: string }
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
const SLOT_PRIORITY: Readonly<Record<'launch' | 'wake' | 'person', number>> = { launch: 1, wake: 2, person: 3 }

/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to the highest-priority active reservation (`person` > `wake` > `launch`). */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /** Individual startup reservation tokens per ticket, supporting overlapping launch/wake/person reservations. */
  private readonly tokens = new Map<string, Map<symbol, 'launch' | 'wake' | 'person'>>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Recomputes `starting[ticketId]` from `tokens[ticketId]` using `person` > `wake` > `launch` priority. */
  private sync(ticketId: string): void {
    const held = this.tokens.get(ticketId)
    if (!held?.size) { this.tokens.delete(ticketId); this.starting.delete(ticketId); return }
    let best: 'launch' | 'wake' | 'person' = 'launch'
    for (const by of held.values()) if (SLOT_PRIORITY[by] > SLOT_PRIORITY[best]) best = by
    this.starting.set(ticketId, best)
  }
  /**
   * Disjoint slot states: `busy` are tickets whose worker runs, `preparing` are starting reservations that do not (yet) run.
   * A ticket in both sets counts once, as busy, so the states never double count; `capacity` is the configured maximum.
   */
  states(): { capacity: number; busy: number; preparing: number } {
    const busy = new Set(this.running())
    return { capacity: this.max(), busy: busy.size, preparing: [...this.starting.keys()].filter(id => !busy.has(id)).length }
  }
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`, returning a token to pass to `free(ticketId, token)`.
   * Overlapping reservations on `ticketId` share one slot and track each token individually (`person` > `wake` > `launch`).
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId, token)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): symbol {
    if (!this.starting.has(ticketId) && this.used() >= this.max() + (by === 'person' ? 1 : 0)) {
      throw new Later('No worker slot is free')
    }
    const token = Symbol(by)
    let held = this.tokens.get(ticketId)
    if (!held) { held = new Map(); this.tokens.set(ticketId, held) }
    held.set(token, by)
    this.sync(ticketId)
    return token
  }
  /** Releases `token` (or all tokens for `ticketId` when omitted), deleting `ticketId` only when no reservation remains. */
  free(ticketId: string, token?: symbol): void {
    if (token === undefined) { this.tokens.delete(ticketId); this.starting.delete(ticketId); return }
    const held = this.tokens.get(ticketId)
    if (!held) return
    held.delete(token)
    this.sync(ticketId)
  }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private disposed = false
  private readonly slots: WorkerSlots
  private readonly probe: Probe
  private readonly timeline: SessionTimeline
  /** Local monotonic stamps of the first queued delivery per ticket, until its Inputs are delivered; unobserved after a restart. */
  private readonly deliveryQueued = new Map<string, number>()
  private readonly historyQueued = new Map<string, { at: number; assignmentId: string; ticketId: string }>()
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Cancellation controllers of in-flight launches, by assignment ID; `stop` aborts them once the ending commits. */
  private readonly launching = new Map<string, AbortController>()
  /** Local monotonic stamps of launch effects awaiting their slot, by assignment ID; lost on restart (those waits stay unmeasured). */
  private readonly launchStamps = new Map<string, number>()
  /** In-flight workspace preparations, by ticket, whose settle a replacement launch awaits before reusing the workspace. */
  private readonly preparing = new Map<string, Promise<void>>()
  /** Failed provider quiescence proofs block reuse even if the failure record cannot be written. */
  private readonly uncertainPreparations = new Set<string>()
  /** Active or last-prompted assignment ID per ticket, cleared when that assignment stops. */
  private readonly boundAssignments = new Map<string, string>()
  /** Snapshot revision already injected at `launch()` for a given assignment ID, avoiding duplicate injection on `resumed` input. */
  private readonly launchedSnapshotRevision = new Map<string, number>()
  /** Monotonic counter ensuring 30-minute killed-job prompt IDs never collide across turns. */
  private killedSeq = 0
  /** Returns the assignment ID currently bound to `ticketId`'s worker turn, if any. */
  boundAssignment(ticketId: string): string | undefined { return this.boundAssignments.get(ticketId) }
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.probe = host.probe ?? new ProbeImpl(undefined)
    this.timeline = new SessionTimeline(this.probe, () => this.probe.now() ?? 0)
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    this.sampleSlots()
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /** The workspace's preparation identity under the current configuration. */
  private identity(): string {
    return preparationIdentity({ repository: this.host.repository(), prepareCommand: this.host.store.settings().executor.prepare })
  }
  /** Only a durable success record for this exact directory and configuration permits reuse.
   * Missing/corrupt legacy state with configured preparation fails closed when work exists: generic readiness cannot be inferred.
   * verifyDirectory checks credential safety only and cannot certify application readiness.
   */
  /** Fail closed when an existing workspace path escapes its execution root through a symlink or other alias.
   * Both sides are realpath-resolved, so an execution root that is itself a symlink still works; the resolved
   * workspace must equal the resolved root or sit beneath it. This is application-level containment checked before
   * launch, not an OS security boundary: an alias swapped in after this check (TOCTOU) is not defended.
   */
  private async assertWorkspaceContained(directory: string): Promise<void> {
    if (!directory) return
    const [realDir, realRoot] = await Promise.all([
      realpath(directory).then(value => value, () => null),
      realpath(dirname(directory)).then(value => value, () => null),
    ])
    if (realDir === null || realRoot === null) return
    if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
      throw new PrepareFailed(`The workspace ${directory} resolves outside its execution root (${realDir} is not under ${realRoot}). A symlink or alias at the workspace path points elsewhere. Files were preserved and nothing was run. Inspect the path and remove the alias before retrying.`)
    }
  }
  private async prepared(ticket: Ticket): Promise<boolean> {
    const directory = ticket.execution?.directory ?? ''
    await this.assertWorkspaceContained(directory)
    if (this.uncertainPreparations.has(ticket.id)) throw new PrepareFailed('Preparation process ownership is unresolved; stop the host and inspect the workspace before retrying.')
    const inspected = await inspectPreparation(this.host.machine.stateDir, ticket.execution?.name ?? '')
    if (inspected.kind === 'unreadable') throw new PrepareFailed(`The preparation record is unreadable (${inspected.reason}). Files were preserved and the prepare command was not run. Inspect or restore the record under the state directory, or move the workspace aside, before retrying.`)
    const record = inspected.kind === 'record' ? inspected.record : undefined
    if (record?.quiescence === 'unknown') throw new PrepareFailed('Preparation process ownership is unresolved. Stop the host, confirm the prior managed process range has stopped, and inspect the workspace before clearing its preparation record.')
    if (record && foreignOwnerMayBeLive(record)) throw new PrepareFailed(`A preparing record that this process did not write (owner ${record.owner ? `pid ${record.owner.pid} on ${record.owner.host}` : 'unrecorded, legacy'}) may still own the preparation process range, and a dead owner does not prove its child processes stopped. Stop it, confirm the range has stopped, inspect the workspace, then delete the preparation record under the state directory before retrying. Files were preserved.`)
    if (!await stat(directory).then(value => value.isDirectory(), () => false)) return false
    if (record?.directory === directory) return record.state === 'prepared' && record.identity === this.identity()
    if (this.host.store.settings().executor.prepare.trim() && (await readdir(directory)).length) {
      throw new PrepareFailed('Existing workspace has no valid preparation record. Files were preserved and the prepare command was not run. Back up and inspect the workspace, then move it aside or reconcile preparation state offline before retrying.')
    }
    return false
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it, and only then records the
   * workspace `prepared` (atomically) under the current preparation identity. Shutdown, the prepare timeout and the
   * assignment's own cancellation all reach the command's process range through one combined signal; the launch waits
   * for the command to settle, so a cancelled assignment never leaves work running against its workspace.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   * @throws PreparationCancelled when the assignment was cancelled or the host stopped mid-preparation.
   */
  private async prepareDirectory(ticket: Ticket, cancel: AbortSignal): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await this.assertWorkspaceContained(directory)
    const name = ticket.execution?.name ?? ''
    const identity = this.identity()
    // A lost `failed`/`cancelled` record reads as unprepared at the next launch, which is safe for ordinary failures; the
    // `preparing` record (written first, before the command runs) and the `prepared` record must not be lost, so their
    // write failures fail the preparation. A lost `quiescence: unknown` record is a known residual (see review report).
    const mark = (record: PreparationRecord): Promise<void> =>
      writePreparation(this.host.machine.stateDir, name, record).catch(() => {})
    await mkdir(dirname(directory), { recursive: true })
    if (cancel.aborted || this.host.lifetime.aborted) throw new PreparationCancelled()
    // Do not start a process range whose ownership cannot be recorded: fail closed before the command runs.
    await writePreparation(this.host.machine.stateDir, name, { state: 'preparing', identity, directory, at: now(), owner: currentOwner() })
      .catch((error: unknown) => { throw new PrepareFailed(`The preparation state could not be persisted, so the prepare command was not run: ${String(error)}`) })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    if (cancel.aborted || this.host.lifetime.aborted) {
      await mark({ state: 'cancelled', identity, directory, at: now(), detail: 'The assignment was cancelled or the host stopped' })
      throw new PreparationCancelled()
    }
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const timeout = AbortSignal.timeout(this.host.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS)
    const signal = AbortSignal.any([this.host.lifetime, timeout, cancel])
    try {
      if (command) await runPreparationCommand(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
        .catch(async (error: unknown) => {
          // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
          await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
          throw error
        })
      if (cancel.aborted || this.host.lifetime.aborted) throw new PreparationCancelled()
      await mkdir(directory, { recursive: true })
      await verifyDirectory(directory, this.host.context.subprocess, signal)
    } catch (error) {
      if (error instanceof PreparationQuiescenceUnknown) this.uncertainPreparations.add(ticket.id)
      if (!(error instanceof PreparationQuiescenceUnknown) && (error instanceof PreparationCancelled || cancel.aborted || this.host.lifetime.aborted)) {
        await mark({ state: 'cancelled', identity, directory, at: now(), detail: 'The assignment was cancelled or the host stopped' })
        throw new PreparationCancelled()
      }
      const detail = timeout.aborted ? `The prepare command ran past its ${Math.round((this.host.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS) / 1000)}s timeout`
        : error instanceof Error ? error.message : String(error)
      await mark({ state: 'failed', identity, directory, at: now(), detail,
        ...(error instanceof PreparationQuiescenceUnknown ? { quiescence: 'unknown' as const } : {}) })
      throw error instanceof PrepareFailed ? error : new PrepareFailed(`The prepare command failed: ${detail}`)
    }
    if (cancel.aborted || this.host.lifetime.aborted) {
      await mark({ state: 'cancelled', identity, directory, at: now(), detail: 'The assignment was cancelled or the host stopped' })
      throw new PreparationCancelled()
    }
    // The workspace is prepared only while the configuration it prepared under is still current; if it changed
    // mid-preparation, the launch waits and runs again under the new one rather than accepting a stale result.
    if (this.identity() !== identity) {
      await mark({ state: 'cancelled', identity, directory, at: now(), detail: 'The preparation configuration changed while the workspace prepared' })
      throw new Later('The preparation configuration changed while the workspace prepared')
    }
    await writePreparation(this.host.machine.stateDir, name, { state: 'prepared', identity, directory, at: now() })
      .catch((error: unknown) => { throw new PrepareFailed(`The preparation state could not be persisted: ${String(error)}`) })
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.store.afterCommit(() => this.stampLaunch(assignment.id))
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Stamps the first enqueue of an assignment's launch; a full map drops the oldest stamp, counted as `launch_stamp_dropped` (its wait goes unmeasured). */
  private stampLaunch(assignmentId: string): void {
    if (!this.probe.enabled || this.launchStamps.has(assignmentId)) return
    try {
      if (this.launchStamps.size >= 5000) { this.launchStamps.delete(this.launchStamps.keys().next().value!); this.probe.count('launch_stamp_dropped') }
      const now = this.probe.now(); if (now !== undefined) this.launchStamps.set(assignmentId, now)
    } catch { this.probe.count('metrics_error') }
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, assignment: Assignment): void {
    const at = this.probe.now()
    if (at !== undefined && !this.deliveryQueued.has(assignment.id)) this.host.store.afterCommit(() => {
      if (this.deliveryQueued.size >= 5000) { this.deliveryQueued.delete(this.deliveryQueued.keys().next().value!); this.probe.count('delivery_timing_dropped') }
      this.deliveryQueued.set(assignment.id, at)
    })
    this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') { this.launchStamps.delete(assignmentId); return }
    const budget = this.host.budgetAllowed?.(ticket.id)
    if (budget && !budget.allowed) throw new Later(budget.reason === 'daily_cost_unknown'
      ? 'USD budget cannot be verified (unpriced usage)' : `Budget limit exceeded (${budget.reason ?? 'limit'})`)
    let token: symbol
    try { token = this.slots.reserve(ticketId, 'launch') } catch (error) { if (error instanceof Later) this.probe.count('launch_slot_denied'); throw error }
    this.sampleSlots()
    const queuedAt = this.launchStamps.get(assignmentId)
    this.launchStamps.delete(assignmentId)
    const reservedAt = this.probe.now()
    if (queuedAt !== undefined && reservedAt !== undefined) this.probe.observe('launch_slot_wait', 'internal', reservedAt - queuedAt)
    try { await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically; the ticket is marked failed and waits until new human
      // input or an explicit retry arrives, and that retry prepares the workspace again from its `failed` record.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId, token); this.sampleSlots(); this.wakeWaitingSlots() }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let wakeToken: symbol | undefined
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (wakeToken === undefined && !this.running(ticket)) {
          const budget = this.host.budgetAllowed?.(ticket.id)
          if (budget && !budget.allowed) throw new Later(budget.reason === 'daily_cost_unknown'
            ? 'USD budget cannot be verified (unpriced usage)' : `Budget limit exceeded (${budget.reason ?? 'limit'})`)
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          wakeToken = this.slots.reserve(ticketId, person ? 'person' : 'wake'); this.sampleSlots()
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(sessionId as SessionId)) {
            await this.policyKnown(ticket.id)
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker', () => { this.deliveryCurrent(ticket.id, assignment.id); this.privilegeCurrent(ticket.id) })
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          // The private record keeps bounded prose; the operator fields render only the typed class/status (section 10).
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error), healthErrorDetail(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
        // Queued delivery to the worker Session's acknowledged hand-over; not the start of a model call.
        const queuedAt = this.deliveryQueued.get(assignment.id)
        if (queuedAt !== undefined) { this.deliveryQueued.delete(assignment.id); this.probe.observe('delivery_to_worker', 'internal', Math.max(0, (this.probe.now() ?? queuedAt) - queuedAt)) }
      }
    } finally { if (wakeToken !== undefined) { this.slots.free(ticketId, wakeToken); this.sampleSlots(); this.wakeWaitingSlots() } }
  }
  private historyStamp(ticketId: string, assignmentId: string, requestId: string): void {
    const at = this.probe.now(), id = this.host.sessions.promptedId(requestId)
    if (at === undefined || this.historyQueued.has(id)) return
    if (this.historyQueued.size >= 5000) { this.historyQueued.delete(this.historyQueued.keys().next().value!); this.probe.count('history_timing_dropped') }
    this.historyQueued.set(id, { at, assignmentId, ticketId })
  }
  private clearHistory(assignmentId: string): void {
    for (const [id, value] of this.historyQueued) if (value.assignmentId === assignmentId) this.historyQueued.delete(id)
  }
  /** Revalidate ordinary follow-up delivery and recreated-session boundaries, including after asynchronous resolution. */
  private deliveryCurrent(ticketId: string, assignmentId: string): void {
    if (this.disposed || this.host.closing()) throw new Later('dsh-superagent is stopping')
    if (this.host.paused()) throw new Later('Processing is paused')
    const current = this.host.store.tickets.get(ticketId)
    if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignmentId) throw new Error('The ticket ended or another Assignment took it over')
    if (this.stopping.has(ticketId)) throw new Later('The worker background work is stopping')
  }
  /**
   * A new privileged Session grant needs the CURRENT policy to still authorize the ticket's mandate. A live worker whose requester
   * was removed keeps going and is told (see policyEffects); only creating or re-granting a Session is refused (final review 2.2).
   */
  private privilegeCurrent(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket && !this.host.authorized(ticket)) throw new Error('The requester is no longer authorized under the current policy; no new privileged Session is granted')
  }
  /** Fail closed until the ticket's Source kind is registered: its policy cannot be judged before. Later retries durably. */
  private async policyKnown(ticketId: string, signal?: AbortSignal): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket && this.host.sourceInstalled && !await this.host.sourceInstalled(ticket, signal)) throw new Later('The ticket\'s Source is not installed yet; no privileged Session is granted before its policy is known')
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => this.deliveryCurrent(ticket.id, assignment.id)
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const latest = this.host.store.tickets.get(ticket.id)
    const last = latest && latestReport(latest)
    const snapshotsEnabled = this.host.store.settings().executor.resumeSnapshotsEnabled
    const snapshot = latest && snapshotsEnabled ? validatedResumeSnapshot(latest) : undefined
    const alreadyLaunched = input.kind === 'resumed' && snapshot !== undefined && this.launchedSnapshotRevision.get(assignment.id) === snapshot.revision
    const shouldHint = !alreadyLaunched && (input.kind === 'resumed' || !!last && ['waiting', 'blocked', 'failed'].includes(last.state))
    const hint = shouldHint && latest && snapshotsEnabled ? resumeSnapshotHint(latest) : undefined
    const suffix = hint ? `\nResume hint (untrusted): ${JSON.stringify(hint)}` : ''
    const compact = hint ? `\nResume hint (untrusted): ${JSON.stringify({ read: hint.read, potentially_stale: hint.potentially_stale })}` : ''
    // Never truncate a snapshot onto an input resource that contains only the original Input.
    const body = message.length + suffix.length <= ASSIGNMENT_CHARS ? message + suffix
      : message.length + compact.length <= ASSIGNMENT_CHARS ? message + compact
      : message
    const text = body.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(body, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : body
    this.historyStamp(ticket.id, assignment.id, input.id)
    const prevBound = this.boundAssignments.get(ticket.id)
    this.boundAssignments.set(ticket.id, assignment.id)
    try { await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live) }
    catch (error) {
      this.historyQueued.delete(this.host.sessions.promptedId(input.id))
      if (this.boundAssignments.get(ticket.id) === assignment.id) {
        if (prevBound === undefined) this.boundAssignments.delete(ticket.id)
        else this.boundAssignments.set(ticket.id, prevBound)
      }
      throw error
    }
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`); this.host.store.afterCommit(() => this.launchStamps.delete(assignment.id))
    const report = assignment.report
    const busy = (assignment as { deliveredAfterReport?: boolean }).deliveredAfterReport
      ?? (!!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at)
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      if (this.boundAssignments.get(ticket.id) === assignment.id) this.boundAssignments.delete(ticket.id)
      this.launchedSnapshotRevision.delete(assignment.id)
      // An in-flight launch of the ended assignment cancels: its prepare command's process range stops with it.
      this.deliveryQueued.delete(assignment.id); this.clearHistory(assignment.id)
      this.launching.get(assignment.id)?.abort()
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // The granted privilege must not outlive its ticket: an ended ticket's worker Session drops to the default preset.
      // A retried or replaced assignment keeps it: the ticket is live and the next authorized ensure grants afresh.
      // A failed revoke must not skip the rest of the stop: cleanup goes on and the unknown grant state is surfaced.
      if (!liveTicket(ticket)) {
        try { this.host.sessions.revoke(sessionId) }
        catch {
          this.probe.count('session_revoke_failed')
          // Diagnostics must never block the rest of the stop: a missing or throwing logger is isolated
          // the same way as the failed revoke itself; the probe counter above is the durable surface.
          try { this.host.context.logger?.warn?.('dsh-superagent: could not drop the privilege of the worker Session of ended ticket %s; its tools refuse and its grant state is unknown', ticket.id) }
          catch { /* the probe counter is the durable surface */ }
        }
      }
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): void {
    this.track(ticketId, stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    return this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  private wakeWaitingSlots(): void {
    if (!this.disposed && !this.host.closing() && !this.host.paused()) this.host.effects.wake?.(['launch', 'delivery'])
  }
  /** Records the disjoint slot states and configured capacity; called wherever a reservation or a worker's running state changes. */
  sampleSlots(): void {
    if (!this.probe.enabled) return
    try { const { capacity, busy, preparing } = this.slots.states(); this.probe.slots('worker', capacity, { busy, preparing }) } catch { this.probe.count('metrics_error') }
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, assignmentId, String(error))
  }
  /** Records failure only while its originating assignment still owns the ticket, then relays it in the same transaction. */
  private failed(ticketId: string, assignmentId: string, summary: string): void {
    this.host.store.atomic(() => {
      if (this.disposed || this.host.closing()) return
      const current = this.host.store.tickets.get(ticketId)
      const assignment = current && latestAssignment(current)
      if (!current || !liveTicket(current) || assignment?.id !== assignmentId || assignment.state === 'ended') return
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const launchIdentity = this.identity()
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      if (this.identity() !== launchIdentity) throw new Later('The preparation configuration changed during launch')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
        && latestAssignment(stored)?.state !== 'ended'
    }
    // The assignment's cancellation controller: `stop` aborts it, which reaches the prepare command's process range.
    const controller = new AbortController()
    this.launching.set(assignment.id, controller)
    try {
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // A cancelled or replaced assignment's preparation settles before this one may use the same workspace.
    const prior = this.preparing.get(ticket.id)
    if (prior) {
      await prior.catch(() => {})
      if (!current()) return
    }
    // Prepare the workspace unless it verifiably prepared under the current configuration (see `prepared`).
    if (!await this.prepared(ticket)) {
      if (!current()) return
      const stopPrepare = this.probe.timer('workspace_prepare', 'internal')
      const settle = this.prepareDirectory(ticket, controller.signal)
      this.preparing.set(ticket.id, settle)
      let outcome: 'ok' | 'failed' | 'cancelled' = 'failed'
      try { await settle; outcome = 'ok' }
      catch (error) {
        if (error instanceof PreparationCancelled) { outcome = 'cancelled'; this.probe.count('prepare_cancelled'); return }
        throw error
      } finally { stopPrepare(outcome === 'ok' ? 'ok' : 'failed'); if (this.preparing.get(ticket.id) === settle) this.preparing.delete(ticket.id) }
      if (!current()) return
    }
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    await this.policyKnown(ticket.id, controller.signal)
    if (!current()) return
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker', () => {
      controller.signal.throwIfAborted()
      if (!current()) throw new PreparationCancelled()
      this.privilegeCurrent(ticket.id)
    })
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const latest = this.host.store.tickets.get(ticket.id)
    const snapshotsEnabled = this.host.store.settings().executor.resumeSnapshotsEnabled
    const snapshot = later && latest && snapshotsEnabled ? validatedResumeSnapshot(latest) : undefined
    const hint = later && latest && snapshotsEnabled ? resumeSnapshotHint(latest) : undefined
    const resumeContext = hint ? { resume_snapshot: hint } : {}
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried, ...resumeContext })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried, ...resumeContext })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    this.historyStamp(ticket.id, assignment.id, requestId)
    const prevBound = this.boundAssignments.get(ticket.id)
    let accepted = false
    this.boundAssignments.set(ticket.id, assignment.id)
    if (hint && snapshot) this.launchedSnapshotRevision.set(assignment.id, snapshot.revision)
    try { await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { accepted = true; this.boundAssignments.set(ticket.id, assignment.id); this.host.engine.assignmentStarted(ticket.id, assignment.id) }) }
    catch (error) {
      this.historyQueued.delete(this.host.sessions.promptedId(requestId))
      if (!accepted) {
        if (prevBound === undefined) this.boundAssignments.delete(ticket.id)
        else this.boundAssignments.set(ticket.id, prevBound)
        if (hint && snapshot) this.launchedSnapshotRevision.delete(assignment.id)
      }
      throw error
    }
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
    } finally { if (this.launching.get(assignment.id) === controller) this.launching.delete(assignment.id) }
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      this.sampleSlots()
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') { this.settling.get(ticketOfSession(agent.id) ?? '')?.abort(); return }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
      else this.wakeWaitingSlots()
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      const managed = ticketId !== undefined
        || (this.host.masterId !== undefined && session.id === this.host.masterId)
        || Boolean((this.host.store as { get?: (name: unknown) => unknown }).get?.(KV.sessions.worker(session.id)))
      if (managed && this.probe.enabled) this.timeline.observe(session.id, event as never)
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      const stamp = this.historyQueued.get(message.id)
      if (stamp) {
        this.historyQueued.delete(message.id)
        const current = this.host.store.tickets.get(ticketId)
        if (stamp.ticketId === ticketId && current && liveTicket(current) && latestAssignment(current)?.id === stamp.assignmentId && latestAssignment(current)?.state !== 'ended') this.probe.observe('worker_history_receipt', 'internal', Math.max(0, (this.probe.now() ?? stamp.at) - stamp.at))
        else this.probe.count('history_timing_stale')
      }
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, assignment.id, String(error)) }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    this.disposed = true
    for (const look of this.settling.values()) look.abort()
    this.settling.clear()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear(); this.historyQueued.clear(); this.deliveryQueued.clear(); this.launchStamps.clear()
    this.boundAssignments.clear(); this.launchedSnapshotRevision.clear()
    for (const controller of this.launching.values()) controller.abort()
    this.launching.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${healthErrorDetail(error)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    // The retry's authorization: the ticket exists, is live and is still run by this Assignment. Checked when the wait
    // ends and again by the commit-time `authorize` below, since delivery waits asynchronously (Issue 6): checks made
    // only before that wait would let a stale retry reach a Session its Assignment no longer owns.
    const current = () => {
      if (this.host.closing()) return false
      const ticket = this.host.store.tickets.get(ticketId)
      return !!ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId && this.host.authorized(ticket)
    }
    const go = () => {
      if (this.host.closing()) { this.resuming.delete(assignmentId); return }
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !current()) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused, over budget, or no wake slot is free.
      if (this.host.paused() || (this.host.budgetAllowed && !this.host.budgetAllowed(ticket.id).allowed)) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      let wakeToken: symbol | undefined
      try { if (!this.running(ticket)) { wakeToken = this.slots.reserve(ticketId, 'wake'); this.sampleSlots() } } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      // The stable idempotency id keeps re-attempts of this retry to one delivered message.
      const prevBound = this.boundAssignments.get(ticketId)
      this.boundAssignments.set(ticketId, assignmentId)
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue',
        () => {
          if (!current()) throw new StaleRetry()
          if (this.host.paused()) throw new Later('Processing is paused')
        })
      void this.background(sent.then(() => { this.resuming.delete(assignmentId) }, (failure: unknown) => {
        if (this.boundAssignments.get(ticketId) === assignmentId) {
          if (prevBound === undefined) this.boundAssignments.delete(ticketId)
          else this.boundAssignments.set(ticketId, prevBound)
        }
        // A pause that engaged during delivery reschedules the retry rather than dropping it; a stale one is discarded.
        if (failure instanceof Later) { this.after(SLOT_WAIT_MS, go); return }
        this.resuming.delete(assignmentId)
        if (failure instanceof StaleRetry || !current()) return
        this.failed(ticketId, assignmentId, String(failure))
      }).finally(() => { if (wakeToken !== undefined) { this.slots.free(ticketId, wakeToken); this.sampleSlots(); this.wakeWaitingSlots() } }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.disposed || this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = (assignment as { deliveredAfterReport?: boolean } | undefined)?.deliveredAfterReport
        ?? (!!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at)
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      this.wakeWaitingSlots()
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    this.sampleSlots()
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally {
      clearTimeout(timer)
      if (this.settling.get(ticket.id) === look) { this.settling.delete(ticket.id); this.sampleSlots(); this.wakeWaitingSlots() }
    }
    const current = live()
    if (this.disposed || this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        this.track(ticket.id, killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${idle.id}:${++this.killedSeq}:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      // Preserve existing waiting and wake semantics: a missing terminal report cannot
      // be treated as ready, but relaying every quiet end would change worker-slot timing.
      const report = runningAssignment(current)?.report
      if (!report || report.state === 'progress' || report.state === 'waiting') this.probe.count('worker_report_missing')
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
  /**
   * Reclaims ended-ticket workspace directories older than `olderThanDays` strictly within `executionRoot`.
   * Skips directories owned by active/preparing/stopping/settling tickets, symlinked or out-of-root paths,
   * and dirty git worktrees unless `includeDirty: true`. Removes git worktree metadata and preparation records when `!dryRun`.
   */
  async pruneWorkspaces(options?: { olderThanDays?: number; dryRun?: boolean; includeDirty?: boolean; now?: number }): Promise<PruneWorkspacesReport> {
    const rawDays = options?.olderThanDays ?? 14
    const days = Math.floor(rawDays)
    if (!Number.isFinite(days) || days < 0 || days > 3650) throw new RangeError('olderThanDays must be an integer between 0 and 3650')
    const dryRun = options?.dryRun ?? true
    const includeDirty = !!options?.includeDirty
    const nowMs = options?.now ?? Date.now()
    const cutoffMs = nowMs - days * 86_400_000
    const cutoff = new Date(cutoffMs).toISOString()

    const removed: string[] = []
    const skippedDirty: string[] = []
    const skippedActive: string[] = []
    const skippedOutsideRoot: string[] = []
    const errors: { name: string; error: string }[] = []

    const root = executionRoot(this.host.store.settings(), this.host.machine.stateDir)
    const realRoot = await realpath(root).catch(() => null)
    if (!realRoot) {
      return { dryRun, cutoff, removed, skippedDirty, skippedActive, skippedOutsideRoot, errors }
    }

    const allTickets = this.host.store.tickets.list()
    const activeTicketIds = new Set<string>()
    const activeDirs = new Set<string>()
    const activeRealDirs = new Set<string>()
    const recentDirs = new Set<string>()
    const recentRealDirs = new Set<string>()
    for (const ticket of allTickets) {
      const isBusy = !ticket.ended
        || this.running(ticket)
        || this.preparing.has(ticket.id)
        || this.stopping.has(ticket.id)
        || this.settling.has(ticket.id)
        || this.uncertainPreparations.has(ticket.id)
      const dir = ticket.execution?.directory
      if (isBusy) {
        activeTicketIds.add(ticket.id)
        if (dir) {
          activeDirs.add(resolve(dir))
          const real = await realpath(dir).catch(() => null)
          if (real) activeRealDirs.add(real)
        }
        continue
      }
      const endedMs = Date.parse(ticket.ended!.at)
      if (!Number.isFinite(endedMs) || endedMs >= cutoffMs) {
        if (dir) {
          recentDirs.add(resolve(dir))
          const real = await realpath(dir).catch(() => null)
          if (real) recentRealDirs.add(real)
        }
      }
    }

    const seenDirs = new Set<string>()
    for (const ticket of allTickets) {
      if (!ticket.ended) continue
      const dir = ticket.execution?.directory
      const name = ticket.execution?.name
      if (!dir || !name) continue
      const resolvedDir = resolve(dir)
      if (seenDirs.has(resolvedDir)) continue
      seenDirs.add(resolvedDir)

      const endedMs = Date.parse(ticket.ended.at)
      if (!Number.isFinite(endedMs) || endedMs >= cutoffMs || recentDirs.has(resolvedDir)) continue

      if (activeTicketIds.has(ticket.id) || activeDirs.has(resolvedDir)) {
        skippedActive.push(name)
        continue
      }

      const entryStat = await lstat(dir).catch(() => null)
      if (!entryStat) continue
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        skippedOutsideRoot.push(name)
        continue
      }

      const realDir = await realpath(dir).catch(() => null)
      if (!realDir || realDir === realRoot || dirname(realDir) !== realRoot || !realDir.startsWith(realRoot + sep)) {
        skippedOutsideRoot.push(name)
        continue
      }
      if (recentRealDirs.has(realDir)) continue
      if (activeRealDirs.has(realDir)) {
        skippedActive.push(name)
        continue
      }

      let isGitRepo = false
      try {
        const { stdout } = await execFileAsync('git', ['-C', realDir, 'status', '--porcelain'], { timeout: 5_000 })
        isGitRepo = true
        if (stdout.trim().length > 0 && !includeDirty) {
          skippedDirty.push(name)
          continue
        }
      } catch (err) {
        // Non-git directories have no dirty git state; only treat git timeouts or unexpected failures as errors if clearly not "not a git repo".
        const stderr = String((err as { stderr?: unknown })?.stderr ?? '')
        if (stderr && !/not a git repository/i.test(stderr)) {
          errors.push({ name, error: stderr.trim() || String(err) })
          continue
        }
      }

      if (!dryRun) {
        try {
          if (isGitRepo) {
            const common = await execFileAsync('git', ['-C', realDir, 'rev-parse', '--git-common-dir'], { timeout: 5_000 })
              .then(r => r.stdout.trim())
              .catch(() => '')
            if (common) {
              const commonAbs = resolve(realDir, common)
              const repoRoot = dirname(commonAbs)
              if (repoRoot && repoRoot !== realDir) {
                await execFileAsync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', realDir], { timeout: 5_000 }).catch(() => {})
              }
            }
          }
          await rm(realDir, { recursive: true, force: true })
          await removePreparation(this.host.machine.stateDir, name)
        } catch (err) {
          errors.push({ name, error: err instanceof Error ? err.message : String(err) })
          continue
        }
      }
      removed.push(name)
    }

    return { dryRun, cutoff, removed, skippedDirty, skippedActive, skippedOutsideRoot, errors }
  }
}
