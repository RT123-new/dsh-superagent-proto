/** Tests for SQLite FTS5/pagination/prune, bounded polling concurrency, slot wakeup, SSE EventBus, GitHub webhooks, BudgetGuard, and bulk HTTP APIs. */
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MasterAssessor } from '../src/app/assessment.ts'
import { BudgetGuard } from '../src/app/budget.ts'
import { ATTEMPT_STARTED, ATTEMPT_UNKNOWN, Effects, Later } from '../src/app/effects.ts'
import { EventBus } from '../src/app/events.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { search, threadList } from '../src/app/views/threads.ts'
import { ticketList } from '../src/app/views/tickets.ts'
import type { Thread, Ticket, Trigger } from '../src/core/index.ts'
import { key } from '../src/core/index.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { GithubWebhookIntake, verifyGithubSignature } from '../src/sources/github-webhook.ts'
import { commentTrigger, issueTrigger, pullTrigger } from '../src/sources/github-trigger.ts'
import { pollTicketPulls } from '../src/sources/github.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { pollThreads } from '../src/sources/poll.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'

const dirs: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const s of stores.splice(0)) { try { s.close() } catch { /* already closed */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'scale-cap-'))
  dirs.push(dir)
  const path = join(dir, 'orchestrator.sqlite')
  const store = new Store(path, () => {})
  stores.push(store)
  return { dir, path, store }
}

const sampleTrigger = (id: string, text: string, at: string, threadId = '1', url?: string): Trigger => ({
  id,
  source: 'github',
  threads: [{ source: 'github', id: threadId }],
  actor: { source: 'github', id: 'alice' },
  human: true,
  at,
  text,
  ...(url ? { url } : {}),
  meta: { messageId: `msg-${id}` },
})

const sampleTicket = (id: string, title: string, updatedAt: string, opts: Partial<Ticket> = {}): Ticket => ({
  id,
  title,
  decisionId: `dec-${id}`,
  mandate: {
    policyVersion: 'v1',
    scope: 's',
    strength: 'explicit',
    actor: { source: 'github', id: 'alice' },
    basis: { via: 'addressed', addressed: 'mention', source: 'github', scope: { listened: true, observed: false } },
  },
  channels: [],
  assignments: [],
  inputs: [],
  undelivered: [],
  createdAt: updatedAt,
  updatedAt,
  origin: { triggerId: `trig-${id}`, triggerIds: [`trig-${id}`] },
  ...opts,
})

const sampleThread = (id: string, lastAt: string, subs: string[] = [], meta: Record<string, unknown> = {}): Thread => ({
  key: `github:${id}`,
  ref: { source: 'github', id },
  subscriptions: subs,
  correlated: [],
  pending: [],
  createdAt: lastAt,
  lastAt,
  meta,
})

function makeFakeHttpCaller(store: Store, overrides: Partial<HttpHost> = {}) {
  let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3099, register: (route: { handler: typeof handler }) => { handler = route.handler; return () => {} } } }
  const host: HttpHost = {
    store,
    sourceLinks: { entries: () => ([] as [string, string][]).values() },
    sources: new SourceRegistry(() => store.settings(), new HealthBoard()),
    prompts: {} as never,
    sessions: { status: () => ({}), notify: () => {}, delivery: async () => 'injected' } as never,
    settings: {} as never,
    engine: { stopTicket: () => ({} as never), retryTicket: () => ({} as never), reevaluate: () => true, unsubscribe: () => true, dismiss: () => ({} as never) },
    executor: { activeCount: () => 0 },
    effects: { blocked: () => [], blockedPage: () => [], blockedCount: () => 0, rearm: () => ({ rearmed: false }) },
    health: {},
    machine: {
      stateDir: '/tmp/test',
      promptMaxChars: { get: () => 100000 } as never,
      admissionContextMaxPages: { get: () => 10 } as never,
      admissionContextTimeoutMs: { get: () => 15000 } as never,
    },
    masterId: 'master-1',
    ready: Promise.resolve(),
    deployment: testDeployment(),
    configured: () => true,
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    ticketEnvironment: () => [],
    checkSetup: () => {},
    requestPass: () => {},
    models: async () => ({ providers: [], groups: [], models: [] }) as never,
    ...overrides,
  }
  const dispose = registerHttp(ctx as never, host)
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    let status = 0
    let text = ''
    const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body))]
    const merged = Object.fromEntries(Object.entries({ host: '127.0.0.1:3099', 'x-orchestrator-request': '1', ...headers }).filter(([, v]) => v !== undefined))
    const emitter = new EventEmitter()
    const req = Object.assign(emitter, {
      method,
      url: `/orchestrator/api/${path}`,
      headers: merged,
      complete: true,
      async *[Symbol.asyncIterator]() { yield* chunks },
    })
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead: (code: number) => { status = code },
      end: (data = '') => { text = String(data); res.writableEnded = true },
    })
    await handler(req, res)
    return { status, body: text ? JSON.parse(text) : null }
  }
  return { call, dispose }
}

