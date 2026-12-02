/** Regression tests for Core, Store, Effects, Outbox, Delivery, and Policy audit hardening fixes. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Engine,
  MemoryRepositories,
  key,
  waitsForPerson,
  type AssessmentOutcome,
  type Candidate,
  type Decision,
  type OutboundMessage,
  type Policy,
  type ReplyStatus,
  type Ticket,
  type Trigger,
} from '../src/core/index.ts'
import { AgentDelivery, messageId } from '../src/app/delivery.ts'
import { ATTEMPT_STARTED, ATTEMPT_UNKNOWN, Effects, Later } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import { Store } from '../src/app/store.ts'
import { Versions } from '../src/app/versions.ts'
import type { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { family, record } from '../src/kv.ts'
import { policyEffects, SettingsSchema } from '../src/policy.ts'
import { SendNotAttempted } from '../src/sources/send.ts'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'audit-core-'))
  dirs.push(dir)
  const path = join(dir, 'db.sqlite')
  const store = new Store(path, () => {})
  stores.push(store)
  return { dir, path, store }
}

function makeEngineHarness(initialClock = Date.parse('2026-12-01T12:00:00.000Z')) {
  let clock = initialClock
  const repo = new MemoryRepositories()
  const outboxMap = new Map<string, OutboundMessage>()
  const outboxStatus = new Map<string, ReplyStatus>()
  const withdrawn: string[] = []
  const started: string[] = []
  const stopped: string[] = []
  const delivered: string[] = []
  const requests: Candidate[] = []
  const policy: Policy = {
    version: 'v1',
    paused: false,
    evalTimeoutMs: 120_000,
    gate: trigger => ({
      admissible: true,
      strength: trigger.human ? 'explicit' : 'inferred',
      basis: trigger.human ? { via: 'addressed', addressed: 'mention' } : { via: 'bot', observation: { mode: 'auto' } },
    }),
    admitsInferred: () => true,
    revalidate: () => true,
  }
  const engine = new Engine({
    repo,
    now: () => new Date(clock).toISOString(),
    policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: true }) },
    assessor: {
      request: c => { requests.push(c) },
      release: () => {},
    },
    executor: {
      start: (_t, a) => { started.push(a.id) },
      deliver: (t) => { delivered.push(t.id) },
      stop: (_t, a) => { stopped.push(a.id) },
    },
    outbox: {
      send: m => { outboxMap.set(m.id, m); outboxStatus.set(m.id, 'pending') },
      status: id => outboxStatus.get(id),
      withdraw: id => { withdrawn.push(id); outboxStatus.delete(id); outboxMap.delete(id) },
    },
    emit: () => {},
  })
  const trigger = (id: string, opts: Partial<Trigger> = {}): Trigger => ({
    id,
    source: 'chat',
    threads: [{ source: 'chat', id: 'th-1' }],
    actor: { source: 'chat', id: opts.human === false ? 'ci-bot' : 'alice' },
    human: true,
    addressed: 'mention',
    at: new Date(clock).toISOString(),
    text: `msg-${id}`,
    channel: { source: 'chat', thread: 'chat:th-1', address: {} },
    meta: {},
    ...opts,
  })
  const accept = (tr: Trigger): string => {
    engine.receive(tr)
    const outcome: AssessmentOutcome = { kind: 'accept', title: 'Fix', scope: 's', reason: 'ok', rules: ['copy'] }
    const decision = engine.decide(tr.id, outcome)
    return decision.ticketId!
  }
  return {
    engine,
    repo,
    policy,
    outboxStatus,
    withdrawn,
    started,
    stopped,
    delivered,
    requests,
    trigger,
    accept,
    tick: (ms: number) => { clock += ms },
    now: () => new Date(clock).toISOString(),
  }
}

describe('audit core & storage fixes', () => {
  it('1. Outbox.behind ignores permanently blocked earlier replies at attempts < 3 so later replies are not starved', async () => {
    const { store } = tempStore()
    const effects = new Effects(store, new HealthBoard())
    const sent: string[] = []
    const sources = {
      instance: () => ({ enabled: true }),
      channelAllowed: () => true,
      channelIdempotency: () => 'provider' as const,
      channelIdempotencyWindow: () => undefined,
      send: async (msg: OutboundMessage) => {
        if (msg.id === 'm1') throw Object.assign(new Error('bad request'), { status: 400 })
        sent.push(msg.id)
        return 'sent' as const
      },
    }
    const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands, paused: () => false })
    effects.start()
    const channel = { source: 'feishu', thread: 'c:1', address: {} }
    outbox.send({ id: 'm1', channel, text: 'first', kind: 'reply', ticketId: 't1' })
    outbox.send({ id: 'm2', channel, text: 'second', kind: 'reply', ticketId: 't1' })
    await effects.idle()

    expect(outbox.status('m1')).toBe('pending')
    expect(effects.blocked('reply').map(row => row.key)).toEqual(['m1'])
    expect(store.receipts.behind('m2', 3)).toBe(false)
    expect(outbox.status('m2')).toBe('sent')
    expect(sent).toEqual(['m2'])
  })

  it('2. Outbox expired idempotencyWindowMs requires explicit acknowledgeExpiredWindow to retry once, and clears unknownAcknowledged on fresh failure', async () => {
    const { store } = tempStore()
    let invocations = 0
    let failNext = true
    const sources = {
      instance: () => ({ enabled: true }),
      channelAllowed: () => true,
      channelIdempotency: () => 'provider' as const,
      channelIdempotencyWindow: () => 3_600_000,
      send: async () => {
        invocations++
        if (failNext) throw new Error('dropped after send')
        return 'sent' as const
      },
    }
    let clock = Date.parse('2026-12-01T10:00:00.000Z')
    const effects = new Effects(store, new HealthBoard(), () => clock)
    const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands, paused: () => false })
    effects.start()
    outbox.send({ id: 'r-exp', channel: { source: 'feishu', thread: 'c:1', address: {} }, text: 'hi', kind: 'reply' })
    // Move queuedAt back 2 hours so idempotency window is expired after first ambiguous failure.
    store.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = 'r-exp'")
      .run(JSON.stringify({ queuedAt: new Date(clock - 2 * 3_600_000).toISOString() }))
    await effects.idle()
    expect(invocations).toBe(1)

    // Automatic retry refuses pre-dispatch and parks as unknown_outcome.
    clock += 10_000; effects.kick(); await effects.idle()
    expect(invocations).toBe(1)
    expect(effects.blocked('reply').map(r => r.key)).toEqual(['r-exp'])

    // Default rearm (without acknowledgeExpiredWindow) refuses expired window pre-dispatch (preserves safety).
    expect(effects.rearm('reply', 'r-exp', { acknowledgeUnknownOutcome: true })).toEqual({ rearmed: true })
    await effects.idle()
    expect(invocations).toBe(1)
    expect(effects.blocked('reply').map(r => r.key)).toEqual(['r-exp'])

    // Explicit opt-in acknowledgeExpiredWindow permits ONE dispatch; if it fails ambiguously, unknownAcknowledged is cleared!
    expect(effects.rearm('reply', 'r-exp', { acknowledgeUnknownOutcome: true, acknowledgeExpiredWindow: true })).toEqual({ rearmed: true })
    expect(store.receipts.get('r-exp')?.unknownAcknowledged).toBe(true)
    await effects.idle()
    expect(invocations).toBe(2)
    expect(store.receipts.get('r-exp')?.unknownAcknowledged).toBeUndefined()

    // Automatic retry after that fresh failure is again refused pre-dispatch.
    clock += 10_000; effects.kick(); await effects.idle()
    expect(invocations).toBe(2)
    expect(effects.blocked('reply').map(r => r.key)).toEqual(['r-exp'])

    // A second explicit acknowledgeExpiredWindow allows retry and settles once provider succeeds.
    failNext = false
    expect(effects.rearm('reply', 'r-exp', { acknowledgeUnknownOutcome: true, acknowledgeExpiredWindow: true })).toEqual({ rearmed: true })
    await effects.idle()
    expect(invocations).toBe(3)
    expect(outbox.status('r-exp')).toBe('sent')
  })

  it('3a. Store.delivered + AgentDelivery records consumed/injected messages after their persistence barrier and clears on session recreation', async () => {
    const { store } = tempStore()
    const ctx = new Context()
    const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[], remove: () => true }
    const steer = vi.fn((m: unknown) => { inbox.nextStep.push(m) })
    const followup = vi.fn((m: unknown) => { inbox.nextTurn.push(m) })
    const injected = vi.fn(() => {})
    const sessionId = SessionId('worker-t1')
    const agent = { id: sessionId, status: 'running', session: {}, inbox, steer, followup, inject: injected } as unknown as Agent
    ctx.reflect.provide('agents', new Map([[sessionId, agent]]))
    ctx.reflect.provide('sessionPersistence', {
      flush: async () => {},
      open: async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }),
    })

    const delivery = new AgentDelivery(ctx as never, store.delivered)
    const signal = new AbortController().signal

    // Sending puts message in volatile inbox only: ledger does NOT mark it delivered yet!
    await delivery.send(agent, 'req-1', 'hello', 'steer', signal)
    expect(store.delivered.has(sessionId, messageId('req-1'))).toBe(false)

    // Simulating a step cut off before user/message: clearing inbox means holds() is false and retry redelivers.
    inbox.nextStep.length = 0
    expect(await delivery.holds(agent, 'req-1')).toBe(false)
    await delivery.send(agent, 'req-1', 'hello', 'steer', signal)
    expect(steer).toHaveBeenCalledTimes(2)

    // Publishing user/message queues a JSONL write; its durability barrier must finish before the ledger records it.
    const committed = inbox.nextStep[0]!
    inbox.nextStep.length = 0
    ctx.emit('session/event', agent.session, { type: 'user/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append', data: committed } as SessionEvent)
    await vi.waitFor(() => expect(store.delivered.has(sessionId, messageId('req-1'))).toBe(true))

    const delivery2 = new AgentDelivery(ctx as never, store.delivered)
    const agent2 = { ...agent, session: {} } as unknown as Agent
    (ctx as unknown as { agents: Map<string, Agent> }).agents.set(sessionId, agent2)
    expect(await delivery2.holds(agent2, 'req-1')).toBe(true)
    await delivery2.send(agent2, 'req-1', 'hello', 'steer', signal)
    expect(steer).toHaveBeenCalledTimes(2)

    // Awaited inject delivery has crossed its persistence barrier; clear() resets ledger for recreated sessions.
    await delivery2.send(agent2, 'notice-1', '{}', { inject: 'note' }, signal)
    expect(store.delivered.has(sessionId, messageId('notice-1'))).toBe(true)
    store.delivered.clear(sessionId)
    expect(store.delivered.has(sessionId, messageId('req-1'))).toBe(false)
    expect(store.delivered.has(sessionId, messageId('notice-1'))).toBe(false)
  })

  it('3b. Outbox settles receipt and deletes reply effect row atomically, and Effects.start cleans stale settled reply rows', async () => {
    const { store } = tempStore()
    const effects = new Effects(store, new HealthBoard())
    let pendingInsideSend: boolean | undefined
    const sources = {
      instance: () => ({ enabled: true }),
      channelAllowed: () => true,
      channelIdempotency: () => 'provider' as const,
      channelIdempotencyWindow: () => undefined,
      send: async () => {
        pendingInsideSend = effects.pending('reply', 'atomic-1')
        return 'sent' as const
      },
    }
    const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands, paused: () => false })
    effects.start()
    outbox.send({ id: 'atomic-1', channel: { source: 'feishu', thread: 'c:1', address: {} }, text: 'hi', kind: 'reply' })
    await effects.idle()
    expect(pendingInsideSend).toBe(true)
    expect(outbox.status('atomic-1')).toBe('sent')
    expect(effects.pending('reply', 'atomic-1')).toBe(false)

    // Simulate legacy crash between settle('sent') and DELETE FROM effect: Effects.start deletes stale effect row.
    outbox.send({ id: 'stale-1', channel: { source: 'feishu', thread: 'c:1', address: {} }, text: 'hi', kind: 'reply' })
    store.receipts.settle({ id: 'stale-1', channel: { source: 'feishu', thread: 'c:1', address: {} }, text: 'hi', kind: 'reply' }, 'sent')
    store.db.prepare("UPDATE effect SET error = ? WHERE kind = 'reply' AND key = 'stale-1'").run(ATTEMPT_STARTED)
    const restarted = new Effects(store, new HealthBoard())
    restarted.start()
    expect(restarted.pending('reply', 'stale-1')).toBe(false)
    expect(restarted.blocked('reply')).toEqual([])
  })

  it('4. Attaching a non-human trigger to an ended ticket does not set wakePending or spin evaluateDue, while a paused human wake does', () => {
    const { store } = tempStore()
    let clock = Date.parse('2026-12-01T12:00:00.000Z')
    let wakeCalls = 0
    const policy: Policy = {
      version: 'v1', paused: false, evalTimeoutMs: 120_000,
      gate: trigger => ({ admissible: true, strength: trigger.human ? 'explicit' : 'inferred', basis: { via: 'addressed', addressed: 'mention' } }),
      admitsInferred: () => true, revalidate: () => true,
    }
    const engine = new Engine({
      repo: store, now: () => new Date(clock).toISOString(), policy: () => policy,
      scope: { scope: () => ({ listened: true, observed: true }) },
      assessor: { request: () => {}, release: () => {} },
      executor: { start: () => { wakeCalls++ }, deliver: () => {}, stop: () => {} },
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
      emit: () => {},
    })
    const t1: Trigger = { id: 't1', source: 'chat', threads: [{ source: 'chat', id: 'th' }], actor: { source: 'chat', id: 'alice' },
      human: true, addressed: 'mention', at: new Date(clock).toISOString(), text: 'fix', meta: {} }
    engine.receive(t1)
    const ticketId = engine.decide('t1', { kind: 'accept', title: 'Fix', scope: 's', reason: 'ok', rules: ['copy'] }).ticketId!
    engine.report(ticketId, { state: 'ready', summary: 'Done' })
    expect(store.tickets.active()).toEqual([])

    // Attach a bot trigger: stays ended, NOT in store.tickets.active(), and evaluateDue() does not spin.
    clock += 1000
    engine.receive({ id: 'bot-1', source: 'chat', threads: [{ source: 'chat', id: 'ci' }], actor: { source: 'chat', id: 'ci' },
      human: false, at: new Date(clock).toISOString(), text: 'ci failed', meta: {} })
    engine.attach(ticketId, 'bot-1')
    expect(store.tickets.get(ticketId)?.ended).toBeDefined()
    expect(store.tickets.get(ticketId)?.wakePending).toBe(false)
    expect(store.tickets.active()).toEqual([])
    const startsBefore = wakeCalls
    engine.evaluateDue()
    expect(wakeCalls).toBe(startsBefore)

    // A human trigger arriving while paused sets wakePending and stays in store.tickets.active() until unpaused.
    policy.paused = true
    clock += 1000
    engine.receive({ id: 'h-2', source: 'chat', threads: [{ source: 'chat', id: 'th' }], actor: { source: 'chat', id: 'alice' },
      human: true, at: new Date(clock).toISOString(), text: 'please also check', meta: {} })
    expect(store.tickets.get(ticketId)?.wakePending).toBe(true)
    expect(store.tickets.active().map(t => t.id)).toEqual([ticketId])
    policy.paused = false
    engine.evaluateDue()
    expect(store.tickets.get(ticketId)?.ended).toBeUndefined()
    expect(store.tickets.get(ticketId)?.wakePending).toBeUndefined()
    expect(wakeCalls).toBe(startsBefore + 1)
  })

  it('5. Tickets.end withdraws any pending attention reply from the outbox', () => {
    const h = makeEngineHarness()
    const ticketId = h.accept(h.trigger('t1'))
    h.tick(1000)
    h.engine.report(ticketId, { state: 'waiting', summary: 'need answer', question: 'Which button?', askedBy: 't1' })
    const attentionId = h.repo.tickets.get(ticketId)!.attention!.id
    const reply = h.engine.reply({ purpose: 'attention', ticketId, question: 'Which button?', text: 'Which button?' })
    expect(reply.id).toBe(key('attention-reply', attentionId))
    expect(h.outboxStatus.get(reply.id)).toBe('pending')

    h.tick(1000)
    h.engine.stopTicket(ticketId, 'cancelled')
    expect(h.withdrawn).toContain(reply.id)
    expect(h.outboxStatus.get(reply.id)).toBeUndefined()
    expect(h.repo.tickets.get(ticketId)!.attention).toBeUndefined()
  })

  it('6. policyEffects detects proactive revocation and requester removal cleanly', () => {
    const old = SettingsSchema.parse({
      eval: { mode: 'auto' },
      sources: { feishu: { enabled: true, config: { chats: [{ chatId: 'oc_1', listen: 'all' }] } } },
      policy: { sources: { feishu: { allowed: [{ id: 'ou_alice' }] } } },
    })
    const removedSender = SettingsSchema.parse({
      ...old,
      policy: { sources: { feishu: { allowed: [] } } },
    })
    const observeMode = SettingsSchema.parse({
      ...old,
      eval: { mode: 'observe' },
    })
    const scope = () => ({ scope: () => ({ listened: true as const, observed: true }) })
    const addressedTicket: Ticket = {
      id: 't-addr', title: 'T', decisionId: 'd1',
      mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'feishu', id: 'ou_alice' }, scope: '',
        basis: { via: 'addressed', addressed: 'mention', source: 'feishu', scope: { chatId: 'oc_1' } } },
      channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: ['x'] },
    }
    const inferredTicket: Ticket = {
      ...addressedTicket, id: 't-inf',
      mandate: { strength: 'inferred', policyVersion: 'v', actor: { source: 'feishu', id: 'ou_guest' }, scope: '',
        basis: { via: 'followup', rules: ['copy'] } },
    }
    expect(policyEffects([addressedTicket], old, removedSender, scope).get('t-addr'))
      .toEqual({ requesterAllowed: false, requester: { source: 'feishu', id: 'ou_alice' } })
    expect(policyEffects([inferredTicket], old, observeMode, scope).get('t-inf'))
      .toEqual({ proactive: false })
  })

  it('7a. latestUnavailableDecisions returns >200 undismissed latest-per-thread decisions newest first using indexes', () => {
    const { store } = tempStore()
    const saveDec = (d: Decision) => store.decisions.save(d)
    // Seed 210 threads with undismissed unavailable decisions, then 220 newer dismissed unavailable decisions, plus 1 resolved by accept.
    for (let i = 0; i < 210; i++) {
      saveDec({ id: `u-${i}`, evalId: `e-${i}`, threadKey: `th:${i}`, triggerIds: [], policyVersion: 'v',
        at: `2026-12-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`, kind: 'unavailable', reason: [{ code: 'timeout' }], strength: 'explicit' })
    }
    saveDec({ id: 'resolved-later', evalId: 'e-res', threadKey: 'th:0', triggerIds: [], policyVersion: 'v',
      at: '2026-12-01T11:00:00.000Z', kind: 'accept', reason: [], strength: 'explicit' })
    for (let i = 0; i < 220; i++) {
      saveDec({ id: `dis-${i}`, evalId: `ed-${i}`, threadKey: `th-dis:${i}`, triggerIds: [], policyVersion: 'v',
        at: '2026-12-01T12:00:00.000Z', kind: 'unavailable', reason: [{ code: 'timeout' }], strength: 'explicit', dismissed: true })
    }

    const latest = store.read.latestUnavailableDecisions('2026-12-01T09:00:00.000Z')
    expect(latest).toHaveLength(209)
    expect(latest[0]!.id).toBe('u-209')
    expect(latest.at(-1)!.id).toBe('u-1')
    expect(latest.some(d => d.threadKey === 'th:0')).toBe(false)

    // Verify SQLite query plans use the new indexes.
    const planUnavail = store.db.prepare(`EXPLAIN QUERY PLAN SELECT d.value FROM decision d
      WHERE d.kind = 'unavailable' AND d.dismissed IS NULL AND d.at >= ?
        AND NOT EXISTS (SELECT 1 FROM decision d2 WHERE d2.thread = d.thread AND d2.rowid > d.rowid)
      ORDER BY d.rowid DESC`).all('2026-12-01T00:00:00.000Z')
    expect(JSON.stringify(planUnavail)).toContain('decision_kind_at')
    expect(JSON.stringify(planUnavail)).toContain('decision_thread')

    const planTriggers = store.db.prepare('EXPLAIN QUERY PLAN SELECT t.value FROM trigger t LEFT JOIN disposition d ON d.id = t.id WHERE t.source = ? ORDER BY t.at DESC LIMIT ? OFFSET ?').all('feishu', 51, 0)
    expect(JSON.stringify(planTriggers)).toContain('trigger_source_at')

    const planDecisions = store.db.prepare("EXPLAIN QUERY PLAN SELECT d.value FROM decision d WHERE json_extract(d.value, '$.kind') IN (?) AND EXISTS (SELECT 1 FROM decision_trigger l JOIN trigger t ON t.id = l.trigger WHERE l.decision = d.id AND t.at >= ?) ORDER BY d.rowid DESC LIMIT ? OFFSET ?").all('accept', '2026-12-01', 51, 0)
    expect(JSON.stringify(planDecisions)).toContain('decision_trigger_decision')
  })

  it('7b. Versions.list(limit) avoids full KV key scan when contiguous revisions exist and handles baseline revision 0', () => {
    const { store } = tempStore()
    const ptr = record<number>('test-ver-ptr')
    const fam = family<{ revision: number; val: string }, [number]>('test-ver:')
    const spyKeys = vi.spyOn(store, 'keys')
    const versions = new Versions(store, ptr, fam)
    versions.keep({ revision: 0, val: 'base' })
    for (let i = 1; i <= 10; i++) versions.save(rev => ({ revision: rev, val: `v${i}` }))
    spyKeys.mockClear()

    expect(versions.list(3).map(v => v.revision)).toEqual([10, 9, 8])
    expect(spyKeys).not.toHaveBeenCalled()

    expect(versions.list(20).map(v => v.revision)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0])
    expect(spyKeys).not.toHaveBeenCalled()

    expect(versions.list().map(v => v.revision)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0])
    expect(spyKeys).toHaveBeenCalledOnce()
  })

  it('8. Same-millisecond inequalities: readBefore, waitsForPerson, and deliveredAfterReport handle equal timestamps accurately', () => {
    // 8a & 8b: read before report in same ms vs read after report in same ms
    const h = makeEngineHarness()
    const tId = h.accept(h.trigger('t1'))
    const a0 = h.repo.tickets.get(tId)!.assignments[0]!
    h.engine.assignmentStarted(tId, a0.id)
    h.engine.bindThread(tId, { source: 'gh', id: 'pr-1' }, true)

    h.tick(1000)
    const trSame = h.trigger('tr-same')
    h.engine.receive(trSame)
    const deliveredInput = h.repo.tickets.get(tId)!.inputs.find(i => i.kind === 'trigger' && i.triggerId === 'tr-same')!
    h.engine.inputsDelivered(tId, a0.id, [deliveredInput.id])
    // Read BEFORE report in the exact same ms:
    h.engine.inputsRead(tId, [deliveredInput.id])
    h.engine.report(tId, { state: 'ready', summary: 'done' })
    h.engine.threadClosed({ source: 'gh', id: 'pr-1' }, 'merged', h.now())
    expect(h.repo.threads.get('chat:th-1')!.pending).toEqual([])
    expect(h.repo.triggers.disposition('tr-same')!.fanout).toContain(tId)

    // Now test read AFTER report in the exact same ms:
    const h2 = makeEngineHarness()
    const tId2 = h2.accept(h2.trigger('t2'))
    const a2 = h2.repo.tickets.get(tId2)!.assignments[0]!
    h2.engine.assignmentStarted(tId2, a2.id)
    h2.engine.bindThread(tId2, { source: 'gh', id: 'pr-2' }, true)
    h2.tick(1000)
    h2.engine.receive(h2.trigger('tr-after'))
    const inAfter = h2.repo.tickets.get(tId2)!.inputs.find(i => i.kind === 'trigger' && i.triggerId === 'tr-after')!
    h2.engine.inputsDelivered(tId2, a2.id, [inAfter.id])
    h2.engine.report(tId2, { state: 'ready', summary: 'done' })
    h2.engine.inputsRead(tId2, [inAfter.id])
    const updatedInAfter = h2.repo.tickets.get(tId2)!.inputs.find(i => i.id === inAfter.id) as Extract<typeof inAfter, { kind: 'trigger' }>
    expect(updatedInAfter.readAfterUntil).toBe(h2.now())
    h2.engine.threadClosed({ source: 'gh', id: 'pr-2' }, 'merged', h2.now())
    expect(h2.repo.threads.get('chat:th-1')!.pending).toEqual(['tr-after'])

    // 8c: waitsForPerson in same ms as blocked report
    const h3 = makeEngineHarness()
    const tId3 = h3.accept(h3.trigger('t3'))
    const a3 = h3.repo.tickets.get(tId3)!.assignments[0]!
    h3.engine.assignmentStarted(tId3, a3.id)
    h3.tick(1000)
    h3.engine.report(tId3, { state: 'blocked', summary: 'blocked' })
    expect(waitsForPerson(h3.repo.tickets.get(tId3)!)).toBe(true)
    // Human trigger arrives at the exact same ms AFTER blocked report:
    h3.engine.receive(h3.trigger('tr-lift'))
    expect(waitsForPerson(h3.repo.tickets.get(tId3)!)).toBe(false)

    // 8d: delivered + report('waiting') in same ms -> interrupted() keeps session (not restarted)
    const h4 = makeEngineHarness()
    const tId4 = h4.accept(h4.trigger('t4'))
    const a4 = h4.repo.tickets.get(tId4)!.assignments[0]!
    h4.engine.assignmentStarted(tId4, a4.id)
    h4.tick(1000)
    h4.engine.receive(h4.trigger('tr-4'))
    const in4 = h4.repo.tickets.get(tId4)!.inputs.find(i => i.kind === 'trigger' && i.triggerId === 'tr-4')!
    h4.engine.inputsDelivered(tId4, a4.id, [in4.id])
    h4.engine.report(tId4, { state: 'waiting', summary: 'waiting' })
    expect(h4.repo.tickets.get(tId4)!.assignments[0]!.deliveredAfterReport).toBe(false)
    const startsBeforeInterrupt = h4.started.length
    h4.engine.assignmentInterrupted(tId4, a4.id)
    expect(h4.started.length).toBe(startsBeforeInterrupt)
    expect(h4.repo.tickets.get(tId4)!.assignments).toHaveLength(1)
  })

  it('9. Store sets PRAGMA busy_timeout=5000 and Store.atomic does not leak depth when SAVEPOINT throws', () => {
    const { store } = tempStore()
    expect(store.db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })

    const origExec = store.db.exec.bind(store.db)
    let failSavepoint = true
    vi.spyOn(store.db, 'exec').mockImplementation((sql: string) => {
      if (failSavepoint && sql.startsWith('SAVEPOINT ')) throw new Error('SQLITE_BUSY')
      return origExec(sql)
    })

    expect(() => store.atomic(() => {})).toThrow('SQLITE_BUSY')
    failSavepoint = false

    let ran = false
    store.atomic(() => {
      store.afterCommit(() => { ran = true })
    })
    expect(ran).toBe(true)
  })

  it('10. Effects.attempt clears ATTEMPT_STARTED on Later and local SendNotAttempted even during drain()', async () => {
    const { store } = tempStore()
    const effects = new Effects(store, new HealthBoard())
    let releaseLater!: () => void
    const laterEntered = new Promise<void>(resolve => {
      effects.handle('reply', async () => {
        resolve()
        await new Promise<void>(r => { releaseLater = r })
        throw new Later('paused')
      }, { markAttempt: true })
    })
    effects.enqueue('reply', 'r-later', {})
    effects.start()
    await laterEntered
    const draining = effects.drain()
    releaseLater()
    await draining

    const row = store.db.prepare("SELECT error FROM effect WHERE kind = 'reply' AND key = 'r-later'").get() as { error: string }
    expect(row.error).toBe('')

    // Same for local SendNotAttempted(!permanent, cause === undefined)
    const effects2 = new Effects(store, new HealthBoard())
    let releaseLocal!: () => void
    const localEntered = new Promise<void>(resolve => {
      effects2.handle('reply', async () => {
        resolve()
        await new Promise<void>(r => { releaseLocal = r })
        throw new SendNotAttempted('invalid local state')
      }, { markAttempt: true })
    })
    effects2.enqueue('reply', 'r-local', {})
    effects2.start()
    await localEntered
    const draining2 = effects2.drain()
    releaseLocal()
    await draining2

    const row2 = store.db.prepare("SELECT error FROM effect WHERE kind = 'reply' AND key = 'r-local'").get() as { error: string }
    expect(row2.error).toBe('')
    expect(store.db.prepare("SELECT error FROM effect WHERE key = 'r-later'").get()).toEqual({ error: '' })
    // Restarting must NOT park either row as blocked:unknown_outcome.
    const effects3 = new Effects(store, new HealthBoard())
    effects3.start()
    expect(effects3.blocked('reply')).toEqual([])
    expect(effects3.attemptUnknown('reply', 'r-later')).toBe(false)
    expect(effects3.attemptUnknown('reply', 'r-local')).toBe(false)
    expect(ATTEMPT_UNKNOWN).toBe('[attempt-unknown]')
  })

  it('11. Evals.delivered updates pausedAt when already paused so resume does not inflate evalTimeoutMs, and due clamps negative clock skew', () => {
    const h = makeEngineHarness(Date.parse('2026-12-01T12:00:00.000Z'))
    h.engine.receive(h.trigger('t1'))
    h.engine.evaluateDue()
    const evalId = h.repo.threads.get('chat:th-1')!.evaluating!.id

    // Pause at +10s
    h.tick(10_000)
    h.policy.paused = true
    h.engine.evaluateDue()
    expect(h.repo.threads.get('chat:th-1')!.evaluating!.pausedAt).toBe(h.now())

    // Candidate delivered while paused at +610s (10 min later)
    h.tick(600_000)
    h.engine.candidateDelivered(evalId)
    expect(h.repo.threads.get('chat:th-1')!.evaluating!.pausedAt).toBe(h.now())

    // Unpause at +640s (30s after delivery): remaining deadline should be evalTimeoutMs (120s), NOT 120s + 600s!
    h.tick(30_000)
    h.policy.paused = false
    h.engine.evaluateDue()
    const resumed = h.repo.threads.get('chat:th-1')!.evaluating!
    expect(resumed.pausedAt).toBeUndefined()
    expect(Date.parse(resumed.deadline) - Date.parse(h.now())).toBe(h.policy.evalTimeoutMs)

    // Clock skew backwards while paused clamps pause delta to 0 (never shrinks deadline).
    const deadlineBeforeSkew = resumed.deadline
    h.policy.paused = true
    h.engine.evaluateDue()
    h.tick(-5000)
    h.policy.paused = false
    h.engine.evaluateDue()
    expect(h.repo.threads.get('chat:th-1')!.evaluating!.deadline).toBe(deadlineBeforeSkew)
  })

  it('12. Tickets.dropSubscriptions removes unsubscribed tickets from thread.context and deletes it when empty', () => {
    const h = makeEngineHarness()
    const t1 = h.accept(h.trigger('t1'))
    const t2 = h.accept(h.trigger('t2', { threads: [{ source: 'chat', id: 'th-2' }] }))
    const ctxRef = { source: 'chat', id: 'ctx-thread' }
    h.engine.followForContext(t1, ctxRef)
    h.engine.followForContext(t2, ctxRef)
    expect(h.repo.threads.get('chat:ctx-thread')!.context).toEqual([t1, t2])

    h.engine.markUnrelated(t1, 'chat:ctx-thread', 'not related')
    expect(h.repo.threads.get('chat:ctx-thread')!.context).toEqual([t2])

    h.engine.unsubscribe('chat:ctx-thread')
    expect(h.repo.threads.get('chat:ctx-thread')!.subscriptions).toEqual([])
    expect(h.repo.threads.get('chat:ctx-thread')!.context).toBeUndefined()
  })
})
