/** Failing-first review cases for webhook source gates, partial CI observations, persistence retry and SSE backpressure. */
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../src/app/events.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { KV, type Key } from '../src/kv.ts'
import { GithubWebhookIntake } from '../src/sources/github-webhook.ts'
import { FeishuWebhookIntake } from '../src/sources/feishu-webhook.ts'
import type { Trigger } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startRuntime } from './fixtures/host.ts'

const secret = 'review-webhook-fixture-secret'
function signed(event: string, payload: unknown, delivery = 'delivery-1') {
  const raw = Buffer.from(JSON.stringify(payload))
  return { raw, headers: { 'x-github-event': event, 'x-github-delivery': delivery,
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } }
}
const repository = { full_name: 'acme/widgets', default_branch: 'main' }
function fixture() {
  const data = new Map<string, unknown>()
  const state = { get: <V>(key: Key<V>) => data.get(key) as V | undefined,
    set: <V>(key: Key<V>, value: V) => { data.set(key, value) } }
  const received: Trigger[] = []
  const close = vi.fn(), describeThread = vi.fn()
  let enabled = true
  const make = () => new GithubWebhookIntake({ secret: () => secret, enabled: () => enabled,
    repository: () => repository.full_name, login: () => 'agent-bot', defaultBranch: () => 'main',
    receive: trigger => { received.push(trigger); return 'stored' }, threadClosed: close, describeThread, state })
  return { state, received, close, describeThread, make, disable: () => { enabled = false } }
}

