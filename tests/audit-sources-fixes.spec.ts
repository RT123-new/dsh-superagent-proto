/** Regression tests for audit hardening fixes across Sources, Commands, Environment, Deployment, Settings, and Ops script. */
import { execFile, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { policyHistory } from '../src/app/settings-history.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { classifyError } from '../src/app/retry-policy.ts'
import { GithubAccountsSchema } from '../src/deployment.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { writeEnvironment, workerBin } from '../src/infra/environment.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { TransportFailure } from '../src/infra/transport-failure.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { readAdmissionImage } from '../src/sources/feishu-image.ts'
import { feishuKind, feishuTrigger, feishuTriggerId } from '../src/sources/feishu.ts'
import { pollThreads as pollFeishuThreads, runFeishu } from '../src/sources/feishu-loops.ts'
import { apply as applyGithub, githubKind, pollRound } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { closeHost, hostDir, pinCommands, sourceHost, type SourceHost } from './fixtures/source-host.ts'

const exec = promisify(execFile)
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}

const dirs: string[] = []
const hosts: SourceHost[] = []
let runtimeHost: Host | undefined
let server: Server | undefined

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  server?.close(); server = undefined
  if (runtimeHost) { await runtimeHost.stop(); runtimeHost = undefined }
  for (const h of hosts.splice(0)) closeHost(h)
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('audit hardening — Feishu loops & stderr framing', () => {
  it('handles oversized stderr lines (>16 KiB) without OOM and isolates benign WARN vs fatal/dropped stderr', async () => {
    const dir = tempDir('feishu-stderr-')
    const cli = join(dir, 'lark-bot')
    const huge = 'X'.repeat(64 * 1024)
    const event = JSON.stringify({
      message_id: 'om_ok', chat_id: 'oc_team', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
      content: '@bot hi', create_time: String(Date.now()), mentions: [{ id: 'ou_bot', name: 'Bot' }],
    })
    writeFileSync(cli, `#!/bin/sh
[ "$1" = event ] || { echo '{"ok":true,"data":{}}'; exit 0; }
printf '%s\\n' '${huge}' >&2
printf 'WARN transient\\x07reconnect\\n' >&2
printf '[event] ready\\n' >&2
printf '%s\\n' '${event}'
exec sleep 60
`, { mode: 0o755 })
    const h = sourceHost(hostDir('feishu-stderr-host-'), {
      deployment: testDeployment({ feishu: { ...testDeployment().feishu!, cli } }),
    })
    hosts.push(h)
    const controller = new AbortController()
    const running = runFeishu(h, controller.signal)
    await vi.waitFor(() => expect(h.store.triggers.get(feishuTriggerId('om_ok'))).toBeDefined(), { timeout: 10_000 })
    // Benign WARN before [event] ready does not permanently latch error state.
    expect(h.health.feishu).toMatchObject({ state: 'ready' })
    controller.abort()
    await running
  }, 15_000)

  it('latches error across [event] ready for dropped/fatal stderr and sanitizes & bounds detail', async () => {
    const dir = tempDir('feishu-drop-')
    const cli = join(dir, 'lark-bot')
    const longErr = `ERROR dropped event\t\x07${'A'.repeat(1000)}`
    writeFileSync(cli, `#!/bin/sh
[ "$1" = event ] || { echo '{"ok":true,"data":{}}'; exit 0; }
printf '%s\\n' '${longErr}' >&2
printf '[event] ready\\n' >&2
exec sleep 60
`, { mode: 0o755 })
    const h = sourceHost(hostDir('feishu-drop-host-'), {
      deployment: testDeployment({ feishu: { ...testDeployment().feishu!, cli } }),
    })
    hosts.push(h)
    const controller = new AbortController()
    const running = runFeishu(h, controller.signal)
    await vi.waitFor(() => expect(h.health.feishu?.state).toBe('error'), { timeout: 10_000 })
    // Give [event] ready time to arrive and confirm error stays latched and detail is sanitized & <= 500 chars.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(h.health.feishu?.state).toBe('error')
    expect(h.health.feishu!.detail.length).toBeLessThanOrEqual(500)
    expect(h.health.feishu!.detail).not.toMatch(/[\x00-\x1f\x7f]/)
    controller.abort()
    await running
  }, 15_000)

  it('kills descendant processes in consume() process group on abort', async () => {
    const dir = tempDir('feishu-pgid-')
    const cli = join(dir, 'lark-bot')
    const pidFile = join(dir, 'grandchild.pid')
    writeFileSync(cli, `#!/bin/sh
[ "$1" = event ] || { echo '{"ok":true,"data":{}}'; exit 0; }
sleep 60 &
echo $! > '${pidFile}'
echo '[event] ready' >&2
wait
`, { mode: 0o755 })
    const h = sourceHost(hostDir('feishu-pgid-host-'), {
      deployment: testDeployment({ feishu: { ...testDeployment().feishu!, cli } }),
    })
    hosts.push(h)
    const controller = new AbortController()
    const running = runFeishu(h, controller.signal)
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 })
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    expect(alive(grandchild)).toBe(true)
    controller.abort()
    await running
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5_000 })
  }, 15_000)

  it('commits KV.feishu.seen only after multi-page pollThread completes and caps retained IDs at 5000 + root/parent', async () => {
    const h = sourceHost(hostDir('feishu-seen-'))
    hosts.push(h)
    h.store.saveSettings(SettingsSchema.parse({
      ...h.store.settings(),
      sources: { feishu: { enabled: true, config: { readPageSize: 2, chats: [{ chatId: 'oc_1', listen: 'all' }] } } },
    }))
    const source = feishuTrigger({
      message_id: 'om_root', chat_id: 'oc_1', chat_type: 'group', sender_id: 'ou_alice',
      sender_type: 'user', content: '@bot fix', create_time: '1', mentions: [{ id: 'ou_bot' }],
    }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    h.store.threads.save({
      key: 'feishu:oc_1:om_root', ref: { source: 'feishu', id: 'oc_1:om_root' },
      createdAt: new Date(Date.now() - 10_000).toISOString(), lastAt: new Date().toISOString(),
      subscriptions: ['ticket'], correlated: [], pending: [],
      meta: { chatId: 'oc_1', messageId: 'om_root', sourceTriggerId: source.id },
    })
    h.store.set(KV.feishu.seen('feishu:oc_1:om_root'), ['om_0'])
    h.store.set(KV.feishu.initialized('feishu:oc_1:om_root'), true)

    const msg = (id: string, offsetMs: number) => ({
      message_id: id, chat_id: 'oc_1', msg_type: 'text', content: `reply ${id}`,
      sender: { id: 'ou_alice', sender_type: 'user' }, create_time: String(Date.now() + offsetMs),
      thread_id: 'omt_1', root_id: 'om_root', mentions: [],
    })
    let failP2 = true
    pinCommands(h)
    vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[0] === 'api') return { items: [{ message_id: 'om_root', chat_id: 'oc_1', thread_id: 'omt_1' }] }
      if (args[1] === '+messages-mget') return { messages: [] }
      const token = args.includes('--page-token') ? String(args[args.indexOf('--page-token') + 1]) : 'p1'
      if (token === 'p2' && failP2) { failP2 = false; throw new Error('simulated page 2 failure') }
      if (token === 'p1') return { thread_id: 'omt_1', has_more: true, page_token: 'p2', messages: [msg('om_3', 30), msg('om_2', 20)] }
      return { thread_id: 'omt_1', has_more: false, messages: [msg('om_1', 10), msg('om_0', 0)] }
    })

    await pollFeishuThreads(h)
    // Page 1 must NOT be checkpointed into KV.feishu.seen when page 2 failed!
    expect(h.store.get(KV.feishu.seen('feishu:oc_1:om_root'))).toEqual(['om_0'])
    await pollFeishuThreads(h)
    // Both om_2 and om_1 are recovered without skipping page 2.
    expect(h.store.triggers.get(feishuTriggerId('om_3'))).toBeDefined()
    expect(h.store.triggers.get(feishuTriggerId('om_2'))).toBeDefined()
    expect(h.store.triggers.get(feishuTriggerId('om_1'))).toBeDefined()

    // Verify 5000 cap while retaining root/parent.
    const existing = Array.from({ length: 5005 }, (_, i) => `om_old_${i}`)
    h.store.set(KV.feishu.seen('feishu:oc_1:om_root'), ['om_root', ...existing])
    vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[0] === 'api') return { items: [{ message_id: 'om_root', chat_id: 'oc_1', thread_id: 'omt_1' }] }
      return { thread_id: 'omt_1', has_more: false, messages: [msg('om_newest', 50), msg('om_old_0', 0)] }
    })
    await pollFeishuThreads(h)
    const retained = h.store.get(KV.feishu.seen('feishu:oc_1:om_root'))!
    expect(retained.length).toBeLessThanOrEqual(5000)
    expect(retained).toContain('om_root')
    expect(retained).toContain('om_newest')
  })

  it('enforces provider-wide serverNotBeforeOf embargo across watch, chatNamesLoop, and backfillLoop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(Date.parse('2026-10-01T00:00:00Z'))
    const dir = tempDir('feishu-embargo-')
    const cli = join(dir, 'lark-bot')
    writeFileSync(cli, '#!/bin/sh\n[ "$1" = event ] && echo "[event] ready" >&2 && exec sleep 60\n', { mode: 0o755 })
    const h = sourceHost(hostDir('feishu-embargo-host-'), {
      deployment: testDeployment({ feishu: { ...testDeployment().feishu!, cli } }),
    })
    hosts.push(h)
    h.store.saveSettings(SettingsSchema.parse({
      ...h.store.settings(),
      sources: { feishu: { enabled: true, config: { cli, chats: [{ chatId: 'oc_a', listen: 'all' }, { chatId: 'oc_b', listen: 'all' }] } } },
    }))
    h.store.set(KV.feishu.history('oc_a'), new Date(Date.now() - 60_000).toISOString())
    h.store.set(KV.feishu.history('oc_b'), new Date(Date.now() - 60_000).toISOString())
    pinCommands(h)
    const calledContainers: string[] = []
    let chatListCalls = 0
    vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[1] === '+chat-list') {
        chatListCalls++
        return { chats: [] }
      }
      const params = JSON.parse(args[args.indexOf('--params') + 1]!) as { container_id: string }
      calledContainers.push(params.container_id)
      if (params.container_id === 'oc_a' && calledContainers.length === 1) {
        const failure = new CliError('rate limited', 429)
        failure.transportFailure = new TransportFailure('rate limited', { status: 429, retryAfter: '180' }, Date.now())
        throw failure
      }
      return { has_more: false, items: [] }
    })
    const controller = new AbortController()
    const running = runFeishu(h, controller.signal)
    await vi.waitFor(() => expect(calledContainers).toEqual(['oc_a']))
    // oc_b must NOT be called after oc_a triggers an embargo.
    expect(calledContainers).toEqual(['oc_a'])
    const listCallsAtEmbargo = chatListCalls
    await vi.advanceTimersByTimeAsync(120_000)
    // Neither backfillLoop nor chatNamesLoop may hit Feishu during the 180s embargo.
    expect(calledContainers).toEqual(['oc_a'])
    expect(chatListCalls).toBe(listCallsAtEmbargo)
    await vi.advanceTimersByTimeAsync(65_000)
    await vi.waitFor(() => expect(calledContainers).toContain('oc_b'))
    controller.abort()
    await running
  })
})

