/** Comprehensive backend tests for Next-Wave defects (B1-B5), hot-path efficiencies (E1-E3), and capabilities (C1-C4). */
import { execFileSync } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BudgetGuard } from '../src/app/budget.ts'
import { TextCache } from '../src/app/cache.ts'
import { ATTEMPT_UNKNOWN, Effects } from '../src/app/effects.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { readResource, type MainResourceHost } from '../src/app/resources.ts'
import { Store } from '../src/app/store.ts'
import type { Thread, ThreadRef, Ticket, Trigger } from '../src/core/index.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import { writePreparation } from '../src/executor/workspace.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { FeishuWebhookIntake, verifyFeishuSignature, verifyFeishuToken } from '../src/sources/feishu-webhook.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { GithubWebhookIntake } from '../src/sources/github-webhook.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

const dirs: string[] = []
const stores: Store[] = []

afterEach(() => {
  for (const s of stores.splice(0)) { try { s.close() } catch { /* already closed */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'next-wave-'))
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

const sampleThread = (source: string, id: string, lastAt: string, subs: string[] = [], meta: Record<string, unknown> = {}): Thread => ({
  key: `${source}:${id}`,
  ref: { source, id },
  subscriptions: subs,
  correlated: [],
  pending: [],
  createdAt: lastAt,
  lastAt,
  meta,
})

function makeHttpCaller(store: Store, dir: string, overrides: Partial<HttpHost> = {}) {
  let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3099, register: (route: { handler: typeof handler }) => { handler = route.handler; return () => {} } } }
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(feishuKind)
  const host: HttpHost = {
    store,
    sourceLinks: { entries: () => ([] as [string, string][]).values() },
    sources,
    prompts: {} as never,
    sessions: { status: () => ({}), notify: () => {}, delivery: async () => 'injected' } as never,
    settings: {} as never,
    engine: { stopTicket: () => ({} as never), retryTicket: () => ({} as never), reevaluate: () => true, unsubscribe: () => true, dismiss: () => ({} as never) },
    executor: { activeCount: () => 0 },
    effects: { blocked: () => [], blockedPage: () => [], blockedCount: () => 0, rearm: () => ({ rearmed: false }) },
    health: {},
    machine: {
      stateDir: dir,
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
    return { status, body: text ? JSON.parse(text) : null, text }
  }
  return { call, dispose, sources }
}

describe('B1: Prompts.history() survives missing or pruned KV revisions', () => {
  it('lists persisted revisions in descending order and paginates cleanly when intermediate revisions are missing', () => {
    const { store } = tempStore()
    const prompts = new Prompts(store, () => 100_000, () => [], () => false)
    const base = defaultPrompts()
    prompts.save({ ...base, communication: 'v1' }, 0, 'panel')
    prompts.save({ ...base, communication: 'v2' }, 1, 'panel')
    prompts.save({ ...base, communication: 'v3' }, 2, 'panel')

    // Simulate pruned/missing historical KV revision 2
    store.delete(KV.prompts.version(2))

    const page1 = prompts.history(0, 2)
    expect(page1.revisions.map(r => r.revision)).toEqual([3, 1])
    expect(page1.next_offset).toBe(2)

    const page2 = prompts.history(2, 2)
    expect(page2.revisions.map(r => r.revision)).toEqual([0])
    expect(page2.next_offset).toBeNull()
  })
})

describe('B2: BudgetGuard health recovery & per-ticket telemetry', () => {
  it('resets health from error to ready on limit removal, limit increase, and UTC day rollover, and exposes ticketUsage', () => {
    const { store, dir } = tempStore()
    let settings = SettingsSchema.parse({ executor: { dailyTokenLimit: 500, dailyCostUsdLimit: 1.0 } })
    const health = new HealthBoard().claim('budget', { state: 'ready', detail: 'Within budget' })
    const budget = new BudgetGuard(store, () => settings, health)
    const day1 = Date.parse('2026-12-01T10:00:00.000Z')
    const day2 = Date.parse('2026-12-02T01:00:00.000Z')

    budget.record({ sessionId: 'worker-tk1', component: 'worker', usage: { inputCacheMiss: 400, output: 200 }, costUsd: 0.25 }, day1)
    expect(health.get()?.state).toBe('error')
    expect(budget.ticketUsage('tk1')).toEqual({ tokens: 600, costUsd: 0.25, calls: 1 })
    expect(budget.ticketUsage('tk-missing')).toBeUndefined()

    // 1. Raising limit + calling refreshHealth recovers to ready
    settings = SettingsSchema.parse({ executor: { dailyTokenLimit: 2000, dailyCostUsdLimit: 1.0 } })
    budget.refreshHealth(day1)
    expect(health.get()?.state).toBe('ready')

    // Exceed again
    settings = SettingsSchema.parse({ executor: { dailyTokenLimit: 500 } })
    budget.refreshHealth(day1)
    expect(health.get()?.state).toBe('error')

    // 2. UTC day rollover resets health via check() / refreshHealth()
    expect(budget.check('tk1', day2).allowed).toBe(true)
    expect(health.get()?.state).toBe('ready')

    // Exceed on day 2, then remove all limits and record a call (!hasLimits path)
    budget.record({ sessionId: 'worker-tk1', component: 'worker', usage: { inputCacheMiss: 600 }, costUsd: 0.1 }, day2)
    expect(health.get()?.state).toBe('error')
    settings = SettingsSchema.parse({ executor: { dailyTokenLimit: null, dailyCostUsdLimit: null, perTicketTokenLimit: null } })
    budget.record({ sessionId: 'worker-tk1', component: 'worker', usage: { inputCacheMiss: 10 }, costUsd: 0.01 }, day2)
    expect(health.get()?.state).toBe('ready')

    // Per-ticket usage surfaces on GET tickets/:id
    store.tickets.save(sampleTicket('tk1', 'Budget Telemetry Ticket', '2026-12-02T01:00:00.000Z'))
    const { call, dispose } = makeHttpCaller(store, dir, { budget })
    return call('GET', 'tickets/tk1').then(res => {
      expect(res.status).toBe(200)
      expect(res.body.usage).toEqual({ tokens: 1210, costUsd: expect.closeTo(0.36, 6), calls: 3 })
      dispose()
    })
  })
})

describe('B3: POST effects/:kind/rearm forwards acknowledgeExpiredWindow and reports expiredWindow', () => {
  it('surfaces expiredWindow on GET effects/blocked and forwards acknowledgeExpiredWindow on single-row rearm', async () => {
    const { store, dir } = tempStore()
    const effects = new Effects(store, new HealthBoard())
    const oldQueuedAt = new Date(Date.now() - 4_000_000).toISOString()
    store.receipts.add({
      id: 'reply-exp-1',
      channel: { source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } },
      text: 'hi',
      kind: 'reply',
      ticketId: 't1',
    })
    // Backdate queuedAt past Feishu's 1-hour idempotency window and mark providerContact
    store.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ?")
      .run(JSON.stringify({ queuedAt: oldQueuedAt, providerContact: true }), 'reply-exp-1')
    store.db.prepare("INSERT INTO effect (kind, key, value, seq, due, since, attempts, error) VALUES ('reply', ?, '{}', 1, 0, ?, 1, ?)")
      .run('reply-exp-1', oldQueuedAt, `blocked:unknown_outcome: expired ${ATTEMPT_UNKNOWN}`)

    const { call, dispose } = makeHttpCaller(store, dir, { effects })
    try {
      const blocked = await call('GET', 'effects/blocked')
      expect(blocked.status).toBe(200)
      expect(blocked.body.items[0]).toMatchObject({ kind: 'reply', key: 'reply-exp-1', attemptUnknown: true, expiredWindow: true })

      const rearm = await call('POST', 'effects/reply/rearm', {
        key: 'reply-exp-1',
        acknowledgeUnknownOutcome: true,
        acknowledgeExpiredWindow: true,
        expectedGeneration: blocked.body.items[0].generation,
      })
      expect(rearm.status).toBe(200)
      expect(rearm.body).toEqual({ rearmed: true })
      expect(store.receipts.get('reply-exp-1')?.unknownAcknowledged).toBe(true)
    } finally {
      dispose()
    }
  })
})

