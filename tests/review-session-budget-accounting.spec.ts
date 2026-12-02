/** Budget observations must survive disabled/broken optional telemetry and retain managed subagent ownership. */
import { expect, it, vi } from 'vitest'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Metrics } from '../src/infra/metrics.ts'
import { Probe } from '../src/infra/metrics-probe.ts'
import { SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import type { StreamEvent } from '../src/app/events.ts'
import { startRuntime } from './fixtures/host.ts'

function fixture(probe: Probe | undefined) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const onUsage = vi.fn()
  const agents = new Map<string, unknown>()
  const host: SessionsHost = {
    context: { on: (name: string, fn: (...args: unknown[]) => void) => {
      listeners.set(name, [...listeners.get(name) ?? [], fn]); return () => {}
    }, inject: () => ({ dispose: async () => {} }), agents: { get: (id: string) => agents.get(id) } } as never,
    store: { tickets: { get: () => undefined }, settings: () => SettingsSchema.parse({}), get: () => undefined,
      set: () => {}, keys: () => [] } as never,
    prompts: { current: () => ({ revision: 0, config: {} }), version: () => ({}), compose: () => '', skills: () => [] } as never,
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: new HealthBoard().claim('models'), masterId: 'master-1', lifetime: new AbortController().signal,
    closing: () => false, probe, pricing: () => ({ inputCacheHitPerM: 0, inputCacheMissPerM: 1, outputPerM: 2 }),
    onUsage, environment: () => [], tools: () => [],
  }
  const sessions = new Sessions(host)
  sessions.install()
  const observe = (sessionId = 'master-1') => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, {
      type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'm1' },
        usage: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 10, cacheWriteTokens: 0 } },
    })
  }
  return { host, sessions, agents, onUsage, observe }
}

it.each(['absent', 'off', 'broken'] as const)('continues budget accounting with %s diagnostic metrics', mode => {
  const metrics = new Metrics()
  if (mode === 'broken') vi.spyOn(metrics, 'recordUsage').mockImplementation(() => { throw new Error('collector failed') })
  const f = fixture(mode === 'absent' ? undefined : mode === 'off' ? new Probe(undefined) : new Probe(metrics))
  try {
    f.observe()
    f.observe() // replayed settlement does not bill twice
    expect(f.onUsage).toHaveBeenCalledOnce()
    expect(f.onUsage.mock.calls[0]![0]).toMatchObject({ sessionId: 'master-1', component: 'coordinator',
      costUsd: 1.00002, usage: { inputCacheMiss: 1_000_000, output: 10 } })
  } finally { f.sessions.dispose() }
})

it('retains token accounting as unknown cost when an optional pricing resolver throws', () => {
  const f = fixture(new Probe(new Metrics()))
  Object.assign(f.host, { pricing: () => { throw new Error('pricing unavailable') } })
  try {
    expect(() => f.observe()).not.toThrow()
    expect(f.onUsage).toHaveBeenCalledOnce()
    expect(f.onUsage.mock.calls[0]![0]).toMatchObject({ costUsd: null, usage: { inputCacheMiss: 1_000_000, output: 10 } })
  } finally { f.sessions.dispose() }
})

it('attributes managed subagent usage to its owning ticket rather than the arbitrary child session id', () => {
  const f = fixture(new Probe(new Metrics()))
  const child = { id: 'child-7' }
  f.agents.set(child.id, child)
  const privateSessions = f.sessions as unknown as { bindings: Map<unknown, unknown> }
  privateSessions.bindings.set(child, { subagent: true, disposers: [] })
  vi.spyOn(f.host.store, 'get').mockImplementation(key => key === KV.sessions.worker(child.id) ? 'ticket-42' as never : undefined)
  try {
    f.observe(child.id)
    expect(f.onUsage).toHaveBeenCalledOnce()
    expect(f.onUsage.mock.calls[0]![0]).toMatchObject({ sessionId: 'child-7', component: 'subagent', ticketId: 'ticket-42' })
  } finally { f.sessions.dispose() }
})

it('reports an unpriced USD cap hold as unverified instead of claiming recorded overspend', async () => {
  const host = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, dailyCostUsdLimit: 1 } })
  })
  const events: StreamEvent[] = []
  const unsubscribe = host.runtime.events.subscribe(event => { events.push(event) })
  try {
    host.runtime.budget.record({ sessionId: host.runtime.masterId, component: 'coordinator',
      usage: { inputCacheMiss: 10, output: 5 }, costUsd: null })
    expect(host.runtime.budget.check()).toMatchObject({ allowed: false, reason: 'daily_cost_unknown' })
    expect(events.find(event => event.kind === 'budget')).toMatchObject({ type: 'unverified',
      data: { reason: 'daily_cost_unknown', todayCostUsd: 0, todayUnknownCostCalls: 1 } })
  } finally { unsubscribe?.(); await host.stop() }
})