describe('Workstream 1: SQLite pushed-down pagination, FTS5 trigram search & retention pruning', () => {
  it('pages ended tickets and threads in SQLite without scanning the whole table in JS', () => {
    const { store } = tempStore()
    store.tickets.save(sampleTicket('open-1', 'Open Ticket', '2026-12-01T12:00:00.000Z'))
    store.tickets.save(sampleTicket('end-1', 'Ended First', '2026-12-01T08:00:00.000Z', {
      ended: { at: '2026-12-01T08:00:00.000Z', by: 'executor', outcome: 'completed' },
    }))
    store.tickets.save(sampleTicket('end-2', 'Ended Latest', '2026-12-01T10:00:00.000Z', {
      ended: { at: '2026-12-01T10:00:00.000Z', by: 'human', outcome: 'stopped' },
    }))

    const p1 = store.read.endedTicketsPage(0, 1)
    expect(p1.total).toBe(2)
    expect(p1.items.map(t => t.id)).toEqual(['end-2'])
    const p2 = store.read.endedTicketsPage(1, 1)
    expect(p2.total).toBe(2)
    expect(p2.items.map(t => t.id)).toEqual(['end-1'])

    const registry = new SourceRegistry(() => store.settings(), new HealthBoard())
    const viewPage = ticketList({ store, sources: registry, links: () => ({ url: '', label: { zh: '', en: '' } }) }, 'ended', 0, 1)
    expect(viewPage.total).toBe(2)
    expect(viewPage.next_offset).toBe(1)
    expect(viewPage.items.map(t => t.id)).toEqual(['end-2'])

    store.threads.save(sampleThread('10', '2026-12-01T07:00:00.000Z'))
    store.threads.save(sampleThread('11', '2026-12-01T11:00:00.000Z'))
    const allThreads = store.read.threadsPage({}, 0, 1)
    expect(allThreads.total).toBe(2)
    expect(allThreads.items.map(t => t.key)).toEqual(['github:11'])
    const sinceThreads = store.read.threadsPage({ since: '2026-12-01T09:00:00.000Z' }, 0, 10)
    expect(sinceThreads.total).toBe(1)
    expect(sinceThreads.items.map(t => t.key)).toEqual(['github:11'])
    const thView = threadList({ store, sources: registry, links: () => ({ url: '', label: { zh: '', en: '' } }) }, 'all', 1, 1)
    expect(thView.total).toBe(2)
    expect(thView.items.map(t => t.key)).toEqual(['github:10'])
  })

  it('indexes triggers/tickets via FTS5 trigram and keeps <3 char fallback + EXPLAIN QUERY PLAN fast', () => {
    const { store } = tempStore()
    store.triggers.save(sampleTrigger('t1', 'Investigate memory leak in FTS5 tokenizer 修复中文检索', '2026-12-01T10:00:00.000Z', '5', 'https://github.com/acme/repo/issues/5'))
    store.triggers.save(sampleTrigger('t2', 'Minor typo xy', '2026-12-01T11:00:00.000Z', '6'))
    store.tickets.save(sampleTicket('tk1', 'Fix FTS5 中文搜索 latency', '2026-12-01T10:30:00.000Z'))
    store.triggers.saveDisposition('t2', { handbacks: [], acked: [], fanout: [], filtered: { code: 'not_a_member' }, at: '2026-12-01T11:00:00.000Z' })

    // >=3 char ASCII & CJK trigram searches
    expect(store.read.search('trigram').map(t => t.id)).toEqual([])
    expect(store.read.search('tokenizer').map(t => t.id)).toEqual(['t1'])
    expect(store.read.search('修复中文').map(t => t.id)).toEqual(['t1'])
    expect(store.read.search('issues/5').map(t => t.id)).toEqual(['t1'])
    expect(store.read.searchTicketsByTitle('中文搜索').map(t => t.id)).toEqual(['tk1'])
    // <3 char LIKE fallback
    expect(store.read.search('xy').map(t => t.id)).toEqual(['t2'])
    expect(store.read.search('msg-t1').map(t => t.id)).toEqual(['t1'])
    // Indexed filtered disposition scan
    expect(store.read.triggers({ filtered: true }).items.map(t => t.id)).toEqual(['t2'])

    const plan = store.db.prepare('EXPLAIN QUERY PLAN SELECT id FROM trigger_fts WHERE trigger_fts MATCH ?').all('"tokenizer"')
      .map(r => String(r.detail))
    expect(plan.join(' ')).toContain('VIRTUAL TABLE')

    const registry = new SourceRegistry(() => store.settings(), new HealthBoard())
    const found = search({ store, sources: registry, links: () => ({ url: '', label: { zh: '', en: '' } }) }, 'FTS5', { entries: () => ([] as [string, string][]).values() })
    expect(found.tickets.map(t => t.id)).toEqual(['tk1'])
    expect(found.items.map(t => t.id)).toEqual(['t1'])
  })

  it('Store.prune removes old ended records and dead human subscriptions while preserving live/pending/protected state', () => {
    const { store } = tempStore()
    const now = Date.parse('2026-12-01T00:00:00.000Z')
    const oldAt = '2026-10-01T00:00:00.000Z' // 61 days old
    const recentAt = '2026-11-20T00:00:00.000Z' // 11 days old

    // Old prunable closed ticket + its trigger + thread + decision + delivered_message
    store.triggers.save(sampleTrigger('trig-old-done', 'old closed', oldAt, '100'))
    store.triggers.saveDisposition('trig-old-done', { fanout: ['old-done'], acked: [], handbacks: [], at: oldAt })
    store.threads.save(sampleThread('100', oldAt, ['old-done']))
    store.tickets.save(sampleTicket('old-done', 'Old Done', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      origin: { triggerId: 'trig-old-done', triggerIds: ['trig-old-done'] },
    }))
    store.decisions.save({ id: 'dec-old-done', evalId: 'ev-1', policyVersion: 'v1', strength: 'explicit', threadKey: 'github:100', triggerIds: ['trig-old-done'], kind: 'accept', at: oldAt, reason: [] })
    store.delivered.record('worker-old-done', 'm-old')

    // Old human-stopped ticket still subscribed on an active thread -> subscription must be pruned!
    store.tickets.save(sampleTicket('human-stopped', 'Human Stopped', oldAt, {
      ended: { at: oldAt, by: 'human', outcome: 'stopped' },
    }))
    store.threads.save(sampleThread('200', recentAt, ['human-stopped', 'open-kept']))

    // Old trigger referenced by a STILL OPEN ticket -> must NOT be pruned!
    store.triggers.save(sampleTrigger('trig-open-origin', 'important old bug', oldAt, '200'))
    store.tickets.save(sampleTicket('open-kept', 'Open Kept', recentAt, {
      origin: { triggerId: 'trig-open-origin', triggerIds: ['trig-open-origin'] },
    }))

    // Old ended ticket that still has a pending outbox reply -> must NOT be pruned!
    store.triggers.save(sampleTrigger('trig-pending-outbox', 'waiting reply', oldAt, '300'))
    store.threads.save(sampleThread('300', oldAt, ['old-pending-reply']))
    store.tickets.save(sampleTicket('old-pending-reply', 'Pending Outbox', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      origin: { triggerId: 'trig-pending-outbox', triggerIds: ['trig-pending-outbox'] },
    }))
    store.receipts.add({
      id: 'out-1', kind: 'reply', ticketId: 'old-pending-reply',
      channel: { source: 'github', thread: 'github:300', address: { number: '300' } }, text: 'hi',
    })

    const beforeStats = store.stats()
    expect(beforeStats.bytes).toBeGreaterThan(0)
    expect(beforeStats.counts.ticket).toBe(4)

    const dry = store.prune({ olderThanDays: 30, now, dryRun: true })
    expect(dry.dryRun).toBe(true)
    expect(dry.deleted.tickets).toBe(2) // old-done and human-stopped (neither open nor pending outbox)
    expect(dry.deleted.prunedSubscriptions).toBe(1)
    expect(store.stats().counts.ticket).toBe(4) // unchanged in dryRun

    const real = store.prune({ olderThanDays: 30, now, dryRun: false })
    expect(real.deleted.tickets).toBe(2)
    expect(real.deleted.threads).toBe(1) // github:100
    expect(real.deleted.triggers).toBe(1) // trig-old-done
    expect(real.deleted.decisions).toBe(1) // dec-old-done
    expect(real.deleted.deliveredMessages).toBe(1)
    expect(store.tickets.get('old-done')).toBeUndefined()
    expect(store.tickets.get('open-kept')).toBeDefined()
    expect(store.tickets.get('old-pending-reply')).toBeDefined()
    expect(store.triggers.get('trig-open-origin')).toBeDefined()
    expect(store.triggers.get('trig-pending-outbox')).toBeDefined()
    expect(store.threads.get('github:200')?.subscriptions).toEqual(['open-kept'])
  })
})

