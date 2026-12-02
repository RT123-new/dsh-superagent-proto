/** Idempotent message delivery to DSH agents across Session restarts. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-superagent': { kind: 'dsh-superagent' } & ContextFormed
  }
}

type Seen = { ids: Set<string>; loaded?: Promise<void> }
type LedgerBatch = Array<{ session: Session; sessionId: string; ids: string[] }>
/** The id of the message delivered under `requestId`, the same on every retry. */
export const messageId = (requestId: string) => MessageId(`dsh-superagent:${requestId}`)
/** Extracts the idempotency key from current or legacy plugin message sources. */
function deliveryId(message: UserMessage): string | undefined {
  // Persisted sources may predate the current producer-specific source map.
  const source: { kind: string; plugin?: unknown; rpcId?: unknown } = message.source
  if (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return message.id
  // Requests admitted by the former user RPC retain their original attribution.
  if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') return messageId(source.rpcId)
}

/**
 * Delivers messages to DSH agents at most once per request ID across active and restored Sessions.
 * Tracks delivered message IDs from live Session events, persisted history, and pending inboxes so retries from `Sessions` do not duplicate messages,
 * and marks delivered messages with `dsh-superagent`'s own source (`dsh-superagent`) rather than user RPCs so they are never mistaken for messages written by a person.
 */
export class AgentDelivery {
  private readonly seen = new WeakMap<Session, Seen>()
  private readonly sessionIds = new WeakMap<Session, string>()
  private readonly pendingLedger = new Map<Session, { sessionId: string; ids: Set<string> }>()
  private ledgerFlush?: Promise<void>
  constructor(
    private readonly ctx: Context,
    private readonly ledger?: { has(session: string, id: string): boolean; record(session: string, id: string): void; clear?(session: string): void },
  ) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const id = deliveryId(event.data)
      if (!id) return
      this.seen.get(session)?.ids.add(id)
      const sessionId = (session as { id?: string; header?: { id?: string } }).id
        ?? (session as { header?: { id?: string } }).header?.id
        ?? this.sessionIds.get(session)
      if (sessionId) this.queueLedger(session, sessionId, id)
    })
    ctx.on('session/disposed', session => { this.pendingLedger.delete(session) })
  }
  private ledgerBatch(): LedgerBatch {
    return [...this.pendingLedger].map(([session, pending]) => ({ session, sessionId: pending.sessionId, ids: [...pending.ids] }))
  }
  private commitLedger(batch: LedgerBatch): void {
    for (const { session, sessionId, ids } of batch) {
      // A disposed/recreated session can reuse its ID. Never repopulate its cleared ledger from an old flush.
      if (this.ctx.agents.get(sessionId as Agent['id'])?.session !== session) { this.pendingLedger.delete(session); continue }
      const pending = this.pendingLedger.get(session)
      if (!pending) continue
      for (const id of ids) { this.ledger?.record(sessionId, id); pending.ids.delete(id) }
      if (!pending.ids.size) this.pendingLedger.delete(session)
    }
  }
  private async flush(): Promise<void> {
    // Capture before the barrier: events published while a flush is in flight may belong to its next batch.
    const batch = this.ledgerBatch()
    await this.ctx.sessionPersistence.flush()
    this.commitLedger(batch)
  }
  private queueLedger(session: Session, sessionId: string, id: string): void {
    if (!this.ledger) return
    let pending = this.pendingLedger.get(session)
    if (!pending) { pending = { sessionId, ids: new Set() }; this.pendingLedger.set(session, pending) }
    pending.ids.add(id)
    this.scheduleLedgerFlush()
  }
  private scheduleLedgerFlush(): void {
    if (this.ledgerFlush || !this.pendingLedger.size) return
    // session/event only queues the JSONL writer. Coalesce synchronous events and wait for its real durability
    // barrier before writing an authoritative dedupe claim into a different database.
    this.ledgerFlush = Promise.resolve().then(() => this.flush()).then(() => {
      this.ledgerFlush = undefined
      this.scheduleLedgerFlush()
    }, () => {
      // Keep the pending IDs for the next event/send. The persistence backend reports its write failure;
      // recording an undurable ID here would permanently suppress recovery after a crash.
      this.ledgerFlush = undefined
    })
  }
  private async history(agent: Agent): Promise<Seen> {
    this.sessionIds.set(agent.session, agent.id)
    let seen = this.seen.get(agent.session)
    if (!seen) { seen = { ids: new Set() }; this.seen.set(agent.session, seen) }
    const state = seen
    state.loaded ??= (async () => {
      await this.flush()
      await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
      for (let offset = 0; ; ) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        for (const event of events) {
          if (event.type !== 'user/message') continue
          const id = deliveryId(event.data)
          if (id) state.ids.add(id)
        }
        offset += events.length
      }
    })().catch(error => { state.loaded = undefined; throw error })
    await state.loaded
    return state
  }
  async holds(agent: Agent, requestId: string): Promise<boolean> {
    const id = messageId(requestId)
    if (this.ledger?.has(agent.id, id)) return true
    return (await this.history(agent)).ids.has(id) || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
  }
  /** Delivers once to the selected inbox, or injects into history without waking the agent, and flushes Session persistence before acknowledging the producer. */
  async send(agent: Agent, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, signal: AbortSignal, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    signal.throwIfAborted()
    const seen = await this.history(agent)
    signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error('Delivery target was disposed')
    authorize?.()
    const id = messageId(requestId)
    const held = seen.ids.has(id) || (this.ledger?.has(agent.id, id) ?? false)
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
    if (!held && !pending) {
      const source = typeof mode === 'object' ? { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: mode.inject }
        : { kind: 'dsh-superagent' as const, form: 'relay' as const }
      const message = freezeMessage({ id, role: 'user' as const, content: [{ type: 'text' as const, text }], source })
      if (typeof mode === 'object') { agent.inject(message); seen.ids.add(id); this.queueLedger(agent.session, agent.id, id) }
      else if (mode === 'steer') agent.steer(message)
      else agent.followup(message)
    }
    // A message already pending in an idle agent's inbox (restored from the log after a restart) would otherwise never wake it: the claim above is skipped,
    // and the agent stays parked until some other message arrives. Re-queue it through the waking path (final review, phase 2.2).
    else if (pending && !held && typeof mode !== 'object' && agent.status === 'idle') {
      const queued = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].find(message => deliveryId(message) === id)
      if (queued && agent.inbox.remove(id)) { if (mode === 'steer') agent.steer(queued); else agent.followup(queued) }
    }
    accepted?.()
    await this.flush()
  }
}