describe('B4: GithubWebhookIntake durable dedup, PR auto-binding, and CI triggers', () => {
  const sign = (buf: Buffer, secret: string) => 'sha256=' + createHmac('sha256', secret).update(buf).digest('hex')

  it('persists delivery IDs in SQLite KV across restarts, auto-binds bot PRs, and emits CI transition triggers', () => {
    const { store } = tempStore()
    const secret = 'gh-secret-123'
    const received: Trigger[] = []
    const bound: Array<{ ticketId: string; ref: ThreadRef; own?: boolean }> = []
    let passes = 0

    const openTicket = sampleTicket('tk-pr', 'Fix login', '2026-12-01T10:00:00Z', {
      execution: { name: 'fix-login-tk', directory: '/tmp/w/fix-login-tk', assignment: '' },
    })
    store.tickets.save(openTicket)

    const makeIntake = () => new GithubWebhookIntake({
      secret: () => secret,
      repository: () => 'acme/widgets',
      login: () => 'agent-bot',
      defaultBranch: () => 'main',
      receive: t => { received.push(t); return 'stored' },
      threadClosed: () => {},
      state: { get: k => store.get(k), set: (k, v) => { store.set(k, v) } },
      openTickets: () => store.tickets.open(),
      bindPullRequest: (ticketId, ref, own) => {
        bound.push({ ticketId, ref, own })
        const tk = store.tickets.get(ticketId)!
        store.tickets.save({ ...tk, follows: [...(tk.follows ?? []), { thread: `${ref.source}:${ref.id}`, own: !!own }] })
      },
      onAccepted: () => { passes++ },
    })

    const intake1 = makeIntake()
    const prOpened = Buffer.from(JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/widgets', default_branch: 'main' },
      pull_request: {
        number: 88, title: 'Fix login', state: 'open', html_url: 'https://github.com/acme/widgets/pull/88',
        user: { login: 'agent-bot', type: 'User' },
        head: { sha: 'aaaa1111', ref: 'agent/fix-login-tk', repo: { full_name: 'acme/widgets' } },
      },
    }))
    const res1 = intake1.handle({ 'x-github-event': 'pull_request', 'x-github-delivery': 'del-restart-1', 'x-hub-signature-256': sign(prOpened, secret) }, prOpened)
    expect(res1).toEqual({ status: 200, body: { accepted: true, event: 'pull_request', bound: 'tk-pr' } })
    expect(bound).toHaveLength(1)
    expect(bound[0]).toEqual({ ticketId: 'tk-pr', ref: { source: 'github', id: '88' }, own: true })

    // Simulate process restart with fresh GithubWebhookIntake instance sharing SQLite store
    const intake2 = makeIntake()
    const dup = intake2.handle({ 'x-github-event': 'pull_request', 'x-github-delivery': 'del-restart-1', 'x-hub-signature-256': sign(prOpened, secret) }, prOpened)
    expect(dup).toEqual({ status: 200, body: { accepted: true, duplicate: true } })
    expect(bound).toHaveLength(1)

    // synchronize leaves the authoritative polling snapshot untouched
    const prSync = Buffer.from(JSON.stringify({
      action: 'synchronize',
      repository: { full_name: 'acme/widgets', default_branch: 'main' },
      pull_request: {
        number: 88, title: 'Fix login', state: 'open', html_url: 'https://github.com/acme/widgets/pull/88',
        user: { login: 'agent-bot', type: 'User' },
        head: { sha: 'bbbb2222', ref: 'agent/fix-login-tk', repo: { full_name: 'acme/widgets' } },
      },
    }))
    expect(intake2.handle({ 'x-github-event': 'pull_request', 'x-github-delivery': 'del-sync', 'x-hub-signature-256': sign(prSync, secret) }, prSync).status).toBe(200)
    expect(store.get(KV.github.ci(88))).toBeUndefined()

    // check_suite completed (failure) -> synthesizes ciTrigger for PR #88 & wakes pass
    const csFail = Buffer.from(JSON.stringify({
      action: 'completed',
      repository: { full_name: 'acme/widgets', default_branch: 'main' },
      check_suite: {
        head_sha: 'bbbb2222', head_branch: 'agent/fix-login-tk', conclusion: 'failure',
        app: { name: 'GitHub Actions' }, pull_requests: [{ number: 88 }],
      },
    }))
    const passesBefore = passes
    const csRes = intake2.handle({ 'x-github-event': 'check_suite', 'x-github-delivery': 'del-cs-fail', 'x-hub-signature-256': sign(csFail, secret) }, csFail)
    expect(csRes).toMatchObject({ status: 200, body: { accepted: true, event: 'check_suite', ciTriggered: 1 } })
    expect(passes).toBe(passesBefore + 1)
    expect(received.at(-1)?.meta).toMatchObject({ ci: true, number: 88, isPr: true })

    // One successful workflow is a partial observation, not aggregate PR recovery
    const wfPass = Buffer.from(JSON.stringify({
      action: 'completed',
      repository: { full_name: 'acme/widgets', default_branch: 'main' },
      workflow_run: {
        name: 'CI', head_sha: 'cccc3333', head_branch: 'agent/fix-login-tk', conclusion: 'success',
        html_url: 'https://github.com/acme/widgets/actions/runs/1', pull_requests: [{ number: 88 }],
      },
    }))
    expect(intake2.handle({ 'x-github-event': 'workflow_run', 'x-github-delivery': 'del-wf-pass', 'x-hub-signature-256': sign(wfPass, secret) }, wfPass).body).toMatchObject({ ciTriggered: 1 })
    expect(received.at(-1)?.text).toContain('conclusion "success" for PR #88')
    expect(received.at(-1)?.text).toContain('not verified')

    // Default branch workflow_run failure -> recovery emits branchCiTrigger
    const mainFail = Buffer.from(JSON.stringify({
      action: 'completed',
      repository: { full_name: 'acme/widgets', default_branch: 'main' },
      workflow_run: {
        name: 'Build', head_sha: 'dddd4444', head_branch: 'main', conclusion: 'failure',
        html_url: 'https://github.com/acme/widgets/actions/runs/2', pull_requests: [],
      },
    }))
    expect(intake2.handle({ 'x-github-event': 'workflow_run', 'x-github-delivery': 'del-main-fail', 'x-hub-signature-256': sign(mainFail, secret) }, mainFail).body).toMatchObject({ ciTriggered: 1 })
    expect(received.at(-1)?.meta).toMatchObject({ ci: true, branch: 'main' })
  })
})