describe('Workstream 2: Bounded polling concurrency & immediate slot wakeup', () => {
  it('pollThreads runs concurrently up to limit and halts new work on fatal error', async () => {
    const { store } = tempStore()
    const recent = new Date().toISOString()
    for (let i = 1; i <= 6; i++) store.threads.save(sampleThread(String(i), recent, ['t-open']))
    store.tickets.save(sampleTicket('t-open', 'Open', recent))

    let active = 0
    let maxActive = 0
    const started: string[] = []
    const ctx = {
      threads: {
        subscribed: (source: string) => store.read.subscribedThreads(source),
        patch: (k: string, p: Record<string, unknown>) => store.threads.patchMeta(k, p),
      },
      tickets: { get: (id: string) => store.tickets.get(id) },
    } as unknown as SourceContext

    await pollThreads(ctx, 'github', () => false, async thread => {
      started.push(thread.ref.id)
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(r => setTimeout(r, 25))
      active--
    }, () => false, () => false, 3)

    expect(started).toHaveLength(6)
    expect(maxActive).toBeGreaterThan(1)
    expect(maxActive).toBeLessThanOrEqual(3)

    const haltStarted: string[] = []
    await expect(pollThreads(ctx, 'github', () => false, async thread => {
      haltStarted.push(thread.ref.id)
      if (thread.ref.id === '1') throw Object.assign(new Error('rate limited'), { stopAll: true })
      await new Promise(r => setTimeout(r, 20))
    }, () => false, err => Boolean((err as { stopAll?: boolean }).stopAll), 2)).rejects.toThrow('rate limited')
    expect(haltStarted.length).toBeLessThan(6)
  })

  it('pollTicketPulls fetches PRs concurrently within bound', async () => {
    const { store } = tempStore()
    const recent = new Date().toISOString()
    for (let i = 1; i <= 5; i++) {
      store.tickets.save(sampleTicket(`tk-${i}`, `PR ${i}`, recent, {
        follows: [{ thread: `github:${i}`, own: true }],
      }))
    }
    let active = 0
    let maxActive = 0
    const apiMock = vi.fn(async (schemaOrPath: unknown, maybePath?: string) => {
      const path = typeof schemaOrPath === 'string' ? schemaOrPath : String(maybePath)
      if (path.startsWith('pulls/')) {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise(r => setTimeout(r, 25))
        active--
        const num = Number(path.split('/')[1])
        return {
          number: num, state: 'closed', merged: false, merged_at: null, closed_at: recent,
          title: `PR ${num}`, body: '', html_url: `https://github.com/acme/repo/pull/${num}`,
          user: { login: 'alice', type: 'User' }, head: { ref: `feat-${num}`, sha: 'abc' },
        }
      }
      return {}
    })
    const ctx = {
      tickets: { open: () => store.tickets.open(), close: () => {}, follow: () => {} },
      threads: { patch: () => {} },
      deployment: testDeployment(),
      commands: { withSignal: () => ({ api: apiMock }) },
      config: () => ({}),
    } as unknown as SourceContext
    await pollTicketPulls(ctx, new AbortController().signal)
    expect(maxActive).toBeGreaterThan(1)
    expect(maxActive).toBeLessThanOrEqual(4)
  })

  it('Effects.wake wakes capacity-deferred (attempts=0) rows without shortening failure backoffs (attempts>0)', () => {
    const { store } = tempStore()
    let now = 1_000_000
    const effects = new Effects(store, new HealthBoard(), () => now)
    effects.enqueue('launch', 'cap-wait', { ticketId: 't1', assignmentId: 'a1' })
    effects.enqueue('launch', 'fail-backoff', { ticketId: 't2', assignmentId: 'a2' })
    store.db.prepare("UPDATE effect SET due = ?, attempts = 0 WHERE key = 'cap-wait'").run(now + 60_000)
    store.db.prepare("UPDATE effect SET due = ?, attempts = 2, error = 'transient' WHERE key = 'fail-backoff'").run(now + 60_000)

    effects.handle('launch', async () => { throw new Later('wait') })
    effects.start()
    effects.wake(['launch'])

    const capRow = store.db.prepare("SELECT due, attempts FROM effect WHERE key = 'cap-wait'").get() as { due: number; attempts: number }
    const failRow = store.db.prepare("SELECT due, attempts FROM effect WHERE key = 'fail-backoff'").get() as { due: number; attempts: number }
    expect(capRow.due).toBe(now)
    expect(failRow.due).toBe(now + 60_000)
  })
})