describe('GitHub webhook review regressions', () => {
  it('rejects signed close events while the source is off, without recording the delivery or ending work', () => {
    const f = fixture(), intake = f.make()
    const request = signed('issues', { action: 'closed', repository, issue: { number: 42 } })
    f.disable()
    expect(intake.handle(request.headers, request.raw).status).toBe(404)
    expect(f.close).not.toHaveBeenCalled()
    expect(f.state.get(KV.github.webhookDeliveries)).toBeUndefined()
  })

  it.each(['pr', 'branch'] as const)('does not convert one successful workflow into aggregate %s recovery or overwrite polling evidence', scope => {
    const f = fixture(), intake = f.make()
    const prState = { fingerprint: 'full-snapshot-still-failing', revision: 8 }
    const branchState = { branch: 'main', failures: ['Tests'], revision: 3 }
    f.state.set(KV.github.ci(42), prState)
    f.state.set(KV.github.branchCi, branchState)
    const request = signed('workflow_run', { action: 'completed', repository,
      workflow_run: { id: 101, name: 'Lint', head_sha: 'old-commit', head_branch: scope === 'pr' ? 'feature' : 'main',
        conclusion: 'success', pull_requests: scope === 'pr' ? [{ number: 42 }] : [] } })
    expect(intake.handle(request.headers, request.raw).status).toBe(200)
    expect(f.state.get(KV.github.ci(42))).toEqual(prState)
    expect(f.state.get(KV.github.branchCi)).toEqual(branchState)
    expect(f.describeThread).not.toHaveBeenCalled()
    expect(f.received).toHaveLength(1)
    expect(f.received[0]!.text).toContain('Lint')
    expect(f.received[0]!.text).toContain('success')
    expect(f.received[0]!.text).toContain('old-com')
    expect(f.received[0]!.text).not.toContain('CI passed')
    expect(f.received[0]!.text).toContain('not verified')
  })

  it('preserves distinct CI workflow observations and uses the same trigger identity after restart/redelivery', () => {
    const f = fixture(), first = f.make()
    const request = signed('workflow_run', { action: 'completed', repository,
      workflow_run: { id: 101, name: 'Tests', head_sha: 'aabbccdd', head_branch: 'feature',
        conclusion: 'failure', pull_requests: [{ number: 42 }] } })
    expect(first.handle(request.headers, request.raw).status).toBe(200)
    const firstId = f.received[0]!.id
    const repeated = f.make().handle({ ...request.headers, 'x-github-delivery': 'different-transport-id' }, request.raw)
    expect(repeated.status).toBe(200)
    expect(f.received.at(-1)!.id).toBe(firstId)
    const other = signed('workflow_run', { action: 'completed', repository,
      workflow_run: { id: 102, name: 'Lint', head_sha: 'aabbccdd', head_branch: 'feature',
        conclusion: 'failure', pull_requests: [{ number: 42 }] } }, 'delivery-2')
    expect(first.handle(other.headers, other.raw).status).toBe(200)
    expect(f.received.at(-1)!.id).not.toBe(firstId)
  })

  it('retries reading durable delivery dedup after a transient storage read failure', () => {
    const f = fixture(), request = signed('issues', { action: 'closed', repository, issue: { number: 42 } })
    f.state.set(KV.github.webhookDeliveries, ['delivery-1'])
    const read = f.state.get.bind(f.state)
    vi.spyOn(f.state, 'get').mockImplementationOnce(() => { throw new Error('storage temporarily unavailable') })
      .mockImplementation(read)
    const intake = f.make()
    expect(() => intake.handle(request.headers, request.raw)).toThrow('storage temporarily unavailable')
    expect(intake.handle(request.headers, request.raw).body).toMatchObject({ duplicate: true })
    expect(f.close).not.toHaveBeenCalled()
  })

  it('keeps a valid delivery retryable when repository setup has not finished', () => {
    const f = fixture()
    let configured = false
    const intake = new GithubWebhookIntake({ secret: () => secret,
      repository: () => configured ? repository.full_name : undefined, login: () => 'agent-bot',
      receive: () => 'stored', threadClosed: f.close, state: f.state })
    const request = signed('issues', { action: 'closed', repository, issue: { number: 42 } })
    expect(intake.handle(request.headers, request.raw).status).toBe(503)
    expect(f.state.get(KV.github.webhookDeliveries)).toBeUndefined()
    configured = true
    expect(intake.handle(request.headers, request.raw).body).toMatchObject({ closed: true })
    expect(f.close).toHaveBeenCalledOnce()
  })

  it('does not cache an acknowledgement when the durable delivery marker failed to save', () => {
    const f = fixture(), request = signed('ping', {})
    const save = vi.spyOn(f.state, 'set').mockImplementationOnce(() => { throw new Error('disk full') })
    const intake = f.make()
    expect(() => intake.handle(request.headers, request.raw)).toThrow('disk full')
    expect(intake.handle(request.headers, request.raw).body).toEqual({ ok: true, pong: true })
    expect(save).toHaveBeenCalledTimes(2)
    expect(f.state.get(KV.github.webhookDeliveries)).toEqual(['delivery-1'])
  })
})

describe('Runtime webhook source resolution', () => {
  it.each(['github', 'feishu'] as const)('uses the installed %s source default and honors an explicit disable', async source => {
    const host = await startRuntime()
    try {
      vi.stubEnv('DSH_GITHUB_WEBHOOK_SECRET', secret)
      vi.stubEnv('DSH_FEISHU_WEBHOOK_VERIFICATION_TOKEN', 'verify-token')
      const { runtime } = host
      const settings = runtime.store.settings()
      const { [source]: _removed, ...sources } = settings.sources
      runtime.store.saveSettings(SettingsSchema.parse({ ...settings, sources }))
      expect(runtime.sources.instance(source)?.enabled).toBe(true)
      const ping = signed('ping', {})
      const challenge = Buffer.from(JSON.stringify({ type: 'url_verification', token: 'verify-token', challenge: 'review' }))
      const handle = () => source === 'github' ? runtime.webhook.handle(ping.headers, ping.raw)
        : runtime.feishuWebhook.handle({}, challenge)
      expect(handle().status).toBe(200)

      runtime.store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...sources, [source]: { enabled: false, config: {} } } }))
      expect(runtime.sources.instance(source)?.enabled).toBe(false)
      expect(handle().status).toBe(404)
    } finally {
      vi.unstubAllEnvs()
      await host.stop()
    }
  })
})

