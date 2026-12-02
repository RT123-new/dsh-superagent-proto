// @vitest-environment jsdom
/** Comprehensive UI tests for Next-Wave Markdown balanced parens (B6), windowed Ticket inputs & spend telemetry, Execution budget/rearm, Overview bulk dismiss, and Deployment maintenance in EN & ZH. */
import { describe, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { inlines, linkify } from '../src/client/markdown.ts'
import { at, click, field, mount, text, type, usePanel } from './fixtures/panel.tsx'
import { actor, MEMBER, server } from './fixtures/panel-server.ts'

usePanel()

describe('B6: markdown.ts balanced parentheses in markdown links and bare URLs', () => {
  it('preserves one-level balanced parentheses in [label](url) and bare URLs while excluding surrounding punctuation', () => {
    expect(inlines('See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and [Docs](https://example.com/path_(v2)).')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'Wiki', url: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { kind: 'text', text: ' and ' },
      { kind: 'link', text: 'Docs', url: 'https://example.com/path_(v2)' },
      { kind: 'text', text: '.' },
    ])

    expect(linkify('Read (https://en.wikipedia.org/wiki/Foo_(bar)) and https://example.com/a_(1).')).toEqual([
      { kind: 'text', text: 'Read (' },
      { kind: 'link', text: 'en.wikipedia.org/wiki/Foo_(bar)', url: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { kind: 'text', text: ') and ' },
      { kind: 'link', text: 'example.com/a_(1)', url: 'https://example.com/a_(1)' },
      { kind: 'text', text: '.' },
    ])
  })
})

describe('B6 & C5: TicketPage delivered input windowing and per-ticket spend telemetry', () => {
  it('windows delivered inputs to 50 with Show earlier expansion and renders per-ticket usage telemetry', async () => {
    const base = server.ticketDetails.t1!
    const manyDelivered = Array.from({ length: 65 }, (_, i) => ({
      id: `in-${i}`,
      kind: 'trigger' as const,
      triggerId: `tr-${i}`,
      at: new Date(Date.parse('2026-09-23T00:00:00Z') - i * 60_000).toISOString(),
      delivered: true,
      trigger: { id: `tr-${i}`, actor: actor('feishu', MEMBER), human: true, preview: `delivered item #${i}`, thread: 'feishu:oc_1:om_root' },
    }))
    server.ticketDetails.t1 = {
      ...base,
      inputs: manyDelivered,
      usage: { tokens: 12345, costUsd: 0.1234, calls: 7 },
    }
    at({ page: 'execution', id: 't1' })
    await mount(en)

    // Usage telemetry visible
    expect(text()).toContain('12,345 tokens · $0.1234 · 7 calls')

    // Open delivered inputs disclosure
    await click(en.deliveredInputs.replace('{count}', '65'))
    expect(text()).toContain('delivered item #0')
    expect(text()).toContain('delivered item #49')
    expect(text()).not.toContain('delivered item #50')
    expect(text()).toContain('Show earlier (15)')

    // Expand remaining 15
    await click('Show earlier (15)')
    expect(text()).toContain('delivered item #64')
    expect(text()).not.toContain('Show earlier')
  })
})

describe('B3 & C5: ExecutionStatus bulk rearm & expired-window single rearm + ExecutionSettings budget controls', () => {
  it('supports bulk Rearm eligible and requires explicit checkbox acknowledgement for expired-window reply rearm', async () => {
    server.blockedEffects = [
      { kind: 'relay', key: 'r-ok', class: 'transient', attempts: 3, since: '2026-09-23T00:00:00Z', attemptUnknown: false, generation: 1 },
      { kind: 'reply', key: 'r-exp', class: 'unknown', attempts: 2, since: '2026-09-23T00:00:00Z', attemptUnknown: true, expiredWindow: true, generation: 2 },
    ]
    at({ page: 'execution' })
    await mount(en)

    // Bulk rearm eligible clears the non-unknown row while preserving the expired-window row
    expect(text()).toContain(en.rearmEligible)
    await click(en.rearmEligible)
    await click(en.confirm)
    expect(server.requests.some(r => r.path === 'effects/rearm-all' && r.method === 'POST')).toBe(true)
    expect(server.blockedEffects.map(e => e.key)).toEqual(['r-exp'])

    // Expired-window row renders explicit acknowledgement checkbox and disables Rearm until checked
    expect(text()).toContain(en.blockedEffectExpiredWindow)
    const rearmBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes(en.rearmEffect)) as HTMLButtonElement
    expect(rearmBtn.disabled).toBe(true)

    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox).toBeTruthy()
    await click(checkbox)
    expect(rearmBtn.disabled).toBe(false)

    await click(rearmBtn)
    await click(en.confirm)
    const rearmReq = server.requests.find(r => r.path === 'effects/reply/rearm' && r.method === 'POST')
    expect(rearmReq?.body).toEqual({
      key: 'r-exp',
      expectedGeneration: 2,
      acknowledgeUnknownOutcome: true,
      acknowledgeExpiredWindow: true,
    })
    expect(server.blockedEffects).toEqual([])
  })

  it('displays live daily/all-time spend readout and saves budget limits in ExecutionSettings', async () => {
    server.budget.today = { ...server.budget.today, tokens: 4500, costUsd: 0.045, calls: 9 }
    server.budget.allTime = { tokens: 90000, costUsd: 0.9, calls: 120 }
    at({ page: 'settings', query: { group: 'execution' } })
    await mount(en)

    expect(text()).toContain('4,500 tokens · $0.0450 · 9 calls')
    expect(text()).toContain('90,000 tokens · $0.9000 · 120 calls')

    await type(field<HTMLInputElement>(en.dailyTokenLimitLabel), '50000')
    await type(field<HTMLInputElement>(en.dailyCostUsdLimitLabel), '5.5')
    await type(field<HTMLInputElement>(en.perTicketTokenLimitLabel), '10000')
    await click(en.save)

    const saveReq = server.requests.find(r => r.path === 'settings/executor' && r.method === 'PUT')
    expect(saveReq?.body).toMatchObject({
      value: { dailyTokenLimit: 50000, dailyCostUsdLimit: 5.5, perTicketTokenLimit: 10000 },
    })
  })
})

