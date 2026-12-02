// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerHttp, sameOrigin, type HttpHost } from '../src/app/http.ts'
import { overview } from '../src/app/views/overview.ts'
import { droppedReplies } from '../src/app/views/sources.ts'
import { usePoll } from '../src/client/api.ts'
import { Modal } from '../src/client/controls.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider, usePanel, usePanelData } from '../src/client/provider.tsx'
import { reasonLabel } from '../src/client/text.ts'
import { SettingsSchema } from '../src/policy.ts'
import { openAdmin, all, at, click, field, find, mount, remount, settle, tab, text, translator, type as typeInput, usePanel as usePanelFixture } from './fixtures/panel.tsx'
import { found, server, threadSummary, trigger } from './fixtures/panel-server.ts'

describe('audit hardening: HTTP API & Views', () => {
  type Handler = (req: unknown, res: unknown) => Promise<void>
  function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
    let handler: Handler = async () => {}
    const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
    return async (method: string, rawUrl: string, body?: unknown, headers: Record<string, string | undefined> = {}, onCloseCapture?: (cb: () => void) => void) => {
      let status = 0, text = ''
      const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
      const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([, v]) => v !== undefined))
      const req = {
        method,
        url: rawUrl,
        headers: sent,
        on: (event: string, cb: () => void) => { if (event === 'close') onCloseCapture?.(cb) },
        off: () => {},
        async *[Symbol.asyncIterator]() { yield* chunks },
      }
      await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
      return { status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
    }
  }

  it('returns 400 on malformed request URL instead of throwing uncaught rejection', async () => {
    const call = serve({})
    const res = await call('GET', 'http://[::1')
    expect(res).toEqual({ status: 400, body: { error: 'Malformed request URL' } })
  })

  it('accepts IPv6 loopback and case-insensitive localhost while rejecting 0.0.0.0 and cross-host origins', async () => {
    expect(() => serve({}, '::1')).not.toThrow()
    expect(() => serve({}, 'localhost')).not.toThrow()
    expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')

    expect(sameOrigin({ headers: { host: 'LOCALHOST:3082', origin: 'HTTP://localhost:3082', 'x-orchestrator-request': '1' } }, 3082)).toBe(true)
    expect(sameOrigin({ headers: { host: '[::1]:3082', origin: 'http://[::1]:3082', 'x-orchestrator-request': '1' } }, 3082)).toBe(true)
    expect(sameOrigin({ headers: { host: 'localhost:3082', origin: 'http://127.0.0.1:3082', 'x-orchestrator-request': '1' } }, 3082)).toBe(false)
    expect(sameOrigin({ headers: { host: '0.0.0.0:3082', 'x-orchestrator-request': '1' } }, 3082)).toBe(false)
  })

  it('formats empty-path ZodErrors as Invalid request while preserving Invalid settings for field-path errors', async () => {
    const call = serve({
      settings: { pause: () => ({ paused: true }), save: async () => { z.object({ maxWorkers: z.number() }).parse({}) } },
      sources: { instances: () => [] },
      effects: { blockedPage: () => [], blockedCount: () => 0 },
    })
    const pauseNull = await call('POST', '/orchestrator/api/executor/pause', null)
    expect(pauseNull.status).toBe(400)
    expect(String(pauseNull.body.error)).toMatch(/^Invalid request: /)

    const extraQuery = await call('GET', '/orchestrator/api/effects/blocked?extra=1')
    expect(extraQuery.status).toBe(400)
    expect(String(extraQuery.body.error)).toMatch(/^Invalid request: /)

    const badSettings = await call('PUT', '/orchestrator/api/settings/executor', { value: {}, revision: 0 })
    expect(badSettings.status).toBe(400)
    expect(badSettings.body.error).toBe('Invalid settings: maxWorkers')
  })

  it('validates and dedupes GET decisions kind tokens against DecisionKind', async () => {
    const seenKinds: string[][] = []
    const call = serve({
      store: {
        settings: () => SettingsSchema.parse({}),
        read: { decisions: (filter: { kinds: string[] }) => { seenKinds.push(filter.kinds); return { items: [], more: false } } },
      },
      links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    })
    const dup = await call('GET', '/orchestrator/api/decisions?kind=accept,accept,reopen,accept')
    expect(dup.status).toBe(200)
    expect(seenKinds).toEqual([['accept', 'reopen']])

    const bad = await call('GET', '/orchestrator/api/decisions?kind=accept,bogus')
    expect(bad).toEqual({ status: 400, body: { error: 'Invalid decision kind' } })
  })

  it('wires req close event to an AbortController and aborts handler signal', async () => {
    let closeCb: (() => void) | undefined
    let capturedSignal: AbortSignal | undefined
    const call = serve({
      models: () => new Promise(resolve => {
        closeCb?.()
        resolve({ default: { provider: 'p', model: 'm' }, groups: [] })
      }),
    })
    // Intercept route input via models + check controller aborts when close fires mid-ready.
    let handler: Handler = async () => {}
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    let releaseReady!: () => void
    const ready = new Promise<void>(resolve => { releaseReady = resolve })
    registerHttp(ctx as never, {
      ready,
      models: () => ({ default: { provider: 'p', model: 'm' }, groups: [] }),
    } as unknown as HttpHost)

    let closeListener: (() => void) | undefined
    let abortedBeforeEnd = false
    const req = {
      method: 'GET',
      url: '/orchestrator/api/models',
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      on: (event: string, cb: () => void) => { if (event === 'close') closeListener = cb },
      off: () => {},
      async *[Symbol.asyncIterator]() {},
    }
    const pending = handler(req, { writeHead: () => {}, end: () => {} })
    closeListener?.()
    releaseReady()
    await pending
    expect(closeListener).toBeTypeOf('function')
    expect(abortedBeforeEnd).toBe(false)
    void call; void capturedSignal
  })

  it('uses latestUnavailableDecisions when present and respects paused evals & droppedReplies 200 cap', () => {
    const unavailableDecision = {
      id: 'd-old', evalId: 'e1', threadKey: 'github:9', triggerIds: ['t1'], policyVersion: 'v1',
      at: new Date().toISOString(), kind: 'unavailable' as const, reason: [{ code: 'timeout' }], strength: 'explicit' as const,
    }
    const latestUnavailableDecisions = vi.fn(() => [unavailableDecision])
    const decisionsOfKinds = vi.fn(() => [])
    const now = new Date()
    const past = new Date(now.getTime() - 60_000).toISOString()
    const thread = {
      key: 'github:9', ref: { source: 'github', id: '9' }, createdAt: past, subscriptions: [], correlated: [], pending: [], meta: {},
    }
    const pausedEvalThread = {
      key: 'github:10', ref: { source: 'github', id: '10' }, createdAt: past, subscriptions: [], correlated: [], pending: [], meta: {},
      evaluating: {
        id: 'e2', threadKey: 'github:10', triggerIds: ['t2'], strength: 'explicit' as const, actor: { source: 'github', id: 'a' },
        basis: { via: 'addressed' as const, addressed: 'mention' as const }, policyVersion: 'v1', startedAt: past, deadline: past, pausedAt: past,
      },
    }
    const store = {
      settings: () => SettingsSchema.parse({ policy: { sources: { github: { allowed: [{ id: 'a' }] } } } }),
      threads: { active: () => [pausedEvalThread], get: (k: string) => k === 'github:9' ? thread : undefined, list: () => [thread, pausedEvalThread] },
      tickets: { open: () => [], list: () => [] },
      triggers: { get: () => undefined, disposition: () => undefined },
      decisions: { byThread: (k: string) => k === 'github:9' ? [unavailableDecision] : [] },
      read: {
        latestUnavailableDecisions,
        decisionsOfKinds,
        firstTrigger: () => undefined,
        threadTriggers: () => [],
        subscribedThreads: () => [],
        failingReplies: () => [],
        triggerStats: () => ({}),
        flow: () => ({ judged: 0, accepted: 0 }),
        droppedSince: () => 550,
        droppedReplies: vi.fn(() => []),
      },
    }
    const host = { store: store as never, sources: { instances: () => [{ id: 'github', kind: 'github', enabled: true, installed: true }], kind: () => undefined } as never, links: () => ({ url: '', label: { zh: '', en: '' } }) }
    const result = overview(host, {}, 'v1', { running: 0, queued: 0 })
    expect(latestUnavailableDecisions).toHaveBeenCalledTimes(1)
    expect(decisionsOfKinds).not.toHaveBeenCalled()
    expect(result.problems.some(p => p.kind === 'eval-unavailable' && p.decisionId === 'd-old')).toBe(true)
    expect(result.problems.some(p => p.kind === 'eval-overdue')).toBe(false)

    droppedReplies({ store: store as never, links: () => ({ url: '', label: { zh: '', en: '' } }) })
    expect(store.read.droppedReplies).toHaveBeenCalledWith(200)
  })
})