describe('B5 & E1-E3: Store prune KV cleanup, settings cache, stmt cache, and pushed-down reads', () => {
  it('Store.prune removes orphaned thread & worker KV keys and preserves live KV keys', () => {
    const { store } = tempStore()
    const now = Date.parse('2026-12-01T00:00:00.000Z')
    const oldAt = '2026-10-01T00:00:00.000Z'
    const recentAt = '2026-11-28T00:00:00.000Z'

    store.tickets.save(sampleTicket('tk-old', 'Old', oldAt, { ended: { at: oldAt, by: 'executor', outcome: 'completed' } }))
    store.tickets.save(sampleTicket('tk-live', 'Live', recentAt))
    store.threads.save(sampleThread('github', '10', oldAt))
    store.threads.save(sampleThread('feishu', 'oc_1:om_old', oldAt))
    store.threads.save(sampleThread('github', '20', recentAt, ['tk-live']))

    store.set(KV.github.cursor(10), oldAt)
    store.set(KV.github.ci(10), { fingerprint: 'f', revision: 1 })
    store.set(KV.feishu.seen('feishu:oc_1:om_old'), ['om_old'])
    store.set(KV.feishu.initialized('feishu:oc_1:om_old'), true)
    store.set(KV.sessions.prompts('worker-tk-old'), [1])
    store.set(KV.sessions.worker('worker-tk-old'), 'tk-old')

    // Live keys that must survive
    store.set(KV.github.cursor(20), recentAt)
    store.set(KV.sessions.prompts('worker-tk-live'), [1])

    const dry = store.prune({ olderThanDays: 30, now, dryRun: true })
    expect(dry.deleted.kvKeys).toBe(6)
    expect(store.get(KV.github.cursor(10))).toBe(oldAt)

    const applied = store.prune({ olderThanDays: 30, now, dryRun: false })
    expect(applied.deleted.kvKeys).toBe(6)
    expect(store.get(KV.github.cursor(10))).toBeUndefined()
    expect(store.get(KV.github.ci(10))).toBeUndefined()
    expect(store.get(KV.feishu.seen('feishu:oc_1:om_old'))).toBeUndefined()
    expect(store.get(KV.feishu.initialized('feishu:oc_1:om_old'))).toBeUndefined()
    expect(store.get(KV.sessions.prompts('worker-tk-old'))).toBeUndefined()
    expect(store.get(KV.sessions.worker('worker-tk-old'))).toBeUndefined()
    // Live keys remain intact
    expect(store.get(KV.github.cursor(20))).toBe(recentAt)
    expect(store.get(KV.sessions.prompts('worker-tk-live'))).toEqual([1])
  })

  it('Store.settings() cache returns isolated clones, skips redundant parses, and invalidates on rollback', () => {
    const { store } = tempStore()
    const parseSpy = vi.spyOn(SettingsSchema, 'parse')
    const s1 = store.settings()
    expect(parseSpy).toHaveBeenCalledTimes(1)
    // Mutating returned object must NOT corrupt cached state
    s1.executor.maxWorkers = 99
    const s2 = store.settings()
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(s2.executor.maxWorkers).toBe(3)

    // Rollback inside atomic invalidates cache properly
    expect(() => store.atomic(() => {
      store.saveSettings({ ...store.settings(), paused: true })
      expect(store.settings().paused).toBe(true)
      throw new Error('rollback-test')
    })).toThrow('rollback-test')
    expect(store.settings().paused).toBe(false)
  })

  it('Store.stmt caches prepared statements and storeReads pushes down ticketsPage and threadsForTicket', () => {
    const { store } = tempStore()
    const st1 = store.stmt('SELECT COUNT(*) AS n FROM ticket')
    const st2 = store.stmt('SELECT COUNT(*) AS n FROM ticket')
    expect(st1).toBe(st2)

    store.tickets.save(sampleTicket('t1', 'First', '2026-12-01T01:00:00Z'))
    store.tickets.save(sampleTicket('t2', 'Second', '2026-12-01T02:00:00Z'))
    store.tickets.save(sampleTicket('t3', 'Third', '2026-12-01T03:00:00Z'))
    const p1 = store.read.ticketsPage(0, 2)
    expect(p1.total).toBe(3)
    expect(p1.items.map(t => t.id)).toEqual(['t3', 't2'])
    const p2 = store.read.ticketsPage(2, 2)
    expect(p2.items.map(t => t.id)).toEqual(['t1'])

    store.threads.save(sampleThread('github', '1', '2026-12-01T01:00:00Z', ['t1', 't2']))
    store.threads.save(sampleThread('feishu', 'oc_1:om_1', '2026-12-01T02:00:00Z', ['t2']))
    store.threads.save(sampleThread('github', '2', '2026-12-01T03:00:00Z', []))
    expect(store.read.threadsForTicket('t2').map(t => t.key)).toEqual(['github:1', 'feishu:oc_1:om_1'])
    expect(store.read.threadsForTicket('t1').map(t => t.key)).toEqual(['github:1'])
    expect(store.read.threadsForTicket('t3')).toEqual([])
  })
})