describe('Feishu durable event dedup', () => {
  function fixtureFeishu() {
    const f = fixture()
    const raw = Buffer.from(JSON.stringify({ header: { event_id: 'event-1', event_type: 'unknown', token: 'verify-token' } }))
    const make = () => new FeishuWebhookIntake({ enabled: () => true, verificationToken: () => 'verify-token',
      encryptKey: () => undefined, bot: () => undefined, receive: () => 'stored', state: f.state })
    return { ...f, raw, make }
  }

  it('retries loading persisted event identities after a failed read', () => {
    const f = fixtureFeishu()
    f.state.set(KV.feishu.webhookEvents, ['event-1'])
    const read = f.state.get.bind(f.state)
    vi.spyOn(f.state, 'get').mockImplementationOnce(() => { throw new Error('read failed') }).mockImplementation(read)
    const intake = f.make()
    expect(() => intake.handle({}, f.raw)).toThrow('read failed')
    expect(intake.handle({}, f.raw).body).toMatchObject({ duplicate: true })
  })

  it('retries a failed durable marker write rather than acknowledging a memory-only marker', () => {
    const f = fixtureFeishu(), intake = f.make()
    const save = vi.spyOn(f.state, 'set').mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => intake.handle({}, f.raw)).toThrow('disk full')
    expect(intake.handle({}, f.raw).status).toBe(202)
    expect(save).toHaveBeenCalledTimes(2)
    expect(f.state.get(KV.feishu.webhookEvents)).toEqual(['event-1'])
  })
})

function streamFixture() {
  const bus = new EventBus()
  let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
  const unregister = vi.fn()
  const dispose = registerHttp({ webServer: { host: '127.0.0.1', port: 3099,
    register: (route: { handler: typeof handler }) => { handler = route.handler; return unregister } } } as never,
  { store: {}, ready: Promise.resolve(), events: bus } as HttpHost)
  const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/orchestrator/api/events', complete: true,
    headers: { host: '127.0.0.1:3099', 'x-orchestrator-request': '1' } })
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, headersSent: false,
    writeHead: vi.fn(() => { res.headersSent = true }), write: vi.fn(() => true),
    end: vi.fn(() => { res.writableEnded = true; res.emit('close') }),
    destroy: vi.fn(() => { res.destroyed = true; res.emit('close') }) })
  let finished = false
  const running = handler(req, res).finally(() => { finished = true })
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const stop = async () => { req.complete = false; req.emit('close'); await running; dispose() }
  return { bus, req, res, dispose, running, tick, stop, finished: () => finished }
}

describe('SSE resource bounds', () => {
  it('disconnects a slow client as soon as the response buffer is full and settles the handler', async () => {
    const f = streamFixture()
    try {
      await f.tick()
      expect(f.bus.clientCount()).toBe(1)
      f.res.write.mockReturnValue(false)
      f.bus.publish('health', 'changed')
      await f.tick()
      expect(f.bus.clientCount()).toBe(0)
      expect(f.finished()).toBe(true)
      expect(f.res.destroy).toHaveBeenCalledOnce()
      const writes = f.res.write.mock.calls.length
      f.bus.publish('health', 'changed-again')
      expect(f.res.write.mock.calls.length).toBe(writes)
    } finally { await f.stop() }
  })

  it('settles a handler after a response write failure instead of retaining the request forever', async () => {
    const f = streamFixture()
    try {
      await f.tick()
      f.res.write.mockImplementation(() => { throw new Error('socket write failed') })
      f.bus.publish('health', 'changed')
      await f.tick()
      expect(f.bus.clientCount()).toBe(0)
      expect(f.finished()).toBe(true)
    } finally { await f.stop() }
  })

  it('closes live streams when the HTTP registration is disposed', async () => {
    const f = streamFixture()
    try {
      await f.tick()
      expect(f.bus.clientCount()).toBe(1)
      f.dispose()
      await f.tick()
      expect(f.bus.clientCount()).toBe(0)
      expect(f.finished()).toBe(true)
    } finally { await f.stop() }
  })
})