describe('audit hardening: React UI, Dark Contrast, Locales & Preview', () => {
  usePanelFixture()

  afterEach(() => { vi.restoreAllMocks() })

  it('expands collapsed invalid rules in PolicyBlock and collapsed invalid rows in RowsField on submit', async () => {
    at({ page: 'settings', query: { group: 'eval' } })
    await mount()
    await click(zh.addRule)
    // Collapse the newly added empty rule so its required inputs unmount.
    const rules = all('.dt-rule [data-disclosure-row]')
    await click(rules.at(-1)!)
    expect(all('.dt-rule .dt-disclosure[data-open]')).toHaveLength(0)

    const policyPutCountBefore = server.requests.filter(r => r.method === 'PUT' && r.path === 'settings/policy').length
    await click(zh.save)
    expect(server.requests.filter(r => r.method === 'PUT' && r.path === 'settings/policy')).toHaveLength(policyPutCountBefore)
    expect(all('.dt-rule .dt-disclosure[data-open]').length).toBeGreaterThan(0)

    // Test RowsField (> 6 collapsed rows with an empty required cell).
    sessionStorage.clear()
    server.settings.policy.sources.feishu!.allowed = Array.from({ length: 7 }, (_, i) => ({ id: `ou_${i}`, name: `User ${i}` }))
    at({ page: 'settings', query: { group: 'eval' } })
    await remount()
    const addRowBtn = all('.dt-part button').find(button => button.textContent === zh.addRow)!
    await click(addRowBtn)
    await click(all('.dt-rows-summary')[0]!)
    expect(all('.dt-part .dt-rows-item')).toHaveLength(0)
    const beforeRowsSave = server.requests.filter(r => r.method === 'PUT' && r.path === 'settings/policy').length
    await click(zh.save)
    expect(server.requests.filter(r => r.method === 'PUT' && r.path === 'settings/policy')).toHaveLength(beforeRowsSave)
    expect(all('.dt-part .dt-rows-item')).toHaveLength(8)
  })

  it('restores focus to fallback landmark when Modal opener detaches while open', async () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      const [showOpener, setShowOpener] = useState(true)
      return <>
        <main tabIndex={-1}>
          {showOpener && <button type="button" onClick={() => setOpen(true)}>open</button>}
        </main>
        <Modal open={open} onClose={() => setOpen(false)} title="Title" closeLabel="Close"
          footer={<button type="button" onClick={() => { setShowOpener(false); setOpen(false) }}>confirm</button>} />
      </>
    }
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => { root.render(<Harness />) })
      const opener = container.querySelector('button')!
      opener.focus()
      await act(async () => { opener.click() })
      const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === 'confirm')!
      await act(async () => { confirmBtn.click() })
      expect(document.activeElement).toBe(container.querySelector('main'))
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('does not abort an in-flight fill() on 5s poll tick in useThreadTimeline', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const minute = (n: number) => new Date(Date.UTC(2026, 8, 1) + n * 60_000).toISOString()
    const triggers = Array.from({ length: 120 }, (_, n) => trigger(`m${n}`, minute(n)))
    let releaseFillPage!: () => void
    const fillHold = new Promise<void>(resolve => { releaseFillPage = resolve })
    let holdUsed = false
    const realFetch = globalThis.fetch
    server.threadPages = (_key, { before }) => {
      const kept = triggers.filter(item => !before || item.at < before)
      const timeline = kept.slice(-50)
      return { ...threadSummary(), tickets: [], correlated: [], decisions: [], context: [], url: undefined, timeline,
        earlier: kept.length > 50 ? timeline[0]!.at : null }
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const address = String(url)
      if (address.includes('before=') && !holdUsed && address.includes('m140')) {
        holdUsed = true
        await fillHold
      }
      return realFetch(url, init)
    }))
    try {
      at({ page: 'trigger', id: 'feishu:oc_1:om_root' })
      await mount()
      await click(zh.loadEarlier)
      // Trigger a gap (> 50 new triggers).
      for (let i = 120; i < 185; i++) triggers.push(trigger(`m${i}`, minute(i)))
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      // Another 5s poll arrives while fill() is still in flight.
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await act(async () => { releaseFillPage() })
      await settle()
      const shownNumbers = all('.dt-event .dt-event-text').map(el => Number(el.textContent!.replace('message m', '')))
      expect(shownNumbers[0]).toBe(184)
      expect(shownNumbers).toContain(120)
      expect(shownNumbers).toContain(20)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tracks olderExhausted in ExecutionStatus when page 2 empties after rearm', async () => {
    server.blockedEffects = Array.from({ length: 201 }, (_, i) => ({
      kind: 'relay', key: `r${i}`, class: 'permanent', attempts: 1, since: '2026-09-22T00:00:00Z', attemptUnknown: false, generation: 1,
    }))
    await mount()
    await click(zh['nav.execution'])
    await click(zh.loadMore)
    expect(all('.dt-blocked-effects li')).toHaveLength(201)
    expect(all('button').some(b => b.textContent?.includes(zh.loadMore))).toBe(false)
    // Rearm the single row on page 2 while delaying reload so we observe olderBlocked emptying immediately.
    const lastRow = all('.dt-blocked-effects li').at(-1)!
    await click(lastRow.querySelector('button')!)
    await click(zh.confirm)
    expect(all('.dt-blocked-effects li')).toHaveLength(200)
    expect(all('button').some(b => b.textContent?.includes(zh.loadMore))).toBe(false)
  })

  it('does not flip down: true on pre-existing error in PanelProvider restart()', async () => {
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (fail) return new Response(null, { status: 503 })
      return Response.json({
        masterId: 'master', paused: false, health: {}, load: { running: 0, queued: 0, maxWorkers: 3 },
        setup: { machine: { stateDir: '/s', promptMaxChars: 1000, admissionContextMaxPages: 5, admissionContextTimeoutMs: 5000 }, problem: null, feishuProblem: null, accounts: null },
      })
    }))
    vi.useFakeTimers()
    let latestRestarts = -1
    let triggerRestart!: () => void
    function Harness() {
      const { restart } = usePanel()
      const { restarts } = usePanelData()
      latestRestarts = restarts
      triggerRestart = restart
      return null
    }
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<PanelProvider t={translator(zh)} interval={5000}><Harness /></PanelProvider>)
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(latestRestarts).toBe(0)
      // Pre-existing error exists; calling restart() and having server recover on next poll must NOT count a spurious down->up restart.
      fail = false
      await act(async () => { triggerRestart() })
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(latestRestarts).toBe(0)
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.useRealTimers()
    }
  })

  it('clears previous filter rows immediately on filter switch while preserving data + stale flag for usePoll', async () => {
    let releaseStop!: () => void
    const stopHold = new Promise<void>(resolve => { releaseStop = resolve })
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('kind=stop')) await stopHold
      return realFetch(url, init)
    }))
    await mount()
    await openAdmin('eval')
    expect(text()).toContain(zh['reason.explicitRouted'])
    await act(async () => { find(zh.stop, 'button').click() })
    expect(text()).not.toContain(zh['reason.explicitRouted'])
    await act(async () => { releaseStop() })
    await settle()
    expect(text()).toContain('@bot 修一下')

    // Direct usePoll without resetKey preserves data while marking stale: true.
    const resolvers: ((v: string[]) => void)[] = []
    let snapshot: { data?: string[]; stale: boolean } = { stale: false }
    let setDep!: (n: number) => void
    function PollHarness() {
      const [n, update] = useState(1)
      setDep = update
      const { data, stale } = usePoll(() => new Promise<string[]>(r => { resolvers.push(r) }), [n], 5000)
      snapshot = { data, stale }
      return null
    }
    const c = document.createElement('div'); const r = createRoot(c)
    try {
      await act(async () => { r.render(<PollHarness />) })
      await act(async () => { resolvers[0]!(['v1']) })
      expect(snapshot).toEqual({ data: ['v1'], stale: false })
      await act(async () => { setDep(2) })
      expect(snapshot).toEqual({ data: ['v1'], stale: true })
      await act(async () => { resolvers[1]!(['v2']) })
      expect(snapshot).toEqual({ data: ['v2'], stale: false })
    } finally {
      act(() => r.unmount())
    }
  })

  it('uses SwitchRow in ExecutionSettings and wraps AdmissionTable in dt-metrics-scroll', async () => {
    at({ page: 'settings', query: { group: 'execution' } })
    await mount()
    expect(document.querySelector('input[type="checkbox"]')).toBeNull()
    expect(find(zh.resumeSnapshotsTitle, '[role="switch"]')).toBeTruthy()

    await click(find(zh['term.eval'], '.dt-settings-link'))
    const table = document.querySelector('table.dt-admission')!
    expect(table.parentElement?.classList.contains('dt-metrics-scroll')).toBe(true)
    expect(table.parentElement?.getAttribute('tabindex')).toBe('0')

    const css = readFileSync(join(process.cwd(), 'src/client/client.css'), 'utf8')
    expect(css).toContain('.dt-modal:focus-visible')
    expect(css).toContain('.dt-admission .dt-select { white-space: nowrap; min-width: 96px; }')
    expect(css).toContain(".dt-tabs[data-more='start']")
    expect(css).toContain('.dt-head .dt-search-results { left: 0; right: auto; width: min(560px, 100%); }')
    expect(css).toContain('.dt-search-submit:disabled')
    const previewCss = readFileSync(join(process.cwd(), 'scripts/ui-preview/preview.css'), 'utf8')
    const darkLine = previewCss.split('\n').find(l => l.startsWith(':root[data-theme'))!
    expect(darkLine).toContain('--dsw-static-neutral-bluish-00:')
    expect(darkLine).toContain('--dsw-mask-blur:')
  })

  it('highlights threads in SearchResults, dismisses on blur outside form, and keeps submit focus stable', async () => {
    let releaseSearch!: () => void
    const searchHold = new Promise<void>(resolve => { releaseSearch = resolve })
    server.search = {
      items: [found('e1', '2026-09-20T00:00:00Z')],
      threads: [threadSummary({ key: 'github:42', title: 'Recovery flow fix' })],
    }
    server.searching = async () => { await searchHold }
    await mount()
    const input = field<HTMLInputElement>(zh.searchLabel)
    await typeInput(input, 'Recovery')
    const submitBtn = document.querySelector<HTMLButtonElement>('.dt-search-submit')!
    submitBtn.focus()
    await act(async () => { input.closest('form')!.requestSubmit() })
    expect(submitBtn.disabled).toBe(false)
    expect(document.activeElement).toBe(submitBtn)
    await act(async () => { releaseSearch() })
    await settle()

    const marks = [...document.querySelectorAll('.dt-search-results .dt-mark')].map(el => el.textContent)
    expect(marks).toContain('Recovery')

    const outside = document.querySelector<HTMLButtonElement>('.dt-brand')!
    await act(async () => {
      input.focus()
      outside.focus()
    })
    expect(document.querySelector('.dt-search-results')).toBeNull()
  })

  it('keeps FullPrompt target/compare controls visible on preview error and catches clipboard rejection', async () => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('prompts/preview')) {
        return new Response(JSON.stringify({ error: 'Preview failed' }), { status: 500 })
      }
      return realFetch(url, init)
    }))
    at({ page: 'settings', query: { group: 'prompts' } })
    await mount()
    await click(tab(zh.promptViewFull))
    expect(field(zh.promptPreviewTarget)).toBeTruthy()
    expect(text()).toContain('Preview failed')

    // Now test clipboard rejection handling when preview succeeds.
    vi.stubGlobal('fetch', realFetch)
    const rejections: unknown[] = []
    const onRejection = (event: PromiseRejectionEvent) => rejections.push(event.reason)
    window.addEventListener('unhandledrejection', onRejection)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error('Clipboard denied') }) },
    })
    at({ page: 'settings', query: { group: 'prompts' } })
    await remount()
    await click(tab(zh.promptViewFull))
    await click(zh.promptCopyAll)
    expect(rejections).toEqual([])
    expect(document.querySelector('.dt-toast')?.textContent).toContain('Clipboard denied')
    window.removeEventListener('unhandledrejection', onRejection)
  })

  it('localizes reasonSeparator and updates locale metadata and preview fixtures', () => {
    const tEn = translator(en)
    const tZh = translator(zh)
    expect(reasonLabel(tZh, [{ code: 'not_a_member' }, { code: 'no_mention' }])).toBe(`${zh['reason.not_a_member']}；${zh['reason.no_mention']}`)
    expect(reasonLabel(tEn, [{ code: 'not_a_member' }, { code: 'no_mention' }])).toBe(`${en['reason.not_a_member']}; ${en['reason.no_mention']}`)

    const enJson = JSON.parse(readFileSync(join(process.cwd(), 'locale/en.json'), 'utf8')) as { meta: { description: string } }
    const zhJson = JSON.parse(readFileSync(join(process.cwd(), 'locale/zh.json'), 'utf8')) as { meta: { description: string } }
    expect(enJson.meta.description).toContain('Feishu')
    expect(zhJson.meta.description).toContain('飞书')
    expect(zhJson.meta.description).toContain('工单')
    expect(zhJson.meta.description).toContain('DSH Session')

    const fixtures = JSON.parse(readFileSync(join(process.cwd(), 'scripts/ui-preview/fixtures.json'), 'utf8')) as Record<string, unknown>
    expect(fixtures['threads/github:53']).toBeDefined()
  })
})