describe('C1: FeishuWebhookIntake + HTTP route + redacted diagnostics', () => {
  const signFeishu = (timestamp: string, nonce: string, encryptKey: string, raw: Buffer) =>
    createHash('sha256').update(timestamp + nonce + encryptKey, 'utf8').update(raw).digest('hex')

  it('verifies url_verification, SHA-256 signature, replay guard, durable event_id dedup, and Trigger ID parity', async () => {
    const { store, dir } = tempStore()
    let enabled = false
    let token: string | undefined
    let encryptKey: string | undefined
    const received: Trigger[] = []
    let nowMs = Date.parse('2026-12-01T12:00:00.000Z')
    let passes = 0

    const makeIntake = () => new FeishuWebhookIntake({
      enabled: () => enabled,
      verificationToken: () => token,
      encryptKey: () => encryptKey,
      bot: () => ({ botId: 'ou_bot', appId: 'cli_bot' }),
      receive: t => { received.push(t); return 'stored' },
      state: { get: k => store.get(k), set: (k, v) => { store.set(k, v) } },
      onAccepted: () => { passes++ },
      now: () => nowMs,
    })

    const intake = makeIntake()
    const { call, dispose } = makeHttpCaller(store, dir, {
      feishuWebhook: (headers, raw) => intake.handle(headers, raw),
    })

    try {
      const challengeRaw = Buffer.from(JSON.stringify({ type: 'url_verification', token: 'v-tok', challenge: 'chal-xyz' }))
      // Fail closed when disabled
      expect((await call('POST', 'webhooks/feishu', challengeRaw)).status).toBe(404)

      enabled = true
      // Fail closed when neither token nor encryptKey is configured
      expect((await call('POST', 'webhooks/feishu', challengeRaw)).status).toBe(404)

      token = 'v-tok'
      encryptKey = 'enc-secret-key'
      const ts = String(Math.floor(nowMs / 1000))
      const nonce = 'nonce-1'

      // Missing signature -> 401
      expect((await call('POST', 'webhooks/feishu', challengeRaw)).status).toBe(401)
      // Stale timestamp (>300s) -> 401
      const staleTs = String(Math.floor(nowMs / 1000) - 400)
      const staleHeaders = {
        'x-lark-request-timestamp': staleTs,
        'x-lark-request-nonce': nonce,
        'x-lark-signature': signFeishu(staleTs, nonce, encryptKey, challengeRaw),
      }
      expect(verifyFeishuSignature(challengeRaw, staleHeaders, encryptKey, nowMs)).toEqual({ ok: false, reason: 'stale_timestamp' })
      expect((await call('POST', 'webhooks/feishu', challengeRaw, staleHeaders)).status).toBe(401)

      // Valid signed url_verification -> returns challenge
      const challengeHeaders = {
        'x-lark-request-timestamp': ts,
        'x-lark-request-nonce': nonce,
        'x-lark-signature': signFeishu(ts, nonce, encryptKey, challengeRaw),
      }
      expect(await call('POST', 'webhooks/feishu', challengeRaw, challengeHeaders)).toMatchObject({
        status: 200,
        body: { challenge: 'chal-xyz' },
      })
      expect(verifyFeishuToken('v-tok', 'v-tok')).toBe(true)
      expect(verifyFeishuToken('wrong', 'v-tok')).toBe(false)

      // Valid im.message.receive_v1 -> exact Trigger ID parity with feishuTrigger()
      const msgBody = Buffer.from(JSON.stringify({
        schema: '2.0',
        header: { event_id: 'evt-001', event_type: 'im.message.receive_v1', token: 'v-tok' },
        event: {
          sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
          message: {
            message_id: 'om_msg_42',
            chat_id: 'oc_team',
            chat_type: 'group',
            content: JSON.stringify({ text: '@_user_1 please fix the bug' }),
            create_time: String(nowMs),
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' }],
          },
        },
      }))
      const msgHeaders = {
        'x-lark-request-timestamp': ts,
        'x-lark-request-nonce': 'nonce-2',
        'x-lark-signature': signFeishu(ts, 'nonce-2', encryptKey, msgBody),
      }
      const res = await call('POST', 'webhooks/feishu', msgBody, msgHeaders)
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ accepted: true, event: 'im.message.receive_v1', result: 'stored' })
      expect(passes).toBe(1)

      const polled = feishuTrigger({
        message_id: 'om_msg_42', chat_id: 'oc_team', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
        content: '@_user_1 please fix the bug', create_time: String(nowMs),
        mentions: [{ key: '@_user_1', id: 'ou_bot', name: 'Bot' }],
      }, 'ou_bot', 'cli_bot')!
      expect(received[0]!.id).toBe(polled.id)
      expect(received[0]!.text).toBe('@Bot please fix the bug')
      expect(received[0]!.addressed).toBe('mention')

      // Durable dedup across restarts via KV.feishu.webhookEvents
      const intakeAfterRestart = makeIntake()
      expect(intakeAfterRestart.handle(msgHeaders, msgBody)).toEqual({ status: 200, body: { accepted: true, duplicate: true } })
      expect(received).toHaveLength(1)

      // GET diagnostics/export redacts Feishu webhook secrets
      store.saveSettings({
        ...store.settings(),
        sources: {
          ...store.settings().sources,
          feishu: { enabled: true, config: { cli: 'lark-bot', webhookVerificationToken: 'SUPER_SECRET_TOKEN', webhookEncryptKey: 'SUPER_SECRET_KEY' } },
        },
      })
      const diag = await call('GET', 'diagnostics/export')
      expect(diag.status).toBe(200)
      expect(diag.text).not.toContain('SUPER_SECRET_TOKEN')
      expect(diag.text).not.toContain('SUPER_SECRET_KEY')
      expect(diag.body.sources.feishu.config).toMatchObject({
        webhookVerificationToken: '[redacted]',
        webhookEncryptKey: '[redacted]',
      })
    } finally {
      dispose()
    }
  })
})

