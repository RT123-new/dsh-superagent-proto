/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useEffect, useRef, useState } from 'react'
import { TICKET_FILTERS, type BlockedEffect, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { usePoll, type SettingsView, type SourceView, type StateView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Pill } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { ConfigHistory, Field, Fields, ModelField, SwitchRow, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { localized, usageText } from './text.ts'
import { ConfirmButton, Hint, KeyValues, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate, notify } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, stale, reload: reloadTickets } = usePoll(() => call('GET tickets', { query: { state: current, limit } }),
    [current, limit], { resetKey: current })
  // The first page of blocked effects polls fresh; older pages are appended on demand so a long
  // blocked history never arrives or renders in one unbounded response.
  const blocked = usePoll(() => call('GET effects/blocked', { query: { limit: 200 } }), [])
  const [olderBlocked, setOlderBlocked] = useState<BlockedEffect[]>([])
  // Handlers frozen into an armed confirmation must maintain the collection functionally: pages that settle while
  // the dialog is open belong to the current state, never to the render the dialog was opened from.
  const olderCount = useRef(0)
  olderCount.current = olderBlocked.length
  const [olderCursor, setOlderCursor] = useState<string | undefined>()
  const [olderExhausted, setOlderExhausted] = useState(false)
  useEffect(() => {
    if (olderExhausted && !olderBlocked.length && !blocked.data?.nextCursor) setOlderExhausted(false)
  }, [olderExhausted, olderBlocked.length, blocked.data?.nextCursor])
  // The polled first page is fresher than appended pages: when a rearm shifts the boundary, the same row can sit in
  // both - keep the first-page copy and drop the stale duplicate.
  const seenBlocked = new Set<string>()
  const blockedItems = [...(blocked.data?.items ?? []), ...olderBlocked].filter(item => {
    const id = `${item.kind}:${item.key}`
    return !seenBlocked.has(id) && !!seenBlocked.add(id)
  })
  const blockedNext = olderExhausted ? undefined : olderBlocked.length ? olderCursor : blocked.data?.nextCursor
  const [expiredAck, setExpiredAck] = useState<Record<string, boolean>>({})
  const eligibleBlocked = blockedItems.filter(item => !item.attemptUnknown)
  const [blockedPage, setBlockedPage] = useState<{ loading?: boolean; error?: Error }>({})
  const blockedPageBusy = useRef(false)                                                 // synchronous guard: same-tick clicks see one load
  const moreBlocked = async () => {
    if (!blockedNext || blockedPageBusy.current) return                                 // one page at a time
    blockedPageBusy.current = true
    setBlockedPage({ loading: true })
    try {
      const page = await call('GET effects/blocked', { query: { limit: 200, cursor: Number(blockedNext) } })
      setOlderBlocked(rows => [...rows, ...page.items])
      setOlderCursor(page.nextCursor)
      setOlderExhausted(!page.nextCursor)
      olderPages.current += 1
      setBlockedPage({})
    } catch (failure) {
      // Keep the rows already shown and surface the page failure in place; Load More stays available as the retry.
      setBlockedPage({ error: failure instanceof Error ? failure : new Error(String(failure)) })
    } finally {
      blockedPageBusy.current = false
    }
  }
  // Refetch every loaded blocked page (first page plus appended ones) so a refused rearm keeps the row visible with
  // the generation the server actually holds - a retried approval then carries a current expectedGeneration.
  const olderPages = useRef(0)                                                          // counts successful page appends (merge epoch)
  const reloadBlockedPages = async () => {
    const wanted = Math.ceil(olderCount.current / 200)
    const pagesAtStart = olderPages.current
    const first = await call('GET effects/blocked', { query: { limit: 200 } })
    const fresh: BlockedEffect[] = []
    let cursor = first.nextCursor
    for (let page = 0; page < wanted && cursor != null; page++) {
      const next = await call('GET effects/blocked', { query: { limit: 200, cursor: Number(cursor) } })
      fresh.push(...next.items)
      cursor = next.nextCursor
    }
    // Merge against the live collection: a page that settled while the refetch ran is newer than this extent - keep
    // it and its cursor instead of regressing to the snapshot taken at refetch start.
    setOlderBlocked(rows => [...fresh, ...rows.slice(wanted * 200)])
    if (olderPages.current === pagesAtStart) {
      setOlderCursor(cursor)
      setOlderExhausted(wanted > 0 && !cursor)
    }
    await blocked.reload()
  }
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    {blocked.error && !blockedItems.length
      // The blocked list failed while the rest of the view is healthy: surface the targeted failure instead of silently hiding the section.
      ? <p className="dt-error" role="alert">{blocked.error.message}</p>
      : null}
    {blockedItems.length ? <section className="dt-blocked-effects"><div className="dt-subhead"><h3>{t('blockedEffectsTitle')} <span className="dt-count">{blocked.data?.count ?? blockedItems.length}</span></h3>
      {eligibleBlocked.length > 0 && <ConfirmButton variant="outline" icon="refresh" label={t('rearmEligible')} title={t('rearmEligibleTitle')}
        message={t('rearmEligibleConfirm', { count: eligibleBlocked.length })}
        onConfirm={async () => {
          const result = await call('POST effects/rearm-all', { body: {} })
          notify(t('rearmEligibleDone', { rearmed: result.rearmed, skipped: result.skippedUnknown + result.skippedInFlight }))
          await reloadBlockedPages()
        }} />}
    </div>
      {blocked.error ? <Hint>{t('blockedEffectsStale', { error: blocked.error.message })}</Hint> : null}<ul className="dt-list">
      {blockedItems.map(item => {
        const rowKey = `${item.kind}:${item.key}`
        const ackExpired = !!expiredAck[rowKey]
        return <li key={rowKey} className="dt-row dt-att dt-att-error"><div className="dt-row-main">
          <div className="dt-att-what dt-mono">{t('blockedEffectLine', { kind: item.kind, key: item.key, class: item.class, attempts: item.attempts })}</div>
          {item.attemptUnknown && <Hint>{t('blockedEffectUnknown')}</Hint>}
          {item.expiredWindow && <>
            <Hint>{t('blockedEffectExpiredWindow')}</Hint>
            <label className="dt-checkbox">
              <input type="checkbox" checked={ackExpired} onChange={event => setExpiredAck(prev => ({ ...prev, [rowKey]: event.target.checked }))} />
              <span>{t('rearmExpiredWindowAck')}</span>
            </label>
          </>}
          <div className="dt-row-meta dt-row-buttons"><ConfirmButton variant="outline" icon="refresh" label={t('rearmEffect')} title={t('rearmEffect')}
            disabled={!!item.expiredWindow && !ackExpired}
            message={item.expiredWindow
              ? `${t('rearmEffectConfirm')} ${t('blockedEffectExpiredWindow')}`
              : item.attemptUnknown ? `${t('rearmEffectConfirm')} ${t('blockedEffectUnknown')}` : t('rearmEffectConfirm')}
            onConfirm={async () => {
              const result = await call('POST effects/:kind/rearm', {
                kind: item.kind,
                body: {
                  key: item.key,
                  expectedGeneration: item.generation,
                  ...(item.attemptUnknown ? { acknowledgeUnknownOutcome: true } : {}),
                  ...(item.expiredWindow && ackExpired ? { acknowledgeExpiredWindow: true } : {}),
                },
              })
              if (result.rearmed) {
                setOlderBlocked(rows => rows.filter(row => !(row.kind === item.kind && row.key === item.key)))
                setExpiredAck(prev => { const next = { ...prev }; delete next[rowKey]; return next })
                await blocked.reload()
              } else {
                notify(t('rearmEffectRefused'))
                await reloadBlockedPages()
              }
            }} /></div>
        </div></li>
      })}</ul>
      {blockedPage.error ? <p className="dt-error" role="alert">{blockedPage.error.message}</p> : null}
      {blockedNext && <LoadMore onMore={moreBlocked} busy={blockedPage.loading} />}</section> : null}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => ticket.stage === 'person'
      ? <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reloadTickets} /> : <TicketLine key={ticket.id} ticket={ticket} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && !stale && <LoadMore onMore={() => setLimit(limit + 20)} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('environmentPick')}</Hint>
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td><button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button></td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
export function ExecutionSettings() {
  const { t, call } = usePanel()
  const { blocks, environment, sources } = useSettings().settings
  const budget = usePoll(() => call('GET budget'), [call])
  const unknownToday = budget.data?.costCoverage?.todayUnknownCalls ?? budget.data?.today.unknownCostCalls ?? 0
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const saved = {
    ...executor,
    maxWorkers: String(executor.maxWorkers),
    blockedCommands: executor.blockedCommands.join(' '),
    dailyTokenLimit: executor.dailyTokenLimit != null ? String(executor.dailyTokenLimit) : '',
    dailyCostUsdLimit: executor.dailyCostUsdLimit != null ? String(executor.dailyCostUsdLimit) : '',
    perTicketTokenLimit: executor.perTicketTokenLimit != null ? String(executor.perTicketTokenLimit) : '',
  }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision,
    value => {
      const { dailyTokenLimit, dailyCostUsdLimit, perTicketTokenLimit, ...rest } = value
      const parsedDailyTokens = numberOf(dailyTokenLimit)
      const parsedDailyCost = numberOf(dailyCostUsdLimit)
      const parsedTicketTokens = numberOf(perTicketTokenLimit)
      return {
        ...rest,
        maxWorkers: numberOf(value.maxWorkers),
        blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
        ...(parsedDailyTokens !== null ? { dailyTokenLimit: parsedDailyTokens } : {}),
        ...(parsedDailyCost !== null ? { dailyCostUsdLimit: parsedDailyCost } : {}),
        ...(parsedTicketTokens !== null ? { perTicketTokenLimit: parsedTicketTokens } : {}),
      }
    })
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Section title={t('executorModel')} hint={t('executorModelHint')}><ModelField id="dt-worker-model" value={value.model}
            onChange={model => edit({ model })} /></Section>
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
          <SwitchRow label={t('resumeSnapshotsTitle')} hint={t('resumeSnapshotsHint')} checked={value.resumeSnapshotsEnabled}
            onChange={resumeSnapshotsEnabled => edit({ resumeSnapshotsEnabled })} />
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('budgetSectionTitle')}<InfoTip text={t('budgetSectionIntro')} /></h2>
          {budget.data && <>
            <KeyValues rows={[
              [t('budgetTodayLabel'), usageText(t, budget.data.today, budget.data.costCoverage?.todayUnknownCalls)],
              [t('budgetAllTimeLabel'), usageText(t, budget.data.allTime, budget.data.costCoverage?.allTimeUnknownCalls)],
            ]} />
            {(budget.data.exceeded.dailyTokens || budget.data.exceeded.dailyCost) && <p className="dt-error" role="status">{t('budgetExceededHint')}</p>}
            {unknownToday > 0 && budget.data.limits.dailyCostUsdLimit !== null && <p className="dt-error" role="status">
              {t('budgetUnknownCostPaused')}</p>}
          </>}
          {budget.error && <div className="dt-actions"><p className="dt-error" role="status">
            {t(budget.data ? 'staleData' : 'settingsUsageUnavailable')}</p>
            <Button variant="ghost" icon={<Icon name="refresh" />} onClick={() => { void budget.reload() }}>{t('retry')}</Button></div>}
          {!budget.data && !budget.error && <p className="dt-hint" role="status">{t('loading')}</p>}
          <Field label={t('dailyTokenLimitLabel')} hint={t('dailyTokenLimitHint')}>
            <Input type="number" min={1} step={1} placeholder={t('budgetLimitUnlimited')} value={value.dailyTokenLimit}
              onChange={event => edit({ dailyTokenLimit: event.target.value })} />
          </Field>
          <Field label={t('dailyCostUsdLimitLabel')} hint={t('dailyCostUsdLimitHint')}>
            <Input type="number" min={0.0001} step="any" placeholder={t('budgetLimitUnlimited')} value={value.dailyCostUsdLimit}
              onChange={event => edit({ dailyCostUsdLimit: event.target.value })} />
          </Field>
          <Field label={t('perTicketTokenLimitLabel')} hint={t('perTicketTokenLimitHint')}>
            <Input type="number" min={1} step={1} placeholder={t('budgetLimitUnlimited')} value={value.perTicketTokenLimit}
              onChange={event => edit({ perTicketTokenLimit: event.target.value })} />
          </Field>
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
          <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
            : t('executionDirectoryDefault', { root: environment.root })}>
            <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false} pattern="/.*"
              onChange={event => edit({ directory: event.target.value })} />
          </Field>
          <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
            <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
              placeholder={t('prepareCommandEmpty')} value={value.prepare}
              onChange={event => edit({ prepare: event.target.value })} />
          </Field>
          <EnvironmentVariables groups={environment.variables} sources={sources} onPick={insert} />
          <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
            <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
              onChange={event => edit({ blockedCommands: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}
