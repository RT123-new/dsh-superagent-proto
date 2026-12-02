/** Real settings-tool boundary and history regressions for operator-owned usage limits. */
import { afterEach, expect, it } from 'vitest'
import { policyHistory } from '../src/app/settings-history.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })

const fields = ['dailyTokenLimit', 'dailyCostUsdLimit', 'perTicketTokenLimit'] as const
it.each(fields)('refuses a model tool raising, clearing or omitting the operator’s %s', async field => {
  host = await startRuntime(store => {
    const current = store.settings()
    store.saveSettings({ ...current, executor: { ...current.executor, [field]: 100 } })
  })
  const { settings, store, masterId } = host.runtime
  const original = store.settings().executor
  const revision = store.blockRevision('executor')
  for (const value of [200, null, undefined]) {
    const executor = { ...original, [field]: value }
    if (value === undefined) delete executor[field]
    await expect(host.runTool(masterId, 'orchestrator_settings_save', {
      block: 'executor', value: executor, revision,
    })).rejects.toMatchObject({ code: 'panelOnlyBudget' })
    expect(store.settings().executor).toEqual(original)
    expect(store.blockRevision('executor')).toBe(revision)
  }
  // The same account can still change an unrelated allowed executor setting.
  await expect(settings.save('executor', { ...original, maxWorkers: 2 }, revision, 'tool')).resolves.toMatchObject({ saved: true })
  expect(store.settings().executor[field]).toBe(100)
})

it('lets the operator set and clear limits and normalizes equivalent unlimited values for tools', async () => {
  host = await startRuntime()
  const { settings, store } = host.runtime
  await settings.save('executor', { ...store.settings().executor, dailyTokenLimit: 1000,
    dailyCostUsdLimit: 5, perTicketTokenLimit: 500 }, store.blockRevision('executor'), 'panel')
  expect(store.settings().executor).toMatchObject({ dailyTokenLimit: 1000, dailyCostUsdLimit: 5, perTicketTokenLimit: 500 })
  await settings.save('executor', { ...store.settings().executor, dailyTokenLimit: null,
    dailyCostUsdLimit: null, perTicketTokenLimit: null }, store.blockRevision('executor'), 'panel')
  const { dailyTokenLimit: _daily, dailyCostUsdLimit: _cost, perTicketTokenLimit: _ticket, ...executor } = store.settings().executor
  await expect(settings.save('executor', { ...executor, maxWorkers: 2 }, store.blockRevision('executor'), 'tool'))
    .resolves.toMatchObject({ saved: true })
})

it('records budget and experimental recovery changes in the visible settings history', async () => {
  host = await startRuntime()
  const { settings, store, sources } = host.runtime
  await settings.save('executor', { ...store.settings().executor, dailyTokenLimit: 1000,
    dailyCostUsdLimit: 5, perTicketTokenLimit: 500, resumeSnapshotsEnabled: true }, store.blockRevision('executor'), 'panel')
  const changes = policyHistory(store, sources, 'test').items[0]!.changes
  expect(changes).toEqual(expect.arrayContaining([
    { code: 'dailyTokenLimit', from: 'unlimited', to: 1000 },
    { code: 'dailyCostUsdLimit', from: 'unlimited', to: 5 },
    { code: 'perTicketTokenLimit', from: 'unlimited', to: 500 },
    { code: 'resumeSnapshotsEnabled', from: false, to: true },
  ]))
  await settings.save('executor', { ...store.settings().executor, dailyTokenLimit: null,
    resumeSnapshotsEnabled: false }, store.blockRevision('executor'), 'panel')
  expect(policyHistory(store, sources, 'test').items[0]!.changes).toEqual(expect.arrayContaining([
    { code: 'dailyTokenLimit', from: 1000, to: 'unlimited' },
    { code: 'resumeSnapshotsEnabled', from: true, to: false },
  ]))
})