describe('C2: Store.integrityCheck & Store.backup (VACUUM INTO, path-traversal guard, keepLatest)', () => {
  it('creates verifiable atomic backups, rejects path traversal labels, prunes old backups, and exposes HTTP routes', async () => {
    const { store, dir } = tempStore()
    store.tickets.save(sampleTicket('tk-bak', 'Backup Verification', '2026-12-01T00:00:00Z'))

    const integrity = store.integrityCheck()
    expect(integrity.ok).toBe(true)
    expect(integrity.details).toEqual(['ok'])
    expect(integrity.stats.counts.ticket).toBe(1)

    const backupsDir = join(dir, 'backups')
    // Path traversal / invalid labels must be rejected
    expect(() => store.backup(backupsDir, { label: '../escape' })).toThrow(RangeError)
    expect(() => store.backup(backupsDir, { label: 'a/b' })).toThrow(RangeError)
    expect(() => store.backup(backupsDir, { keepLatest: 0 })).toThrow(RangeError)

    const b1 = store.backup(backupsDir, { label: 'first' })
    expect(existsSync(b1.path)).toBe(true)
    expect(b1.sizeBytes).toBeGreaterThan(0)
    // Open the backup file as a real SQLite Store to prove integrity
    const verified = new Store(b1.path, () => {})
    stores.push(verified)
    expect(verified.tickets.get('tk-bak')?.title).toBe('Backup Verification')
    verified.close()

    const b2 = store.backup(backupsDir, { label: 'second' })
    const b3 = store.backup(backupsDir, { label: 'third', keepLatest: 2 })
    expect(b3.prunedBackups).toBe(1)
    const files = readdirSync(backupsDir).filter(f => f.endsWith('.sqlite'))
    expect(files).toHaveLength(2)
    expect(files).toContain(b3.fileName)
    expect(files).toContain(b2.fileName)

    // HTTP routes
    const { call, dispose } = makeHttpCaller(store, dir)
    try {
      expect((await call('GET', 'store/integrity')).body).toMatchObject({ ok: true })
      expect((await call('POST', 'store/backup', { label: '../evil' })).status).toBe(400)
      const httpBak = await call('POST', 'store/backup', { label: 'panel', keepLatest: 3 })
      expect(httpBak.status).toBe(200)
      expect(httpBak.body.fileName).toContain('-panel.sqlite')
    } finally {
      dispose()
    }
  })
})

