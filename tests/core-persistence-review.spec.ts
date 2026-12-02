/** Failure-first checks for the 2 December review: durable outcomes and truthful budget accounting. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { BudgetGuard } from '../src/app/budget.ts'
import { AgentDelivery, messageId } from '../src/app/delivery.ts'
import { Effects } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import { Store } from '../src/app/store.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'

const opened: Array<{ store: Store; dir: string }> = []
afterEach(() => {
  for (const { store, dir } of opened.splice(0)) {
    store.close(); rmSync(dir, { recursive: true, force: true })
  }
})
function temporaryStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'core-persistence-review-'))
  const store = new Store(join(dir, 'state.sqlite'))
  opened.push({ store, dir })
  return store
}
const message: OutboundMessage = {
  id: 'accepted-before-local-failure', kind: 'reply', text: 'One answer',
  channel: { source: 'probe', thread: 'probe:1', address: {} },
}
function outboxHarness(send: () => Promise<'sent' | 'waiting'>) {
  const store = temporaryStore()
  let now = Date.now()
  const effects = new Effects(store, new HealthBoard(), () => now)
  const sources = {
    instance: () => ({ enabled: true }), channelAllowed: () => true,
    channelIdempotency: () => undefined, channelIdempotencyWindow: () => undefined, send,
  }
  const outbox = new Outbox({ store, effects, sources: sources as never, commands: {} as Commands, paused: () => false })
  return { store, effects, outbox, advance: () => { now += 3_600_000 } }
}

describe('post-send persistence failures', () => {
  it('parks an accepted message when receipt settlement rolls back and requires acknowledged recovery', async () => {
    let calls = 0
    const { store, effects, outbox, advance } = outboxHarness(async () => { calls++; return 'sent' })
    store.db.exec(`CREATE TRIGGER reject_sent_receipt BEFORE UPDATE ON outbox
      WHEN json_extract(new.value, '$.status') = 'sent'
      BEGIN SELECT RAISE(FAIL, 'injected receipt persistence failure'); END`)
    outbox.send(message); effects.start(); await effects.idle()
    expect(calls).toBe(1)
    expect(outbox.status(message.id)).toBe('pending')
    expect(outbox.outcome(message.id)).toBe('attempted-unknown')
    expect(effects.blocked('reply')).toHaveLength(1)
    store.db.exec('DROP TRIGGER reject_sent_receipt')
    advance(); await effects.idle()
    expect(calls).toBe(1)
    expect(effects.rearm('reply', message.id)).toEqual({ rearmed: false, requiresAcknowledgement: true })
    expect(effects.rearm('reply', message.id, { acknowledgeUnknownOutcome: true })).toEqual({ rearmed: true })
    await effects.idle()
    expect(calls).toBe(2)
    expect(outbox.status(message.id)).toBe('sent')
    expect(effects.pending('reply', message.id)).toBe(false)
  })

  it('does not resend when recording both the receipt and its failure outcome fail in the same attempt', async () => {
    let calls = 0
    const { store, effects, outbox, advance } = outboxHarness(async () => {
      calls++
      // Bound the unfixed implementation: its second send waits instead of spinning indefinitely.
      return calls === 1 ? 'sent' : 'waiting'
    })
    store.db.exec(`CREATE TRIGGER reject_sent_receipt BEFORE UPDATE ON outbox
      WHEN json_extract(new.value, '$.status') = 'sent'
      BEGIN SELECT RAISE(FAIL, 'injected receipt persistence failure'); END`)
    let rejectOutcome = true
    store.db.function('reject_outcome_once', () => {
      if (!rejectOutcome) return 0
      rejectOutcome = false; return 1
    })
    store.db.exec(`CREATE TRIGGER reject_effect_outcome BEFORE UPDATE ON effect
      WHEN new.error != '[attempt-started]' AND reject_outcome_once() = 1
      BEGIN SELECT RAISE(FAIL, 'injected effect persistence failure'); END`)
    outbox.send(message); effects.start(); await effects.idle()
    expect(calls).toBe(1)
    expect(outbox.outcome(message.id)).toBe('attempted-unknown')
    expect(effects.blocked('reply')).toHaveLength(1)
    advance(); await effects.idle()
    expect(calls).toBe(1)
  })
})

describe('persistent usage accounting', () => {
  it('retains every coalesced usage delta after a failed SQLite transaction and retries without double-counting', () => {
    const store = temporaryStore()
    const budget = new BudgetGuard(store, () => store.settings())
    store.db.exec(`CREATE TRIGGER reject_budget_component BEFORE INSERT ON budget_usage
      WHEN new.scope LIKE 'component:%'
      BEGIN SELECT RAISE(FAIL, 'injected budget persistence failure'); END`)
    budget.record({ sessionId: 'worker-ticket-1', component: 'worker', usage: { inputCacheMiss: 100, output: 40 }, costUsd: 0.2 })
    expect(() => budget.flush()).toThrow('injected budget persistence failure')
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM budget_usage').get()?.n).toBe(0)
    budget.record({ sessionId: 'worker-ticket-1', component: 'worker', usage: { inputCacheMiss: 20, output: 10 }, costUsd: 0.1 })
    store.db.exec('DROP TRIGGER reject_budget_component')
    expect(budget.summary().today).toMatchObject({ tokens: 170, costUsd: expect.closeTo(0.3), calls: 2 })
    expect(budget.ticketUsage('ticket-1')).toMatchObject({ tokens: 170, calls: 2 })
    expect(budget.summary().allTime).toMatchObject({ tokens: 170, calls: 2 })
  })

  it('keeps separately reported reasoning out of aggregate billed-token totals in every budget view and gate', () => {
    const store = temporaryStore()
    const settings = store.settings()
    settings.executor.dailyTokenLimit = 155
    settings.executor.perTicketTokenLimit = 155
    const budget = new BudgetGuard(store, () => settings)
    budget.record({ sessionId: 'worker-ticket-1', component: 'worker',
      usage: { inputCacheMiss: 100, inputCacheHit: 5, cacheWrite: 5, output: 40, reasoning: 25 }, costUsd: 0.2 })
    const summary = budget.summary()
    expect(summary.today.tokens).toBe(150)
    expect(summary.today.byComponent.worker.tokens).toBe(150)
    expect(summary.allTime.tokens).toBe(150)
    expect(summary.topTickets[0]?.tokens).toBe(150)
    expect(budget.ticketUsage('ticket-1')?.tokens).toBe(150)
    expect(budget.check('ticket-1').allowed).toBe(true)
  })

  it('attributes managed subagent usage to its host-resolved owning ticket for the per-ticket cap', () => {
    const store = temporaryStore()
    const settings = store.settings()
    settings.executor.perTicketTokenLimit = 100
    const budget = new BudgetGuard(store, () => settings)
    budget.record({ sessionId: 'child-with-unrelated-id', ticketId: 'ticket-1', component: 'subagent',
      usage: { inputCacheMiss: 80, output: 30 }, costUsd: 0.2 })
    expect(budget.ticketUsage('ticket-1')).toMatchObject({ tokens: 110, calls: 1 })
    expect(budget.check('ticket-1')).toMatchObject({ allowed: false, reason: 'ticket_tokens' })
    expect(budget.summary().today.byComponent.subagent.tokens).toBe(110)
  })

  it('preserves unknown-price coverage across restart and refuses a dollar cap while allowing a token-only cap', () => {
    const store = temporaryStore()
    const settings = store.settings()
    settings.executor.dailyCostUsdLimit = 1
    const budget = new BudgetGuard(store, () => settings)
    budget.record({ sessionId: 'worker-unpriced', component: 'worker', usage: { inputCacheMiss: 60, output: 40 }, costUsd: null })
    // A known price from another call cannot make the unpriced call disappear from the coverage evidence.
    budget.record({ sessionId: 'worker-known', component: 'worker', usage: { inputCacheMiss: 10, output: 10 }, costUsd: 0.01 })
    const restarted = new BudgetGuard(store, () => settings)
    expect(restarted.summary()).toMatchObject({ costCoverage: { todayUnknownCalls: 1, allTimeUnknownCalls: 1 } })
    expect(restarted.ticketUsage('unpriced')).toMatchObject({ tokens: 100, unknownCostCalls: 1 })
    expect(restarted.check()).toMatchObject({ allowed: false, reason: 'daily_cost_unknown' })
    settings.executor.dailyCostUsdLimit = null
    settings.executor.dailyTokenLimit = 1000
    expect(restarted.check().allowed).toBe(true)
    expect(restarted.summary().today).toMatchObject({ tokens: 120, costUsd: 0.01, unknownCostCalls: 1 })
  })

  it('does not confuse a positively verified free call with an unpriced call', () => {
    const store = temporaryStore()
    const settings = store.settings()
    settings.executor.dailyCostUsdLimit = 1
    const budget = new BudgetGuard(store, () => settings)
    budget.record({ sessionId: 'worker-free', component: 'worker', usage: { inputCacheMiss: 20, output: 10 }, costUsd: 0 })
    expect(budget.summary()).toMatchObject({ costCoverage: { todayUnknownCalls: 0, allTimeUnknownCalls: 0 } })
    expect(budget.check().allowed).toBe(true)
  })

  it('upgrades legacy budget rows conservatively, including mixed positive cost totals, exactly once', () => {
    const store = temporaryStore()
    const entry = opened.find(item => item.store === store)!
    // Recreate the pre-coverage table shape: no evidence exists about which calls had a known price.
    store.db.exec(`DROP TABLE budget_usage; CREATE TABLE budget_usage (
      day TEXT NOT NULL, scope TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, scope)) WITHOUT ROWID;
      INSERT INTO budget_usage(day, scope, cost_usd, calls) VALUES ('2026-12-02', 'all', 0, 2), ('total', 'all', 0.50, 5)`)
    store.close()
    entry.store = new Store(join(entry.dir, 'state.sqlite'))
    const budget = new BudgetGuard(entry.store, () => entry.store.settings())
    expect(budget.summary(Date.parse('2026-12-02T12:00:00Z'))).toMatchObject({
      today: { costUsd: 0, unknownCostCalls: 2 }, allTime: { costUsd: 0.5, unknownCostCalls: 5 },
    })
    budget.record({ sessionId: 'coordinator', component: 'coordinator', costUsd: 0, usage: { output: 1 } }, Date.parse('2026-12-02T13:00:00Z'))
    budget.flush()
    entry.store.close()
    entry.store = new Store(join(entry.dir, 'state.sqlite'))
    const twice = new BudgetGuard(entry.store, () => entry.store.settings()).summary(Date.parse('2026-12-02T14:00:00Z'))
    expect(twice.costCoverage).toEqual({ todayUnknownCalls: 2, allTimeUnknownCalls: 5 })
    expect(twice.today.calls).toBe(3)
  })
})

describe('agent delivery durability', () => {
  it.each(['inject', 'event'] as const)('does not persist a dedupe-only claim before the %s message itself is durable', async mode => {
    const store = temporaryStore()
    const ctx = new Context()
    const sessionId = SessionId('worker-ledger-failure')
    let failFlush = false
    const flush = async () => { if (failFlush) throw new Error('injected JSONL flush failure') }
    ctx.reflect.provide('sessionPersistence', {
      flush, open: async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }),
    })
    let injected = 0
    const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[], remove: () => true }
    const agent = { id: sessionId, session: {}, status: 'running', inbox,
      inject: () => { injected++ }, steer: (m: UserMessage) => { inbox.nextStep.push(m) },
      followup: (m: UserMessage) => { inbox.nextTurn.push(m) } } as unknown as Agent
    const agents = new Map([[sessionId, agent]])
    ctx.reflect.provide('agents', agents)
    const delivery = new AgentDelivery(ctx as never, store.delivered)
    const signal = new AbortController().signal
    // Initialize history while persistence is healthy; only the new message's write then fails.
    await delivery.holds(agent, 'new-input')
    if (mode === 'event') await delivery.send(agent, 'new-input', 'Important follow-up', 'steer', signal)
    failFlush = true
    if (mode === 'inject') {
      await expect(delivery.send(agent, 'new-input', 'Important follow-up', { inject: 'Notice' }, signal)).rejects.toThrow('JSONL flush failure')
    } else {
      const data = inbox.nextStep.pop()!
      ctx.emit('session/event', agent.session, { type: 'user/message', seq: SessionSeq(1), time: 1, surfaceOp: 'append', data } as SessionEvent)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    }
    expect(store.delivered.has(sessionId, messageId('new-input'))).toBe(false)
    // Simulate restart: the event's failed write left no JSONL history or inbox to restore.
    failFlush = false
    const restored = { ...agent, session: {}, inbox: { ...inbox, nextStep: [], nextTurn: [] } } as unknown as Agent
    agents.set(sessionId, restored)
    const restarted = new AgentDelivery(ctx as never, store.delivered)
    const before = injected
    await restarted.send(restored, 'new-input', 'Important follow-up', { inject: 'Notice' }, signal)
    expect(injected).toBe(before + 1)
    expect(store.delivered.has(sessionId, messageId('new-input'))).toBe(true)
  })
})