describe('Workstream 3: EventBus SSE streaming & HMAC GitHub webhook intake', () => {
  it('EventBus enforces 32-client cap, replays via Last-Event-ID, and HTTP SSE route streams and cleans up', async () => {
    const { store } = tempStore()
    const bus = new EventBus(50, 32)
    const e1 = bus.publish('domain', 'ticket.created', { ticketId: 't1' })
    const e2 = bus.publish('domain', 'ticket.ended', { ticketId: 't1' })
    const replayed: number[] = []
    const unsub = bus.subscribe(ev => { replayed.push(ev.id) }, { lastEventId: e1.id })
    expect(unsub).toBeDefined()
    expect(replayed).toEqual([e2.id])
    unsub!()

    // 32-client limit
    const unsubs: Array<() => void> = []
    for (let i = 0; i < 32; i++) unsubs.push(bus.subscribe(() => {})!)
    expect(bus.subscribe(() => {})).toBeUndefined()
    for (const u of unsubs) u()

    // Real HTTP server SSE test
    const controller = new AbortController()
    let registered: ((req: unknown, res: unknown) => Promise<void>) | undefined
    const streamFinished = Promise.withResolvers<void>()
    const server = createServer((req, res) => {
      const handling = registered?.(req, res)
      if (req.headers['x-orchestrator-request'] === '1') void handling?.then(streamFinished.resolve, streamFinished.reject)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const ctx = { webServer: { host: '127.0.0.1', port, register: (r: { handler: typeof registered }) => { registered = r.handler; return () => {} } } }
    const disposeHttp = registerHttp(ctx as never, {
      store,
      sourceLinks: { entries: () => ([] as [string, string][]).values() },
      sources: new SourceRegistry(() => store.settings(), new HealthBoard()),
      prompts: {} as never,
      sessions: {} as never,
      settings: {} as never,
      engine: {} as never,
      executor: { activeCount: () => 0 },
      effects: { blocked: () => [], blockedPage: () => [], blockedCount: () => 0, rearm: () => ({ rearmed: false }) },
      health: {},
      machine: { stateDir: '/tmp', promptMaxChars: { get: () => 1 } as never, admissionContextMaxPages: { get: () => 1 } as never, admissionContextTimeoutMs: { get: () => 1 } as never },
      masterId: 'm1',
      ready: Promise.resolve(),
      deployment: testDeployment(),
      configured: () => true,
      links: () => () => ({ url: '', label: { zh: '', en: '' } }),
      ticketEnvironment: () => [],
      checkSetup: () => {},
      requestPass: () => {},
      models: async () => ({}) as never,
      events: bus,
    })

    try {
      const forbidden = await fetch(`http://127.0.0.1:${port}/orchestrator/api/events`, {
        headers: { host: `127.0.0.1:${port}` },
      })
      expect(forbidden.status).toBe(403)

      const res = await fetch(`http://127.0.0.1:${port}/orchestrator/api/events?since=${e1.id}`, {
        headers: { 'x-orchestrator-request': '1' },
        signal: controller.signal,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let collected = ''
      const readUntil = async (needle: string) => {
        while (!collected.includes(needle)) {
          const { value, done } = await reader.read()
          if (done) break
          collected += decoder.decode(value, { stream: true })
        }
      }
      await readUntil('event: ready')
      expect(collected).toContain(`id: ${e2.id}`)
      bus.publish('budget', 'warning', { tokens: 900 })
      await readUntil('event: budget')
      controller.abort()
      await reader.cancel().catch(() => {})
      // Client cancellation resolves locally before the server necessarily observes the socket close.
      // Await the real handler's cleanup, within the unchanged test timeout, rather than a wall-clock guess.
      await streamFinished.promise
      expect(bus.clientCount()).toBe(0)
    } finally {
      disposeHttp()
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('GithubWebhookIntake enforces HMAC-SHA256, deduplicates deliveries, and matches polling Trigger IDs', async () => {
    const { store } = tempStore()
    let secret: string | undefined
    const received: Trigger[] = []
    const closed: Array<{ id: string; outcome: string }> = []
    const intake = new GithubWebhookIntake({
      secret: () => secret,
      repository: () => 'acme/widgets',
      login: () => 'bot',
      receive: trigger => { received.push(trigger); return 'stored' },
      threadClosed: (ref, outcome) => { closed.push({ id: ref.id, outcome }) },
    })

    const { call, dispose } = makeFakeHttpCaller(store, {
      githubWebhook: (headers, raw) => intake.handle(headers, raw),
    })

    const issuePayload = {
      action: 'opened',
      repository: { full_name: 'acme/widgets' },
      issue: {
        id: 1042, number: 42, title: 'Need webhook support', body: '@bot please help', state: 'open',
        created_at: '2026-12-01T10:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42',
        user: { login: 'alice', type: 'User' },
      },
    }
    const rawIssue = Buffer.from(JSON.stringify(issuePayload))
    const sign = (buf: Buffer, sec: string) => 'sha256=' + createHmac('sha256', sec).update(buf).digest('hex')

    // Fail closed without secret
    expect(await call('POST', 'webhooks/github', rawIssue, { 'x-github-event': 'issues' })).toMatchObject({ status: 404 })

    secret = 'top-secret-key'
    // Bad signature
    expect(await call('POST', 'webhooks/github', rawIssue, { 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) })).toMatchObject({ status: 401 })
    expect(verifyGithubSignature(rawIssue, sign(rawIssue, secret), secret)).toBe(true)

    // Valid ping
    const pingRaw = Buffer.from('{"zen":"keep"}')
    expect(await call('POST', 'webhooks/github', pingRaw, {
      'x-github-event': 'ping', 'x-github-delivery': 'del-ping', 'x-hub-signature-256': sign(pingRaw, secret),
    })).toEqual({ status: 200, body: { ok: true, pong: true } })

    // Valid issue opened -> same Trigger ID as polling issueTrigger
    expect(await call('POST', 'webhooks/github', rawIssue, {
      'x-github-event': 'issues', 'x-github-delivery': 'del-1', 'x-hub-signature-256': sign(rawIssue, secret),
    })).toEqual({ status: 200, body: { accepted: true, event: 'issues', result: 'stored' } })
    expect(received[0]!.id).toBe(issueTrigger(issuePayload.issue, 'bot').id)

    // Duplicate delivery ID -> ignored idempotently
    expect(await call('POST', 'webhooks/github', rawIssue, {
      'x-github-event': 'issues', 'x-github-delivery': 'del-1', 'x-hub-signature-256': sign(rawIssue, secret),
    })).toEqual({ status: 200, body: { accepted: true, duplicate: true } })
    expect(received).toHaveLength(1)

    // PR merged -> threadClosed + commentTrigger parity check
    const prCloseRaw = Buffer.from(JSON.stringify({
      action: 'closed', repository: { full_name: 'acme/widgets' },
      pull_request: { number: 77, merged: true, merged_at: '2026-12-01T12:00:00Z', html_url: 'https://github.com/acme/widgets/pull/77', user: { login: 'alice' } },
    }))
    expect(await call('POST', 'webhooks/github', prCloseRaw, {
      'x-github-event': 'pull_request', 'x-github-delivery': 'del-2', 'x-hub-signature-256': sign(prCloseRaw, secret),
    })).toEqual({ status: 200, body: { accepted: true, event: 'pull_request', closed: true } })
    expect(closed).toEqual([{ id: '77', outcome: 'merged' }])

    const commentPayload = {
      action: 'created',
      repository: { full_name: 'acme/widgets' },
      issue: { number: 42, html_url: 'https://github.com/acme/widgets/issues/42' },
      comment: { id: 9001, body: 'Looks good', created_at: '2026-12-01T11:00:00Z', html_url: 'https://github.com/acme/widgets/issues/42#issuecomment-9001', user: { login: 'bob', type: 'User' } },
    }
    const rawComment = Buffer.from(JSON.stringify(commentPayload))
    await call('POST', 'webhooks/github', rawComment, {
      'x-github-event': 'issue_comment', 'x-github-delivery': 'del-3', 'x-hub-signature-256': sign(rawComment, secret),
    })
    expect(received[1]!.id).toBe(commentTrigger(commentPayload.comment, { number: 42, isPr: false, url: commentPayload.issue.html_url }, 'conversation', 'bot').id)

    const pullOpen = pullTrigger({
      number: 78, title: 'PR', body: '', user: { login: 'alice', type: 'User' },
      created_at: '2026-12-01T11:30:00Z', html_url: 'https://github.com/acme/widgets/pull/78',
    }, 'bot')
    expect(pullOpen.id).toBe(key('github-issue', '78'))
    dispose()
  })
})

describe('Workstream 4: Persistent BudgetGuard spend & token enforcement', () => {
  it('persists token/cost usage across Store reopen and blocks DshExecutor + MasterAssessor when exceeded', async () => {
    const { path, store } = tempStore()
    let settings = SettingsSchema.parse({
      executor: { dailyTokenLimit: 1000, dailyCostUsdLimit: 1.5, perTicketTokenLimit: 500 },
    })
    const health = new HealthBoard().claim('budget', { state: 'ready', detail: 'Within budget' })
    const alerts: boolean[] = []
    const budget = new BudgetGuard(store, () => settings, health, s => alerts.push(s.exceeded))
    const fixedNow = Date.parse('2026-12-01T15:00:00.000Z')

    budget.record({ sessionId: 'worker-tk1', component: 'worker', usage: { inputCacheMiss: 300, output: 150 }, costUsd: 0.4 }, fixedNow)
    expect(budget.check('tk1', fixedNow).allowed).toBe(true)
    // Exceed perTicketTokenLimit (450 + 100 = 550 >= 500)
    budget.record({ sessionId: 'worker-tk1', component: 'worker', usage: { inputCacheMiss: 50, output: 50 }, costUsd: 0.1 }, fixedNow)
    expect(budget.check('tk1', fixedNow)).toMatchObject({ allowed: false, reason: 'ticket_tokens' })
    expect(budget.check('tk2', fixedNow).allowed).toBe(true)

    // Reopen Store on same SQLite path and confirm persistence
    store.close()
    const reopened = new Store(path, () => {})
    stores.push(reopened)
    const budget2 = new BudgetGuard(reopened, () => settings, health)
    expect(budget2.check('tk1', fixedNow)).toMatchObject({ allowed: false, reason: 'ticket_tokens' })
    expect(budget2.summary(fixedNow).today.tokens).toBe(550)
    expect(budget2.summary(fixedNow).topTickets[0]).toMatchObject({ ticketId: 'tk1', tokens: 550 })

    // Trigger daily limit on coordinator
    budget2.record({ sessionId: 'master-1', component: 'coordinator', usage: { inputCacheMiss: 500, output: 0 }, costUsd: 0.2 }, fixedNow)
    expect(budget2.check('tk2', fixedNow)).toMatchObject({ allowed: false, reason: 'daily_tokens' })
    expect(health.get()?.state).toBe('error')

    // DshExecutor launchQueued throws Later when budgetAllowed rejects
    const executor = new DshExecutor({
      context: new Context(),
      engine: {} as never,
      store: reopened,
      effects: { enqueue: () => {}, handle: () => {} },
      health: new HealthBoard().claim('worker'),
      machine: { stateDir: '/tmp' },
      lifetime: new AbortController().signal,
      sessions: {} as never,
      closing: () => false,
      paused: () => false,
      budgetAllowed: tid => budget2.check(tid, fixedNow),
      authorized: () => true,
      environment: () => [],
      sourceLink: async () => ({}),
      repository: () => 'acme/widgets',
      repliedTo: () => undefined,
    })
    reopened.tickets.save(sampleTicket('tk2', 'Blocked by budget', '2026-12-01T15:00:00.000Z', {
      assignments: [{ id: 'a-tk2', state: 'pending', createdAt: '2026-12-01T15:00:00.000Z' }],
    }))
    await expect((executor as unknown as { launchQueued: (p: { ticketId: string; assignmentId: string }) => Promise<void> })
      .launchQueued({ ticketId: 'tk2', assignmentId: 'a-tk2' })).rejects.toThrow(Later)

    // MasterAssessor limit() drops to 0 when over budget
    let assessmentLimit: (() => number) | undefined
    new MasterAssessor({
      engine: { candidate: () => undefined, candidateDelivered: () => {}, decide: () => ({} as never) },
      commands: {} as never,
      deployment: testDeployment(),
      effects: {
        enqueue: () => {},
        handle: (_k, _run, opts) => { assessmentLimit = opts?.limit },
      },
      settings: () => settings,
      paused: () => false,
      budgetAllowed: () => budget2.check(undefined, fixedNow).allowed,
      threadContext: () => undefined,
      deliver: async () => {},
      candidateCard: async () => ({}),
    })
    expect(assessmentLimit?.()).toBe(0)
    expect(alerts).toContain(true)
  })
})

describe('Workstream 5: Bulk operator APIs, retention API, redacted diagnostics export & budget route', () => {
  it('supports effects/rearm-all, decisions/dismiss-all, store/prune, GET diagnostics/export, and GET budget', async () => {
    const { store } = tempStore()
    const now = Date.now()
    const effects = new Effects(store, new HealthBoard(), () => now)
    effects.enqueue('launch', 'l1', { ticketId: 't1', assignmentId: 'a1' })
    effects.enqueue('reply', 'r-unk', {})
    effects.enqueue('reply', 'r-inflight', {})
    store.db.prepare("UPDATE effect SET attempts = 3, error = 'blocked:transient: secret-token-XYZ' WHERE key = 'l1'").run()
    store.db.prepare("UPDATE effect SET attempts = 1, error = ? WHERE key = 'r-unk'").run(`blocked:unknown_outcome: fail ${ATTEMPT_UNKNOWN}`)
    store.db.prepare("UPDATE effect SET attempts = 1, error = ? WHERE key = 'r-inflight'").run(`blocked:transient: x ${ATTEMPT_STARTED}`)

    const recentAt = new Date(now - 3600_000).toISOString()
    const oldAt = new Date(now - 60 * 86_400_000).toISOString()
    store.decisions.save({ id: 'd1', evalId: 'e1', policyVersion: 'v1', strength: 'inferred', threadKey: 'github:1', triggerIds: [], kind: 'unavailable', at: recentAt, reason: [] })
    store.decisions.save({ id: 'd2', evalId: 'e2', policyVersion: 'v1', strength: 'inferred', threadKey: 'github:2', triggerIds: [], kind: 'unavailable', at: oldAt, reason: [] })
    store.tickets.save(sampleTicket('old-end', 'Old Ended', oldAt, { ended: { at: oldAt, by: 'executor', outcome: 'completed' } }))

    const settings = SettingsSchema.parse({ executor: { dailyTokenLimit: 5000 } })
    const budget = new BudgetGuard(store, () => settings)
    budget.record({ sessionId: 'worker-t9', component: 'worker', usage: { inputCacheMiss: 100, output: 50 }, costUsd: 0.05 }, now)

    const { call, dispose } = makeFakeHttpCaller(store, { effects, budget })
    try {
      // Rearm-all skips unknown & in-flight by default
      expect(await call('POST', 'effects/rearm-all', { kind: 'reply' })).toEqual({
        status: 200,
        body: { rearmed: 0, skippedUnknown: 1, skippedInFlight: 1 },
      })
      expect(await call('POST', 'effects/rearm-all', { class: 'transient' })).toEqual({
        status: 200,
        body: { rearmed: 1, skippedUnknown: 0, skippedInFlight: 1 },
      })
      expect(await call('POST', 'effects/rearm-all', { kind: 'reply', acknowledgeUnknownOutcome: true })).toEqual({
        status: 200,
        body: { rearmed: 1, skippedUnknown: 0, skippedInFlight: 1 },
      })

      // Dismiss-all 24h leaves old decision alone
      expect(await call('POST', 'decisions/dismiss-all', { window: '24h' })).toEqual({ status: 200, body: { dismissed: 1 } })
      expect(store.decisions.get('d1')?.dismissed).toBeDefined()
      expect(store.decisions.get('d2')?.dismissed).toBeUndefined()

      // Store prune dryRun + real
      const dry = await call('POST', 'store/prune', { olderThanDays: 30, dryRun: true })
      expect(dry.status).toBe(200)
      expect(dry.body.deleted.tickets).toBe(1)
      const pruned = await call('POST', 'store/prune', { olderThanDays: 30, dryRun: false })
      expect(pruned.status).toBe(200)
      expect(pruned.body.deleted.tickets).toBe(1)
      expect(pruned.body.stats.counts.ticket).toBe(0)

      // Redacted diagnostics export
      const diag = await call('GET', 'diagnostics/export')
      expect(diag.status).toBe(200)
      expect(JSON.stringify(diag.body)).not.toContain('secret-token-XYZ')
      expect(diag.body.budget.today.tokens).toBe(150)

      // Budget endpoint
      const budgetRes = await call('GET', 'budget')
      expect(budgetRes.status).toBe(200)
      expect(budgetRes.body.today.tokens).toBe(150)
      expect(budgetRes.body.limits.dailyTokenLimit).toBe(5000)
    } finally {
      dispose()
    }
  })
})