describe('C3: DshExecutor.pruneWorkspaces safety & cleanup', () => {
  it('skips active tickets, symlinks/outside dirs, and dirty git trees while removing clean ended workspaces and prep records', async () => {
    const { store, dir } = tempStore()
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const outsideDir = join(dir, 'outside-secret')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'keep.txt'), 'precious')

    const initCleanGitRepo = (target: string) => {
      mkdirSync(target, { recursive: true })
      const env = gitEnv({ GIT_AUTHOR_NAME: 'Workspace Test', GIT_AUTHOR_EMAIL: 'workspace-test@example.invalid',
        GIT_COMMITTER_NAME: 'Workspace Test', GIT_COMMITTER_EMAIL: 'workspace-test@example.invalid' })
      execFileSync('git', ['init', '-b', 'main'], { cwd: target, env })
      writeFileSync(join(target, 'README.md'), 'hello\n')
      execFileSync('git', ['add', '.'], { cwd: target, env })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: target, env })
    }

    const cleanDir = join(workDir, 'clean-old')
    const dirtyDir = join(workDir, 'dirty-old')
    const activeDir = join(workDir, 'active-ws')
    const recentSharedDir = join(workDir, 'recent-shared')
    const symlinkPath = join(workDir, 'sym-escape')

    initCleanGitRepo(cleanDir)
    initCleanGitRepo(dirtyDir)
    writeFileSync(join(dirtyDir, 'uncommitted.txt'), 'wip')
    initCleanGitRepo(activeDir)
    initCleanGitRepo(recentSharedDir)
    symlinkSync(outsideDir, symlinkPath)

    const nowMs = Date.parse('2026-12-01T00:00:00.000Z')
    const oldAt = '2026-11-01T00:00:00.000Z'
    const recentEndedAt = '2026-11-28T00:00:00.000Z'

    await writePreparation(dir, 'clean-old', { state: 'prepared', identity: 'id1', directory: cleanDir, at: oldAt })

    // Saved first (older rowid) -> ended recently; saved second (newer rowid) -> ended >14d ago on same directory
    store.tickets.save(sampleTicket('tk-recent-ended', 'Recent Ended', recentEndedAt, {
      ended: { at: recentEndedAt, by: 'executor', outcome: 'completed' },
      execution: { name: 'recent-shared', directory: recentSharedDir, assignment: '' },
    }))
    store.tickets.save(sampleTicket('tk-older-ended-newer-rowid', 'Dropped Earlier', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'dropped' },
      execution: { name: 'recent-shared', directory: recentSharedDir, assignment: '' },
    }))

    store.tickets.save(sampleTicket('tk-clean', 'Clean Ended', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      execution: { name: 'clean-old', directory: cleanDir, assignment: '' },
    }))
    store.tickets.save(sampleTicket('tk-dirty', 'Dirty Ended', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      execution: { name: 'dirty-old', directory: dirtyDir, assignment: '' },
    }))
    store.tickets.save(sampleTicket('tk-active', 'Still Open', oldAt, {
      execution: { name: 'active-ws', directory: activeDir, assignment: '' },
    }))
    // Another ended ticket pointing at the same directory as the active ticket -> must be skippedActive
    store.tickets.save(sampleTicket('tk-shared-ended', 'Shared Dir Ended', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      execution: { name: 'shared-active', directory: activeDir, assignment: '' },
    }))
    store.tickets.save(sampleTicket('tk-sym', 'Symlink Escape', oldAt, {
      ended: { at: oldAt, by: 'executor', outcome: 'completed' },
      execution: { name: 'sym-escape', directory: symlinkPath, assignment: '' },
    }))

    const executor = new DshExecutor({
      context: new Context(),
      engine: {} as never,
      store,
      effects: { enqueue: () => {}, handle: () => {} },
      health: new HealthBoard().claim('worker'),
      machine: { stateDir: dir },
      lifetime: new AbortController().signal,
      sessions: {} as never,
      closing: () => false,
      paused: () => false,
      authorized: () => true,
      environment: () => [],
      sourceLink: async () => ({}),
      repository: () => 'acme/widgets',
      repliedTo: () => undefined,
    })

    // Dry run preserves everything
    const preview = await executor.pruneWorkspaces({ olderThanDays: 14, dryRun: true, now: nowMs })
    expect(preview.removed).toEqual(['clean-old'])
    expect(preview.skippedDirty).toEqual(['dirty-old'])
    expect(preview.skippedActive).toEqual(['shared-active'])
    expect(preview.skippedOutsideRoot).toEqual(['sym-escape'])
    expect(existsSync(cleanDir)).toBe(true)

    // Actual run removes clean-old and its preparation record, preserves dirty/active/outside
    const applied = await executor.pruneWorkspaces({ olderThanDays: 14, dryRun: false, now: nowMs })
    expect(applied.removed).toEqual(['clean-old'])
    expect(existsSync(cleanDir)).toBe(false)
    expect(existsSync(join(dir, 'workspaces', 'clean-old.json'))).toBe(false)
    expect(existsSync(dirtyDir)).toBe(true)
    expect(existsSync(activeDir)).toBe(true)
    expect(existsSync(recentSharedDir)).toBe(true)
    expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true)

    // HTTP route with includeDirty: true removes dirty-old
    const { call, dispose } = makeHttpCaller(store, dir, { executor })
    try {
      const res = await call('POST', 'executor/prune-workspaces', { olderThanDays: 14, dryRun: false, includeDirty: true })
      expect(res.status).toBe(200)
      expect(res.body.removed).toEqual(['dirty-old'])
      expect(existsSync(dirtyDir)).toBe(false)
    } finally {
      dispose()
    }
  })
})

