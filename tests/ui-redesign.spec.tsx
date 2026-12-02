// @vitest-environment jsdom
/** Screenshot-led navigation and truthful usage display. Existing suites cover the retained settings/actions. */
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { parseRoute, primaryTab } from '../src/client/route.ts'
import { all, at, click, find, mount, openAdmin, openSettings, settle, tab, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it.each([en, zh])('opens a grouped settings home with real destinations in $lang', async dict => {
  await mount(dict)
  expect(all('.dt-workspace-nav [role="tab"]').map(item => item.textContent)).toEqual([
    dict['nav.overview'], dict['nav.execution'], dict['nav.trigger'], dict['nav.settings'], dict['nav.admin'],
  ])
  await click(tab(dict['nav.settings']))
  expect(document.querySelector('h1')?.textContent).toBe(dict['workspaceTitle.settings'])
  expect(all('.dt-preference-row').map(item => item.getAttribute('aria-label'))).toEqual([
    dict.settingsConnections, dict.settingsPermissions, dict.settingsExecution, dict.settingsAdmin,
  ])
  expect(text()).toContain('acme/widgets')
  expect(text()).toContain(dict.settingsHostPreferences)
  expect(document.querySelector('meter')).toBeNull()
  expect(text()).toContain(dict.settingsUsageNoLimit)
  await click(dict.settingsConnections)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(dict['settingsGroup.source'])
  await click(dict.settingsHome)
  await click(dict.settingsAdmin)
  expect(tab(dict['nav.admin']).getAttribute('aria-selected')).toBe('true')
  expect(all('.dt-preference-row')).toHaveLength(5)
  await click(dict.adminDeployment)
  expect(text()).toContain(dict.maintenanceTitle)
  expect(tab(dict['nav.admin']).getAttribute('aria-selected')).toBe('true')
  await click(dict.adminHome)
  expect(document.querySelector('.dt-admin-hub')).not.toBeNull()
})

it('preserves existing deep links while selecting their new section and validates new homes', () => {
  for (const route of [
    { page: 'source' }, { page: 'eval', query: { filter: 'stop' } },
    { page: 'settings', query: { group: 'prompts' } }, { page: 'settings', query: { group: 'deployment' } },
  ]) {
    const parsed = parseRoute(route)!
    expect(parsed).toEqual(route)
    expect(primaryTab(parsed)).toBe('admin')
  }
  expect(parseRoute({ page: 'settings' })).toEqual({ page: 'settings', query: { group: 'home' } })
  expect(parseRoute({ page: 'settings', query: { source: 'github' } })).toEqual({ page: 'settings', query: { group: 'source', source: 'github' } })
  expect(parseRoute({ page: 'admin', query: { view: 'metrics', secret: 'discard' } })).toEqual({ page: 'admin', query: { view: 'metrics' } })
  expect(parseRoute({ page: 'admin', query: { view: 'unavailable' } })).toEqual({ page: 'admin', query: undefined })
})

it('retains roving keyboard navigation and marks the associated panel', async () => {
  await mount(en)
  tab(en['nav.overview']).focus()
  await act(async () => { tab(en['nav.overview']).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
  await settle()
  expect(tab(en['nav.admin']).getAttribute('aria-selected')).toBe('true')
  await vi.waitFor(() => expect(document.activeElement).toBe(tab(en['nav.admin'])))
  expect(document.querySelector('main')?.getAttribute('aria-labelledby')).toBe('dt-tab-admin')
  expect(document.querySelector('.dt-skip-link')?.getAttribute('href')).toBe('#dt-page')
})

it('shows actual recorded usage above the token limit and clamps only the meter track', async () => {
  server.settings.executor.dailyTokenLimit = 1000
  server.budget.today.tokens = 1350
  at({ page: 'settings' })
  await mount(en)
  expect(text()).toContain('1,350 recorded tokens')
  expect(text()).toContain('135% of daily token limit')
  const meter = document.querySelector('meter')!
  expect(meter.value).toBe(100)
  expect(meter.getAttribute('aria-valuetext')).toBe('135% of daily token limit')
  await click(en.settingsUsageAction)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(en['settingsGroup.execution'])
})

it('can retry unavailable usage without replacing it with fabricated zeros', async () => {
  server.downPaths = ['budget']
  at({ page: 'settings' })
  await mount(en)
  expect(text()).toContain(en.settingsUsageUnavailable)
  expect(document.querySelector('meter')).toBeNull()
  expect(document.querySelector('.dt-usage-total')).toBeNull()
  server.downPaths = []
  await click(en.retry)
  expect(text()).toContain('1,200 recorded tokens')
  expect(text()).not.toContain(en.settingsUsageUnavailable)
})

it.each([en, zh])('labels unpriced budget and ticket calls without a zero-cost claim in $lang', async dict => {
  server.settings.executor.dailyCostUsdLimit = 1
  server.budget.today = { ...server.budget.today, costUsd: 0, unknownCostCalls: 4 }
  server.budget.allTime = { tokens: 2400, costUsd: 0.04, calls: 8, unknownCostCalls: 4 }
  server.budget.costCoverage = { todayUnknownCalls: 4, allTimeUnknownCalls: 4 }
  at({ page: 'settings' })
  await mount(dict)
  expect(text()).toContain(dict.budgetCostIncomplete.replace('{unknown}', '4'))
  expect(text()).toContain(dict.budgetUnknownCostPaused)
  await openSettings('execution')
  expect(text()).toContain(dict.usageCostUnavailable.replace('{tokens}', '1,200').replace('{unknown}', '4').replace('{calls}', '4'))
  expect(text()).toContain(dict.usageCostPartial.replace('{tokens}', '2,400').replace('{cost}', '0.0400').replace('{unknown}', '4').replace('{calls}', '8'))
  expect(text()).not.toContain('$0.0000')
  server.ticketDetails.t1!.usage = { tokens: 300, costUsd: 0, calls: 1, unknownCostCalls: 1 }
  await click(tab(dict['nav.execution']))
  await click(all('.dt-open').find(item => item.textContent === '修复回归')!)
  expect(text()).toContain(dict.usageCostUnavailable.replace('{tokens}', '300').replace('{unknown}', '1').replace('{calls}', '1'))
  expect(text()).not.toContain('$0.0000')
})

it('puts diagnostic metrics in Admin and exposes a retry when their first read fails', async () => {
  await mount(en)
  expect(document.querySelector('.dt-metrics-workbench')).toBeNull()
  await openAdmin('source')
  expect(tab(en['nav.admin']).getAttribute('aria-selected')).toBe('true')
  await click(en.adminHome)
  server.downPaths = ['overview']
  await click(en.adminMetrics)
  expect(find(en.retry)).toBeTruthy()
  server.downPaths = []
  await click(en.retry)
  expect(text()).toContain(en.metricsDisabled)
})


it.each([
  ['failed', en], ['off', en], ['failed', zh], ['off', zh],
] as const)('renders the Admin metrics %s state in $1.lang without confusing failure and disabled instrumentation', async (state, dict) => {
  server.metricsState = state
  at({ page: 'admin', query: { view: 'metrics' } })
  await mount(dict)
  expect(tab(dict['nav.admin']).getAttribute('aria-selected')).toBe('true')
  expect(text()).toContain(dict[state === 'failed' ? 'metricsSnapshotFailed' : 'metricsDisabled'])
  expect(text()).not.toContain(dict[state === 'failed' ? 'metricsDisabled' : 'metricsSnapshotFailed'])
  expect(document.querySelector('.dt-metrics-workbench')).toBeNull()
})