describe('audit hardening — Commands process-group cleanup', () => {
  it('kills wrapper process group and destroys stdio on abort without hanging on grandchildren', async () => {
    const dir = tempDir('commands-pgid-')
    const pidFile = join(dir, 'grandchild.pid')
    const script = join(dir, 'wrapper')
    writeFileSync(script, `#!/bin/sh
sleep 60 &
echo $! > '${pidFile}'
wait
`, { mode: 0o755 })
    const controller = new AbortController()
    const commands = new Commands(() => testDeployment(), {}, controller.signal)
    const pending = commands.run(script, [])
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 })
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    expect(alive(grandchild)).toBe(true)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5_000 })
  }, 15_000)
})

describe('audit hardening — GitHub headers, unreadable JSON, lane clear, parked skip & watch toggle', () => {
  it('parses multi-block redirect headers via splitResponseHeaders and classifies invalid JSON as transient CliError.unreadable', async () => {
    const h = sourceHost(hostDir('github-redirect-'))
    hosts.push(h)
    h.store.saveSettings(SettingsSchema.parse({
      ...h.store.settings(),
      sources: { github: { enabled: true, config: { observeIssues: true } } },
    }))
    h.store.set(KV.github.since, new Date(Date.now() - 60_000).toISOString())
    pinCommands(h)
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      if (args[1]?.includes('notifications')) {
        return 'HTTP/1.1 301 Moved Permanently\r\nLocation: https://api.github.com/notifications\r\n\r\nHTTP/2.0 200 OK\r\nX-Poll-Interval: 90\r\n\r\n[]'
      }
      return 'HTTP/1.1 302 Found\r\nLocation: https://api.github.com/repos/acme/widgets/issues\r\n\r\nHTTP/2.0 200 OK\r\nETag: "v2"\r\n\r\n[]'
    })
    expect(await pollRound(h)).toBe(90)
    expect(h.store.get(KV.github.stream('issues'))?.etag).toBe('"v2"')

    vi.spyOn(h.commands, 'run').mockResolvedValueOnce('HTTP/2.0 200 OK\r\n\r\n<html>bad gateway</html>')
    const failure = await pollRound(h).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(CliError)
    expect((failure as CliError).unreadable).toBe(true)
    expect(classifyError(failure)).toBe('transient')
  })

  it('clears KV.github.notificationsLane immediately after probe succeeds even if downstream fails with embargo, and skips parked threads in pollThreads', async () => {
    const h = sourceHost(hostDir('github-lane-'))
    hosts.push(h)
    const old = new Date(Date.now() - 3600_000).toISOString()
    h.store.set(KV.github.since, old)
    h.store.set(KV.github.notificationsLane, { since: old, probeAt: old })
    h.store.set(KV.github.retries, { 77: { since: old, pr: false, failedAt: old, attempts: 20, parked: true } })
    h.store.threads.save({
      key: 'github:77', ref: { source: 'github', id: '77' }, createdAt: old, lastAt: new Date().toISOString(),
      subscriptions: ['t1'], correlated: [], pending: [], meta: { number: 77, isPr: false, title: 'Parked' },
    })
    h.store.saveSettings(SettingsSchema.parse({
      ...h.store.settings(),
      sources: { github: { enabled: true, config: { observeIssues: true } } },
    }))
    pinCommands(h)
    const reads: string[] = []
    const embargo = new CliError('rate limited', 429)
    embargo.transportFailure = new TransportFailure('rate limited', { status: 429, retryAfter: '120' }, Date.now())
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = args[1] ?? ''
      reads.push(path)
      if (path.includes('notifications')) return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n[]'
      if (path.includes('/issues?')) throw embargo
      return 'HTTP/2.0 200 OK\r\n\r\n[]'
    })
    await expect(pollRound(h)).rejects.toBe(embargo)
    expect(h.store.get(KV.github.notificationsLane)).toBeUndefined()

    // On a subsequent round where notifications succeed (no embargo), parked thread #77 must NOT be polled by pollThreads.
    reads.length = 0
    vi.spyOn(h.commands, 'run').mockResolvedValue('HTTP/2.0 200 OK\r\n\r\n[]')
    await expect(pollRound(h)).resolves.toBe(60)
    expect(reads.some(r => r.includes('issues/77'))).toBe(false)
  })

  it('watch() detects rapid off/on toggle during an embargo sleep slice and rearms parked threads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(Date.parse('2026-10-01T00:00:00Z'))
    let settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: {} } } })
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => settings, board)
    const store = new Store(join(tempDir('github-watch-toggle-'), 'db.sqlite'))
    store.saveSettings(settings)
    const deployment = testDeployment()
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    const deps: SourceContextDeps = {
      store, engine: {} as never, outbox: { send: () => {} }, commands, sources, deployment,
      ready: Promise.resolve(), configured: () => true, receive: () => 'stored',
    }
    store.set(KV.github.notBefore, String(Date.now() + 300_000))
    store.set(KV.github.retries, { 16: { since: '2026-09-01T00:00:00Z', pr: false, failedAt: '2026-09-01T00:00:00Z', attempts: 9, parked: true } })
    const disposers: (() => unknown)[] = []
    applyGithub({ orchestrator: { ...deps, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(deps, kind) },
      effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
    await vi.advanceTimersByTimeAsync(1)
    expect(board.all.github?.state).toBe('paused')
    // Toggle off and back on inside 12 seconds (< 60s embargo slice).
    settings = SettingsSchema.parse({ sources: { github: { enabled: false, config: {} } } })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(board.all.github?.code).toBe('sourceOff')
    settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: {} } } })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(store.get<Record<string, { parked?: boolean }>>(KV.github.retries)?.[16]?.parked).toBeUndefined()
    for (const dispose of disposers) await dispose()
    store.close()
  })
})

