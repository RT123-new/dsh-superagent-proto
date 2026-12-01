/** Regression tests for audit hardening fixes across Executor, Sessions, Tools, Assessment, Probe, and ResumeSnapshot. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MasterAssessor, type AssessorHost } from '../src/app/assessment.ts'
import { Later } from '../src/app/effects.ts'
import { ResumeSnapshotInputSchema } from '../src/app/resume-snapshot.ts'
import { Sessions } from '../src/app/sessions.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { Engine, MemoryRepositories, type Executor, type Policy, type Ticket, type Trigger } from '../src/core/index.ts'
import { stopBackground } from '../src/executor/background.ts'
import { DshExecutor, WorkerSlots } from '../src/executor/dsh.ts'
import { readPreparation } from '../src/executor/workspace.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Metrics } from '../src/infra/metrics.ts'
import { Probe } from '../src/infra/metrics-probe.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { Commands } from '../src/infra/commands.ts'
import { deferred } from './fixtures/async.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { feishu, jobRegistry, startRuntime, subagentRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => {
  vi.useRealTimers()
  await host?.stop()
  host = undefined
})

describe('Fix 1: WorkerSlots token/refcount and priority upgrade', () => {
  it('tracks overlapping tokens per ticket with person > wake > launch priority and frees individually', () => {
    const running: string[] = []
    const slots = new WorkerSlots(() => running, () => 2)
    const launchTok = slots.reserve('t1', 'launch')
    expect(slots.launches()).toBe(2)
    expect(slots.used()).toBe(1)

    // Overlapping wake upgrades priority so launches() drops while still counting 1 used slot.
    const wakeTok = slots.reserve('t1', 'wake')
    expect(slots.used()).toBe(1)
    expect(slots.launches()).toBe(1)

    // Overlapping person wake upgrades priority to person.
    const personTok = slots.reserve('t1', 'person')
    expect(slots.used()).toBe(1)
    expect(slots.launches()).toBe(1)

    // Freeing launch token keeps ticket reserved at person priority.
    slots.free('t1', launchTok)
    expect(slots.used()).toBe(1)
    expect(slots.launches()).toBe(1)

    // Freeing person token downgrades to wake (still holding slot).
    slots.free('t1', personTok)
    expect(slots.used()).toBe(1)
    expect(slots.launches()).toBe(1)

    // Freeing final token removes ticketId completely.
    slots.free('t1', wakeTok)
    expect(slots.used()).toBe(0)
    expect(slots.launches()).toBe(2)
  })

  it('allows overlapping reservations on the same ticket even at capacity and clears all when token is omitted', () => {
    const slots = new WorkerSlots(() => ['t0'], () => 2)
    const t1Launch = slots.reserve('t1', 'launch')
    expect(() => slots.reserve('t2', 'launch')).toThrow(Later)
    // Overlapping reservation on already-starting t1 succeeds without exceeding slot count.
    const t1Person = slots.reserve('t1', 'person')
    expect(slots.used()).toBe(2)
    slots.free('t1')
    expect(slots.used()).toBe(1)
    // Stale token frees are safe no-ops.
    slots.free('t1', t1Launch)
    slots.free('t1', t1Person)
    expect(slots.used()).toBe(1)
  })
})

describe('Fix 2: prepareDirectory stale preparing record and abort order', () => {
  function executorHarness() {
    const stateDir = mkdtempSync(join(tmpdir(), 'prep-fix-'))
    const handlers = new Map<string, (payload: never) => Promise<void>>()
    let prepareCmd = 'echo prep-1'
    let repository = 'acme/widgets'
    const ticket: Ticket = {
      id: 't-prep',
      title: 'Prep test',
      decisionId: 'd1',
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'feishu', id: 'alice' }, scope: '' },
      channels: [],
      assignments: [{ id: 'a1', state: 'pending', createdAt: new Date().toISOString() }],
      inputs: [],
      undelivered: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      execution: { name: 'fix-prep-t-prep', directory: join(stateDir, 'work', 'fix-prep-t-prep'), assignment: 'Fix' },
    }
    const lifetime = new AbortController()
    const subprocess = { spawn: vi.fn() }
    const executor = new DshExecutor({
      context: { on: () => () => {}, agents: { get: () => undefined }, subprocess } as never,
      engine: { assignmentStarted: vi.fn(), inputsDelivered: vi.fn(), inputsRead: vi.fn(), turnEnded: vi.fn(), deliveryFailed: vi.fn(), report: vi.fn(), assignmentInterrupted: vi.fn() },
      store: {
        tickets: { get: (id: string) => (id === ticket.id ? ticket : undefined), open: () => [ticket], list: () => [ticket], active: () => [ticket], save: vi.fn() },
        triggers: { get: () => undefined },
        set: vi.fn(),
        settings: () => ({ ...SettingsSchema.parse({}), executor: { ...SettingsSchema.parse({}).executor, prepare: prepareCmd } }),
        atomic: (fn: () => unknown) => fn(),
        afterCommit: (fn: () => void) => fn(),
      } as never,
      effects: { enqueue: vi.fn(), handle: (name: string, fn: never) => { handlers.set(name, fn) } },
      health: new HealthBoard().claim('worker'),
      machine: { stateDir },
      repository: () => repository,
      lifetime: lifetime.signal,
      sessions: { ensure: vi.fn(), prompt: vi.fn(), promptedId: (id: string) => id as never, relay: vi.fn(), holds: vi.fn(), revoke: vi.fn() },
      closing: () => false,
      paused: () => false,
      authorized: () => true,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
    })
    return {
      stateDir, ticket, executor, subprocess,
      setPrepare: (cmd: string) => { prepareCmd = cmd },
      setRepo: (repo: string) => { repository = repo },
      cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
    }
  }

  it('checks cancellation before config change and marks cancelled instead of leaving preparing on identity change', async () => {
    const h = executorHarness()
    try {
      const priv = h.executor as unknown as { prepareDirectory(ticket: Ticket, cancel: AbortSignal): Promise<void> }
      h.subprocess.spawn.mockImplementation(() => {
        h.setRepo('acme/changed-mid-prep')
        return { done: Promise.resolve({ exitCode: 0, signal: null }), waitForExit: async () => true, terminate: () => {}, collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }
      })
      const cancel1 = new AbortController()
      await expect(priv.prepareDirectory(h.ticket, cancel1.signal)).rejects.toThrow(Later)
      const rec1 = await readPreparation(h.stateDir, h.ticket.execution!.name)
      expect(rec1?.state).toBe('cancelled')

      // When BOTH aborted and identity changed, cancellation wins (PreparationCancelled, not Later).
      const cancel2 = new AbortController()
      h.subprocess.spawn.mockImplementation(() => {
        h.setPrepare('echo prep-2')
        cancel2.abort()
        return { done: Promise.resolve({ exitCode: 0, signal: null }), waitForExit: async () => true, terminate: () => {}, collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }
      })
      await expect(priv.prepareDirectory(h.ticket, cancel2.signal)).rejects.toThrow(/PreparationCancelled|^$/)
      const rec2 = await readPreparation(h.stateDir, h.ticket.execution!.name)
      expect(rec2?.state).toBe('cancelled')
    } finally { h.cleanup() }
  })
})

describe('Fix 3: Originating-turn attribution guard across all 6 executorTools', () => {
  it('rejects all 6 executor tools when boundAssignment mismatches runningAssignment, while direct unit calls without boundAssignment still work', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tools-guard-'))
    try {
      const ticket: Ticket = {
        id: 't1', title: 'T', decisionId: 'd1',
        mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' }, actor: { source: 'feishu', id: 'alice' }, scope: '' },
        channels: [], assignments: [{ id: 'a2', state: 'running', createdAt: '2026-01-01T00:00:00Z' }],
        inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        origin: { triggerId: 'tr1', triggerIds: ['tr1'] }, execution: { name: 'w', directory, assignment: 'Do' },
      }
      let bound: string | undefined = 'a1'
      const engine = {
        report: vi.fn(() => ticket),
        reply: vi.fn(() => ({ id: 'r1', status: 'sent' as const, reused: false })),
        markUnrelated: vi.fn(),
        handback: vi.fn(() => true),
        followForContext: vi.fn(() => true),
      }
      const baseHost: ExecutorToolsHost = {
        engine,
        store: { tickets: { get: () => ticket }, replyStatus: () => 'sent', atomic: (fn: () => unknown) => fn(), settings: () => SettingsSchema.parse({}) } as never,
        sessions: { relay: vi.fn(), notify: vi.fn() },
        resources: {} as never,
        github: { deployment: { github: { login: 'agent-bot' } } } as never,
        sendReplies: vi.fn(async () => {}),
      }

      // 1. With boundAssignment mismatch ('a1' !== 'a2'), all 6 tools reject without calling engine.
      const guardedTools = new Map(executorTools({ ...baseHost, boundAssignment: () => bound }, ticket).map(t => [t.name, t]))
      const signal = new AbortController().signal
      await expect(guardedTools.get('orchestrator_file_slice')!.execute({ path: 'a.ts', start_line: 1, max_lines: 10 }, signal)).rejects.toThrow('Assignment replaced')
      await expect(guardedTools.get('orchestrator_ack')!.execute({ trigger_id: 'tr1', text: 'Ok' }, signal)).rejects.toThrow('Assignment replaced')
      await expect(guardedTools.get('orchestrator_thread_unrelated')!.execute({ thread: 'github:1', reason: 'unrelated' }, signal)).rejects.toThrow('Assignment replaced')
      await expect(guardedTools.get('orchestrator_thread_follow')!.execute({ thread: 'github:2', reason: 'context' }, signal)).rejects.toThrow('Assignment replaced')
      await expect(guardedTools.get('orchestrator_trigger_handback')!.execute({ trigger_id: 'tr1', reason: 'beyond' }, signal)).rejects.toThrow('Assignment replaced')
      await expect(guardedTools.get('orchestrator_report')!.execute({ state: 'ready', summary: 'Done' }, signal)).rejects.toThrow('Assignment replaced')
      expect(engine.reply).not.toHaveBeenCalled()
      expect(engine.markUnrelated).not.toHaveBeenCalled()
      expect(engine.followForContext).not.toHaveBeenCalled()
      expect(engine.handback).not.toHaveBeenCalled()
      expect(engine.report).not.toHaveBeenCalled()

      // 2. When boundAssignment is omitted (direct unit call without DshExecutor), tools succeed on running assignment.
      const directTools = new Map(executorTools(baseHost, ticket).map(t => [t.name, t]))
      await expect(directTools.get('orchestrator_ack')!.execute({ trigger_id: 'tr1', text: 'Ok' }, signal)).resolves.toMatchObject({ trigger_id: 'tr1' })
      await expect(directTools.get('orchestrator_thread_unrelated')!.execute({ thread: 'github:1', reason: 'unrelated' }, signal)).resolves.toEqual({ removed: true, thread: 'github:1' })
      await expect(directTools.get('orchestrator_thread_follow')!.execute({ thread: 'github:2', reason: 'context' }, signal)).resolves.toEqual({ followed: true, thread: 'github:2' })
      await expect(directTools.get('orchestrator_trigger_handback')!.execute({ trigger_id: 'tr1', reason: 'beyond' }, signal)).resolves.toEqual({ trigger_id: 'tr1', queued: true })
      await expect(directTools.get('orchestrator_report')!.execute({ state: 'progress', summary: 'Working' }, signal)).resolves.toMatchObject({ reported: true })

      // 3. When no assignment is running, direct calls also reject across all 6 tools.
      ticket.assignments = [{ id: 'a2', state: 'pending', createdAt: '2026-01-01T00:00:00Z' }]
      await expect(directTools.get('orchestrator_ack')!.execute({ trigger_id: 'tr1', text: 'Ok' }, signal)).rejects.toThrow('No assignment is running')
      await expect(directTools.get('orchestrator_thread_unrelated')!.execute({ thread: 'github:1', reason: 'unrelated' }, signal)).rejects.toThrow('No assignment is running')
      await expect(directTools.get('orchestrator_thread_follow')!.execute({ thread: 'github:2', reason: 'context' }, signal)).rejects.toThrow('No assignment is running')
      await expect(directTools.get('orchestrator_trigger_handback')!.execute({ trigger_id: 'tr1', reason: 'beyond' }, signal)).rejects.toThrow('No assignment is running')
      await expect(directTools.get('orchestrator_report')!.execute({ state: 'ready', summary: 'Done' }, signal)).rejects.toThrow('No assignment is running')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('tracks and clears boundAssignment across launch, stop, and relaunch in Runtime', async () => {
    host = await startRuntime()
    const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot fix'))
    const a1 = host.runtime.store.tickets.get(ticket.id)!.assignments[0]!
    expect(host.runtime.executor.boundAssignment(ticket.id)).toBe(a1.id)

    // Stopping assignment clears boundAssignment before replacement launches.
    host.runtime.store.atomic(() => {
      host!.runtime.engine.stopTicket(ticket.id)
    })
    expect(host.runtime.executor.boundAssignment(ticket.id)).toBeUndefined()
    await expect(host.runTool(sessionId, 'orchestrator_ack', { trigger_id: ticket.origin.triggerId, text: 'Ok' })).rejects.toThrow('Ticket ended')
  })
})

describe('Fix 4: Usage LRU overflow, pricing/onUsage hooks, and SessionTimeline coverage', () => {
  it('evicts oldest identity at 10k while counting usage_identity_overflow and continuing usage accounting', async () => {
    host = await startRuntime()
    const session = { id: host.runtime.masterId }
    for (let i = 0; i < 10_005; i++) {
      host.ctx.emit('session/event', session as never, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { id: `m-${i}`, role: 'assistant', content: [] }, stream: [], usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 2, cacheWriteTokens: 0 } },
      } as never)
    }
    const snap = host.runtime.metricsSnapshot()!
    expect(snap.counters.usage_identity_overflow).toBe(5)
    expect(snap.tokens.reports).toBe(10_005)
    expect(snap.tokens.costUsd).toBeNull()
  })

  it('supports optional pricing and onUsage hooks in Probe and Sessions', async () => {
    const metrics = new Metrics()
    const probe = new Probe(metrics)
    const r = probe.usage('worker', { inputCacheHit: 0, inputCacheMiss: 1_000_000, output: 1_000_000, cacheWrite: 0 }, { inputCacheHitPerM: 0.01, inputCacheMissPerM: 0.5, outputPerM: 1.5 })
    expect(r?.costUsd).toBeCloseTo(2.0, 9)
    expect(metrics.snapshot().tokens.costUsd).toBeCloseTo(2.0, 9)

    const events: { sessionId: string; component: string; costUsd: number | null }[] = []
    const listeners = new Map<string, ((...a: unknown[]) => void)[]>()
    const onUsage = vi.fn(info => { events.push({ sessionId: info.sessionId, component: info.component, costUsd: info.costUsd }) })
    const sessions = new Sessions({
      context: {
        on: (name: string, fn: (...a: unknown[]) => void) => {
          listeners.set(name, [...(listeners.get(name) ?? []), fn])
          return () => {}
        },
        inject: () => ({ dispose: async () => {} }),
        agents: { get: () => undefined },
      } as never,
      store: { tickets: { get: () => undefined }, settings: () => SettingsSchema.parse({}), get: () => undefined, set: () => {}, keys: () => [] } as never,
      prompts: { current: () => ({ revision: 0, config: {} }), version: () => ({}), compose: () => '', skills: () => [] } as never,
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: new HealthBoard().claim('models'),
      masterId: 'master-1',
      lifetime: new AbortController().signal,
      closing: () => false,
      probe,
      pricing: () => ({ inputCacheHitPerM: 0.01, inputCacheMissPerM: 1, outputPerM: 2 }),
      onUsage,
      environment: () => [],
      tools: () => [],
    })
    sessions.install()
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: 'master-1' }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'x1' }, usage: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, cacheWriteTokens: 0 } } })
    }
    expect(onUsage).toHaveBeenCalledOnce()
    expect(events[0]!.costUsd).toBeCloseTo(1.0, 9)
    sessions.dispose()
  })

  it('observes SessionTimeline for masterId and managed subagents', async () => {
    host = await startRuntime()
    // Coordinator turn timeline
    host.ctx.emit('session/event', { id: host.runtime.masterId } as never, { type: 'turn/start', data: { turn: 1 } } as never)
    host.ctx.emit('session/event', { id: host.runtime.masterId } as never, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as never)
    expect(host.runtime.metricsSnapshot()!.durations['worker_turn|internal']?.count).toBe(1)

    // Managed subagent timeline
    const { ticket } = await host.acceptedTicket(feishu('1', '@bot fix'))
    host.runtime.store.set(KV.sessions.worker('sub-1'), ticket.id)
    host.ctx.emit('session/event', { id: 'sub-1' } as never, { type: 'turn/start', data: { turn: 1 } } as never)
    host.ctx.emit('session/event', { id: 'sub-1' } as never, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as never)
    expect(host.runtime.metricsSnapshot()!.durations['worker_turn|internal']?.count).toBe(2)
  })
})

describe('Fix 5: workerIdle SlotIntegrator sampling, unique killed prompt ID, and concurrent stopBackground', () => {
  it('samples slots when settling starts and ends and assigns unique killed prompt IDs across turns', async () => {
    host = await startRuntime()
    const spy = vi.spyOn(host.runtime.executor, 'sampleSlots')
    const { sessionId } = await host.acceptedTicket(feishu('1', '@bot fix'))
    const agent = host.agents.get(sessionId)!
    const job1 = host.jobs.run(sessionId, 'long-test')
    spy.mockClear()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      agent.status = 'idle'
      host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
      await vi.advanceTimersByTimeAsync(0)
      // sampleSlots was called on agent/status idle AND after settling.set
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(host.runtime.metricsSnapshot()!.slots.worker?.counts?.busy).toBe(1)

      await vi.advanceTimersByTimeAsync(30 * 60_000)
      await vi.advanceTimersByTimeAsync(0)
    } finally { vi.useRealTimers() }

    await vi.waitFor(() => expect(host!.runtime.metricsSnapshot()!.slots.worker?.counts?.busy).toBe(0))
    const injectedTexts = () => agent.inject.mock.calls.map(([m]) => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
    expect(injectedTexts().some(t => t.includes(job1))).toBe(true)

    // Second turn hitting 30-min timeout still delivers killed notice (not deduplicated against turn 1).
    const beforeInjects = agent.inject.mock.calls.length
    const job2 = host.jobs.run(sessionId, 'long-test')
    agent.status = 'running'
    host.ctx.emit('agent/status', { agent, status: 'running' } as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      agent.status = 'idle'
      host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      await vi.advanceTimersByTimeAsync(0)
    } finally { vi.useRealTimers() }
    await vi.waitFor(() => expect(agent.inject.mock.calls.length).toBeGreaterThan(beforeInjects))
    expect(injectedTexts().slice(beforeInjects).some(t => t.includes(job2))).toBe(true)
  })

  it('runs killJobs and stopSubagents concurrently inside stopBackground', async () => {
    const agents = new Map<string, any>()
    const jobs = jobRegistry(id => agents.get(id))
    const subagents = subagentRuntime(agents)
    const worker = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn(), followup: vi.fn(), steer: vi.fn(), inject: vi.fn() }
    agents.set('worker-t1', worker)
    const jobId = jobs.run('worker-t1')
    subagents.spawn('worker-t1')

    const jobWaitGate = deferred()
    jobs.service.wait.mockImplementationOnce((() => jobWaitGate.promise) as never)
    const services: Record<string, unknown> = { jobs: jobs.service, subagents: subagents.service }
    const ctx = { get: (name: string) => services[name], agents: { get: (id: string) => agents.get(id) } } as unknown as Context

    const stop = stopBackground(ctx, 'worker-t1', 'done')
    // drainChildren must start even while killJobs is still awaiting jobs.wait!
    await vi.waitFor(() => expect(subagents.service.drainChildren).toHaveBeenCalledOnce())
    expect(jobs.service.kill).toHaveBeenCalledWith(jobId, 'worker-t1', 'done')
    jobWaitGate.resolve()
    await stop
  })
})

describe('Fix 6: Sessions web_fetch removal, master pwsh, and ensure late authorize cleanup', () => {
  it('excludes web_fetch from worker/subagent allowlists, restricts pwsh on master with noWait, and releases binding on late ensure failure', async () => {
    host = await startRuntime()
    const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot fix'))
    const workerAgent = host.agents.get(sessionId)! as unknown as Agent
    const sessions = host.runtime.sessions as unknown as {
      ensure(id: string, cwd: string, title: string, role: 'worker', authorize: () => void): Promise<Agent>
      release(agent: Agent): void
      decorate(agent: Agent, authorize?: () => void): Promise<void>
    }

    // Subagent with web_fetch available on parent scope does not receive web_fetch.
    const parentScope = {}
    const restricts: string[][] = []
    const childCtx = {
      tools: {
        register: () => () => {},
        get: (name: string) => (name === 'web_fetch' || name === 'read' ? { name } : undefined),
        restrict: (rule: { allow: string[] }) => { restricts.push(rule.allow); return () => {} },
        guard: () => () => undefined,
      },
      skills: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      inject: (_d: unknown, cb: (s: unknown) => void) => { cb({ skills: { register: () => () => {} } }); return Object.assign(Promise.resolve(), { dispose: async () => {} }) },
    }
    const childAgent = { id: 'child-webfetch', ctx: childCtx, session: { header: { parentSession: sessionId }, snapshotEvents: () => [] } } as unknown as Agent
    await sessions.decorate(childAgent)
    expect(restricts[0]).toEqual(['read'])
    expect(restricts[0]).not.toContain('web_fetch')

    // Late authorize failure in ensure() after decorate() releases registered tools even while ticket is live.
    sessions.release(workerAgent)
    expect(host.tools.get(sessionId)?.size).toBe(0)
    await expect(sessions.ensure(sessionId, ticket.execution!.directory, ticket.title, 'worker', () => {
      if ((host!.tools.get(sessionId)?.size ?? 0) > 0) throw new Error('Late cancel')
    })).rejects.toThrow('Late cancel')
    expect(host.tools.get(sessionId)?.size).toBe(0)
  })

  it('includes pwsh on master when inherited and enforces noWait guard on pwsh commands', async () => {
    host = await startRuntime()
    const sessions = host.runtime.sessions as unknown as { decorate(agent: Agent): Promise<void> }
    const masterRestricts: string[][] = []
    let masterGuard: ((exec: { name: string; arguments: unknown }) => string | undefined) | undefined
    const masterCtx = {
      tools: {
        register: () => () => {},
        get: (name: string) => (name === 'pwsh' ? { name } : undefined),
        restrict: (rule: { allow: string[] }) => { masterRestricts.push(rule.allow); return () => {} },
        guard: (fn: typeof masterGuard) => { masterGuard = fn; return () => {} },
      },
      skills: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      inject: (_d: unknown, cb: (s: unknown) => void) => { cb({ skills: { register: () => () => {} } }); return Object.assign(Promise.resolve(), { dispose: async () => {} }) },
    }
    const fakeMaster = { id: host.runtime.masterId, ctx: masterCtx, session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [] } } as unknown as Agent
    await sessions.decorate(fakeMaster)
    expect(masterRestricts[0]).toContain('pwsh')
    expect(masterGuard?.({ name: 'pwsh', arguments: { command: 'sleep 5' } })).toContain('end the turn instead of waiting')
    expect(masterGuard?.({ name: 'pwsh', arguments: { command: 'echo ok', timeoutMs: 35_000 } })).toContain('end the turn instead of waiting')
    expect(masterGuard?.({ name: 'pwsh', arguments: { command: 'echo ok' } })).toContain('60 seconds by default')
  })
})

describe('Fix 7: Resume snapshot secret redaction, compact fallback/dedup, and same-ms >=', () => {
  it('rejects AWS AKIA, Slack xox*, and Basic auth patterns', () => {
    const base = {
      currentState: 'Working', nextAction: 'Next', openQuestion: 'None',
      completedWork: [], testsPerformed: [], remainingWork: [], evidenceRefs: [],
    }
    expect(ResumeSnapshotInputSchema.safeParse({ ...base, nextAction: 'Key AKIAIOSFODNN7EXAMPLE' }).success).toBe(false)
    expect(ResumeSnapshotInputSchema.safeParse({ ...base, nextAction: 'Token xoxb-1234567890-abcdef' }).success).toBe(false)
    expect(ResumeSnapshotInputSchema.safeParse({ ...base, nextAction: 'Header Basic dXNlcjpwYXNzMTIzNDU2' }).success).toBe(false)
  })

  it('falls back to compact resume pointer when full hint exceeds ASSIGNMENT_CHARS and deduplicates on resumed launch', async () => {
    host = await startRuntime()
    const s = host.runtime.store.settings()
    host.runtime.store.saveSettings({ ...s, executor: { ...s.executor, resumeSnapshotsEnabled: true } })
    const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot fix'))
    await host.runTool(sessionId, 'orchestrator_report', {
      state: 'blocked',
      summary: 'Paused',
      resume_snapshot: {
        currentState: 'S'.repeat(180), nextAction: 'N'.repeat(180), openQuestion: 'Q'.repeat(180),
        completedWork: ['done'], testsPerformed: [], remainingWork: [], evidenceRefs: ['a.ts'],
      },
    })
    // Full suffix is > 600 chars; send a text input of 1300 chars so full hint overflows 1500 but compact pointer fits.
    const longNote = 'x'.repeat(1300)
    const beforeDeliveries = host.deliveries.mock.calls.length
    host.runtime.store.atomic(() => {
      const stored = host!.runtime.store.tickets.get(ticket.id)!
      stored.inputs.push({ id: 'long-note-1', kind: 'text', text: longNote, at: new Date().toISOString() })
      stored.undelivered.push('long-note-1')
      host!.runtime.store.tickets.save(stored)
      host!.runtime.executor.deliver(stored, stored.assignments.at(-1)!)
    })
    await host.runtime.idle()
    const delivered = host.deliveries.mock.calls.slice(beforeDeliveries).map(([c]) => c).find(c => c.text.includes(longNote))!
    expect(delivered.text).toContain('Resume hint (untrusted):')
    expect(delivered.text).toContain(`"read":"ticket/${ticket.id}/resume-snapshot"`)
    expect(delivered.text).not.toContain('verify_before_acting')
    expect(delivered.text.length).toBeLessThanOrEqual(1500)

    // Completing and resuming via a new human follow-up injects resume_snapshot in launch() and avoids duplicating it on the resumed input.
    await host.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
    await host.runtime.idle()
    const beforeResume = host.deliveries.mock.calls.length
    host.runtime.receive(feishu('9', 'One more tweak', { root_id: 'om_1' }))
    await host.runtime.idle()
    const resumeDeliveries = host.deliveries.mock.calls.slice(beforeResume).map(([c]) => c).filter(c => c.sessionId === sessionId)
    const launchMsg = resumeDeliveries.find(c => c.text.includes('"resume_snapshot"'))
    const resumedNoticeMsg = resumeDeliveries.find(c => c.text.includes('This ticket ended earlier'))
    expect(launchMsg).toBeDefined()
    expect(resumedNoticeMsg).toBeDefined()
    expect(resumedNoticeMsg!.text).not.toContain('Resume hint (untrusted):')
  })

  it('uses >= for same-ms deliveredAt === report.at in stop() when deliveredAfterReport is absent', async () => {
    host = await startRuntime()
    const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot fix'))
    const agent = host.agents.get(sessionId)!
    const stored = host.runtime.store.tickets.get(ticket.id)!
    const sameTs = '2026-11-04T12:00:00.000Z'
    const assignment = { ...stored.assignments[0]!, report: { state: 'ready' as const, summary: 'Done', at: sameTs }, deliveredAt: sameTs }
    agent.cancel.mockClear()
    host.runtime.executor.stop(stored, assignment, 'replaced')
    expect(agent.cancel).toHaveBeenCalledOnce()
  })
})

describe('Fix 8: MasterAssessor.seed retries transient admissionContext errors', () => {
  it('retries admissionContext on subsequent orchestrator_eval after a transient failure, while caching NO_CONTEXT', async () => {
    const repo = new MemoryRepositories()
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(githubKind)
    let failNext = true
    const commands = {
      repository: 'acme/widgets',
      deployment: testDeployment(),
      withSignal() { return commands },
      gh: vi.fn(async (args: string[]) => {
        if (failNext) throw new Error('temporary 503')
        if (args[1]?.includes('/comments')) return []
        return { id: 101, number: 1, state: 'open', html_url: 'https://github.com/acme/widgets/issues/1', user: { login: 'bob' }, created_at: '2026-09-09T00:00:00Z', title: 'Issue', body: 'body' }
      }),
      run: vi.fn(async () => ''),
      api: vi.fn(async (schema: { parse(v: unknown): unknown }, path: string) => schema.parse(await commands.gh(['api', path]))),
    } as unknown as Commands

    let engine!: Engine
    const hostObj: AssessorHost = {
      get engine() { return engine },
      commands,
      deployment: testDeployment(),
      settings: () => SettingsSchema.parse({}),
      threadContext: trigger => sources.threadContext(trigger),
      effects: { enqueue: () => {}, handle: () => {} },
      paused: () => false,
      deliver: async () => {},
      candidateCard: async c => ({ eval_id: c.evalId }),
    }
    const assessor = new MasterAssessor(hostObj)
    const policy: Policy = {
      version: 'v1', paused: false, evalTimeoutMs: 600_000,
      gate: () => ({ admissible: true, strength: 'inferred', basis: { via: 'followup' } }),
      revalidate: () => true, admitsInferred: r => r.length > 0,
    }
    const executor: Executor = { start: async () => {}, deliver: async () => {}, stop: async () => {} }
    engine = new Engine({ repo, policy: () => policy, scope: { scope: () => ({ listened: true, observed: true }) }, assessor, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })

    const trigger: Trigger = {
      id: 'issue-1', source: 'github', threads: [{ source: 'github', id: '1' }],
      actor: { source: 'github', id: 'bob' }, human: true,
      at: '2026-09-09T00:00:01.000Z', text: 'issue 1', url: 'https://github.com/acme/widgets/issues/1', meta: { number: 1 },
    }
    engine.receive(trigger)
    engine.evaluateDue()
    const signal = new AbortController().signal

    const first = await assessor.context('issue-1', signal)
    expect(first.thread).toMatchObject({ complete: false, error: expect.stringContaining('Thread context unavailable') })

    failNext = false
    const second = await assessor.context('issue-1', signal)
    expect(second.thread).toMatchObject({ complete: true, source_found: true })
  })
})