describe('C4: orchestrator_read search/<query> and budget resources', () => {
  it('serves search/<query> and budget to the main Session and rejects worker Sessions', async () => {
    const { store } = tempStore()
    store.triggers.save(sampleTrigger('trig-fts', 'Investigate webhook latency spikes', '2026-12-01T10:00:00Z', '12'))
    store.tickets.save(sampleTicket('tk-fts', 'Fix webhook latency', '2026-12-01T11:00:00Z'))
    const budget = new BudgetGuard(store, () => store.settings())
    budget.record({ sessionId: 'worker-tk-fts', component: 'worker', usage: { inputCacheMiss: 250, output: 50 }, costUsd: 0.02 })

    const host: MainResourceHost = {
      store,
      pages: new TextCache(100_000),
      prompts: {} as never,
      commands: {} as never,
      masterId: 'master-1',
      context: new Context(),
      sessions: { status: () => ({} as never), modelRetry: () => ({}) },
      settings: { view: () => ({} as never), block: () => ({} as never) },
      budget,
      promptVersion: () => ({} as never),
      mayRead: () => true,
      feishuPageSize: () => 20,
      sourceLink: async () => ({}),
    }

    const found = await readResource(host, 'search/webhook', 0, 10) as { tickets: { ticket_id: string }[]; triggers: { trigger_id: string }[] }
    expect(found.tickets.map(t => t.ticket_id)).toEqual(['tk-fts'])
    expect(found.triggers.map(t => t.trigger_id)).toEqual(['trig-fts'])

    const budgetRes = await readResource(host, 'budget', 0, undefined) as { today: { tokens: number } }
    expect(budgetRes.today.tokens).toBe(300)

    // Worker sessions must be denied orchestrator-only resources
    await expect(readResource(host, 'search/webhook', 0, 10, 'tk-fts')).rejects.toThrow('main Session')
    await expect(readResource(host, 'budget', 0, undefined, 'tk-fts')).rejects.toThrow('main Session')
  })
})