describe('C5: OverviewPage bulk Dismiss all for unavailable Evals', () => {
  it('shows Dismiss all only when 2+ eval-unavailable problems exist and dismisses them via POST decisions/dismiss-all', async () => {
    // Only 1 unavailable by default -> button hidden
    at({ page: 'overview' })
    await mount(en)
    expect(text()).not.toContain(en.dismissAllUnavailable)

    // 2 unavailable -> button appears and triggers bulk dismiss
    server.unavailable = [
      { decisionId: 'u1', triggerId: 'e3' },
      { decisionId: 'u2', triggerId: 'e4' },
    ]
    await mount(en)
    expect(text()).toContain(en.dismissAllUnavailable)
    await click(en.dismissAllUnavailable)
    await click(en.confirm)

    expect(server.requests.some(r => r.path === 'decisions/dismiss-all' && r.method === 'POST')).toBe(true)
    expect(server.unavailable).toEqual([])
  })
})

describe('C5: DeploymentPage Operations & Maintenance controls (EN & ZH)', () => {
  it.each([
    ['en', en] as const,
    ['zh', zh] as const,
  ])('runs backup, DB prune preview/apply, workspace GC preview/apply, and redacted diagnostics export in %s', async (_lang, dict) => {
    const createObjectURL = vi.fn(() => 'blob:mock-diag')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))

    at({ page: 'settings', query: { group: 'deployment' } })
    await mount(dict)

    expect(text()).toContain(dict.maintenanceTitle)

    // 1. Create Database Backup
    await click(dict.backupCreate)
    expect(server.requests.some(r => r.path === 'store/backup' && r.method === 'POST')).toBe(true)
    expect(text()).toContain('orchestrator-20260923T000000000Z.sqlite')

    // 2. Preview & Prune Old Records
    await click(dict.pruneDbPreview)
    expect(server.requests.some(r => r.path === 'store/prune' && (r.body as { dryRun?: boolean })?.dryRun === true)).toBe(true)
    expect(text()).toContain(dict.pruneModePreview)

    await click(dict.pruneDbRun)
    await click(dict.confirm)
    expect(server.requests.some(r => r.path === 'store/prune' && (r.body as { dryRun?: boolean })?.dryRun === false)).toBe(true)
    expect(text()).toContain(dict.pruneModeApplied)

    // 3. Zero days is an explicit immediate eligibility window, not the default fourteen days.
    await type(field<HTMLInputElement>(dict.pruneWsDaysLabel), '0')
    await click(dict.pruneWsPreview)
    expect(server.requests.find(r => r.path === 'executor/prune-workspaces' && (r.body as { dryRun?: boolean })?.dryRun === true)?.body)
      .toEqual({ olderThanDays: 0, dryRun: true })

    await click(dict.pruneWsRun)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(dict.pruneWsConfirm.replace('{days}', '0'))
    expect(server.requests.some(r => r.path === 'executor/prune-workspaces' && (r.body as { dryRun?: boolean })?.dryRun === false)).toBe(false)
    await click(dict.confirm)
    expect(server.requests.find(r => r.path === 'executor/prune-workspaces' && (r.body as { dryRun?: boolean })?.dryRun === false)?.body)
      .toEqual({ olderThanDays: 0, dryRun: false })

    // 4. Download Redacted Diagnostics
    await click(dict.diagnosticsDownload)
    expect(server.requests.some(r => r.path === 'diagnostics/export' && r.method === 'GET')).toBe(true)
    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-diag')
  })
})