describe('audit hardening — environment, settings, history, image, deployment & ops script', () => {
  it('withoutShims strips symlinked worker-bin paths and concurrent writeEnvironment calls succeed', async () => {
    const dir = tempDir('env-symlink-')
    const realBin = join(dir, 'real-bin')
    mkdirSync(realBin)
    writeFileSync(join(realBin, 'gh'), '#!/bin/sh\necho "PATH=$PATH"\n', { mode: 0o755 })
    const stateReal = join(dir, 'state-real')
    mkdirSync(stateReal)
    const stateLink = join(dir, 'state-link')
    symlinkSync(stateReal, stateLink)
    const deployment = testDeployment({ stateDir: stateLink, github: { ...testDeployment().github, cli: join(realBin, 'gh') } })
    await Promise.all([writeEnvironment(deployment, []), writeEnvironment(deployment, [])])
    const realWorkerBin = realpathSync(workerBin(stateLink))
    const { stdout } = await exec('gh', [], { env: { PATH: `${realWorkerBin}:${realBin}:/usr/bin:/bin` } })
    expect(stdout.trim()).toBe(`PATH=${realBin}:/usr/bin:/bin`)
  })

  it('Settings.save() clears pending sync retry and pauses sync:<id> when sync is disabled, and concurrent SettingsConflict preserves winner ready health', async () => {
    runtimeHost = await startRuntime()
    const { settings, store } = runtimeHost.runtime
    await vi.waitFor(() => expect(runtimeHost!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
    await runtimeHost.runtime.idle()

    // 1) Concurrent sync winner preserves 'ready' health when loser hits SettingsConflict.
    let resolveFirst!: (v: unknown) => void
    let resolveSecond!: (v: unknown) => void
    const firstPromise = new Promise(r => { resolveFirst = r })
    const secondPromise = new Promise(r => { resolveSecond = r })
    vi.mocked(Commands.prototype.lark)
      .mockImplementationOnce(() => firstPromise as never)
      .mockImplementationOnce(() => secondPromise as never)
    const sync1 = settings.sync('feishu')
    const sync2 = settings.sync('feishu')
    resolveSecond({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
    await expect(sync2).resolves.toMatchObject({ allowed: expect.arrayContaining([expect.objectContaining({ id: 'ou_bob' })]) })
    expect(runtimeHost.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' })
    resolveFirst({ users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false })
    await expect(sync1).rejects.toThrow(SettingsConflict)
    expect(runtimeHost.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' })

    // 2) Failed sync followed by clearing syncChat clears retry timer and sets sync:feishu to paused.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockRejectedValueOnce(new Error('network down'))
    await expect(settings.sync('feishu')).rejects.toThrow('network down')
    expect(runtimeHost.runtime.health['sync:feishu']).toMatchObject({ state: 'error' })
    const callsBefore = lark.mock.calls.length
    const policy = store.settings().policy
    await settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, syncChat: '' } } },
      store.blockRevision('policy'), 'panel')
    expect(runtimeHost.runtime.health['sync:feishu']).toMatchObject({ state: 'paused', detail: 'Sync disabled' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(lark.mock.calls.length).toBe(callsBefore)
  })

  it('settings-history labels feishu.chats changes by chatId instead of listen', () => {
    const dir = tempDir('history-chats-')
    const store = new Store(join(dir, 'db.sqlite'))
    const sources = new SourceRegistry(() => store.settings())
    sources.register(feishuKind)
    const base = store.settings()
    store.saveSettings(base)
    store.saveSettings({
      ...base,
      sources: { ...base.sources, feishu: { enabled: true, config: { chats: [{ chatId: 'oc_room1', listen: 'all' }] } } },
    })
    const history = policyHistory(store, sources, 'v')
    expect(history.items[0]?.changes).toEqual([
      { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_room1'] },
    ])
    store.close()
  })

  it('readAdmissionImage resolves relative saved_path against temp directory and GithubAccountsSchema rejects .. segments', async () => {
    const dir = tempDir('img-rel-')
    const ctx = new Context()
    const saveImage = vi.fn().mockResolvedValue({ attachmentId: 'a1', mediaType: 'image/png', bytes: 4, width: 1, height: 1 })
    ctx.reflect.provide('attachments', { saveImage, imageLimits: { maxImageBytes: 100, maxMessageImageBytes: 100 } })
    ctx.reflect.provide('llm', { resolveModelInfo: vi.fn().mockResolvedValue({ inputModalities: ['image'] }) })
    const agent = { ctx, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, options: {} } as unknown as Agent
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    vi.spyOn(Commands.prototype, 'lark').mockImplementation(async (_args, cwd) => {
      await writeFile(join(cwd!, 'image.png'), 'data')
      return { saved_path: './image.png' }
    })
    const res = await readAdmissionImage(agent, commands, { triggerId: 't1', chatId: 'oc_1', messageId: 'om_1' },
      '![img](img_1)', 'img_1', dir, new AbortController().signal)
    expect(res.image.attachmentId).toBe('a1')

    expect(() => GithubAccountsSchema.parse({ repository: '../other', cli: 'gh' })).toThrow()
    expect(() => GithubAccountsSchema.parse({ repository: 'acme/..', cli: 'gh' })).toThrow()
    expect(() => GithubAccountsSchema.parse({ repository: './repo', cli: 'gh' })).toThrow()
    expect(GithubAccountsSchema.parse({ repository: 'acme/.github', cli: 'gh' }).repository).toBe('acme/.github')
  })

  it('dsh-superagent wraps tmux with /bin/sh -c, bypasses HTTP_PROXY in state(), ignores ESRCH in stop(), and fails fast on immediate exit', async () => {
    const root = tempDir('ops-script-')
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'bin'))
    copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent'), join(root, 'scripts', 'dsh-superagent'))
    const prog = (name: string, body: string) => writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    prog('dsh', 'exit 0')
    prog('ps', 'exit 0')
    // Fake tmux runs a short-lived background process that exits immediately and prints its PID as pane_pid.
    prog('tmux', `for a in "$@"; do printf '%s\\n' "$a"; done >> '${root}/tmux.log'; echo --- >> '${root}/tmux.log'
case "$1" in
  has-session) exit 1 ;;
  new-*) /bin/sh -c 'exit 1' & echo $! ;;
esac`)
    const runOps = (args: string[], extraEnv: Record<string, string> = {}) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      execFile('python3', [join(root, 'scripts', 'dsh-superagent'), ...args],
        { env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DSH_SUPERAGENT_PROFILE: '', DSH_SUPERAGENT_URL: '', ...extraEnv }, timeout: 10_000 },
        (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }))
    })

    // 1) Immediate pane exit fails fast (< 3s despite --timeout 20) and tmux uses /bin/sh -c.
    const startedAt = Date.now()
    const failed = await runOps(['start', '--timeout', '20'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('exited before becoming ready')
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    const tmuxArgs = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').find(c => c.startsWith('new-session'))!.split('\n')
    expect(tmuxArgs).toEqual(expect.arrayContaining(['/bin/sh', '-c']))

    // 2) state() bypasses HTTP_PROXY / HTTPS_PROXY.
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ health: { runtime: { state: 'ready', detail: '' } }, setup: { problem: null, feishuProblem: null } }))
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' })
    try {
      prog('ps', `echo "${sleeper.pid} node node /opt/dsh --profile superagent --no-open"`)
      const st = await runOps(['status', '--url', url], { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' })
      expect(st.code).toBe(0)
    } finally { sleeper.kill() }

    // 3) stop() ignores ProcessLookupError if process disappears between ps and os.kill.
    prog('ps', `if [ "$1" = -ax ]; then echo "999999 node node /opt/dsh --profile superagent --no-open"; fi`)
    const stopped = await runOps(['stop', '--stop-timeout', '2'])
    expect(stopped.code).toBe(0)
  }, 20_000)
})
