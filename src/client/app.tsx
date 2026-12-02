/** Root panel shell: header with global search and glossary, top-level navigation tabs, and active route view. */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { SearchView } from './api.ts'
import { Button, Dot, Icon, Input, Modal, NavigationIcon, SegmentedTabs } from './controls.tsx'
import type { DeploymentForm } from './deployment.tsx'
import { EvalStatus } from './eval.tsx'
import { ExecutionStatus } from './execution.tsx'
import { ticketMark } from './marks.ts'
import { GLOSSARY, GLOSSARY_VALUES, en, zh, type DshSuperagentKey } from './locales.ts'
import { OverviewPage } from './overview.tsx'
import { PanelProvider, usePanel, usePanelData } from './provider.tsx'
import { HOME, SETTINGS_HOME, TABS, initialLocation, lastSettingsGroup, primaryTab, remember, routeLabel, type Location, type Route,
  type Tab } from './route.ts'
import { SettingsPage } from './settings.tsx'
import { AdminPage, HubBack } from './hubs.tsx'
import { SourceStatus } from './source.tsx'
import { actorName, errorText, reasonLabel, valueLabel, type T, readableMarkers } from './text.ts'
import { ThreadPage } from './thread.tsx'
import { TicketPage } from './ticket.tsx'
import { TriggerStatus } from './trigger.tsx'
import { When } from './widgets.tsx'

export interface AppProps {
  t: T; openSession: (sessionId: string) => Promise<void>
  deploymentForm: DeploymentForm
  liveEvents?: boolean
}

function Glossary({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = usePanel()
  const chinese = t('tab.overview') === zh['tab.overview']
  const [own, other] = chinese ? [zh, en] : [en, zh]
  const heading = (group: keyof typeof GLOSSARY) => t(group === 'roles' ? 'glossaryGroup.roles' : `tab.${group}`)
  return <Modal className="dt-glossary-modal" open={open} onClose={onClose} title={t('glossary')} closeLabel={t('close')}
    description={t('glossaryIntro')} footer={<Button variant="primary" onClick={onClose}>{t('close')}</Button>}>
    <div className="dt-glossary-body">
      <table className="dt-glossary">
        <thead><tr>
          <th>{t(chinese ? 'glossaryChinese' : 'glossaryEnglish')}</th><th>{t(chinese ? 'glossaryEnglish' : 'glossaryChinese')}</th>
          <th>{t('glossaryMeaning')}</th>
        </tr></thead>
        {Object.entries(GLOSSARY).map(([group, keys]) => <tbody key={group}>
          <tr><th colSpan={3} scope="rowgroup" className="dt-glossary-group">{heading(group as keyof typeof GLOSSARY)}</th></tr>
          {keys.map(key => <tr key={key}><td>{own[`term.${key}`]}</td><td>{other[`term.${key}`]}</td><td>{own[`meaning.${key}`]}</td></tr>)}
        </tbody>)}
      </table>
      <p className="dt-legend-title">{t('legendTitle')}</p>
      <ul className="dt-legend">{(['done', 'ongoing', 'warning', 'error', 'idle'] as const).map(state => <li key={state}>
        <Dot state={state} /><span>{t(`legend.${state}`)}</span>
      </li>)}</ul>
      <dl className="dt-values">{Object.entries(GLOSSARY_VALUES).map(([group, values]) => <div key={group} style={{ display: 'contents' }}>
        <dt>{own[`term.${group}` as DshSuperagentKey]}</dt>
        <dd>{values.map(key => `${own[key]} ${other[key]}`).join(' · ')}</dd>
      </div>)}</dl>
    </div>
  </Modal>
}

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (index < 0) return <>{text}</>
  return <>{text.slice(0, index)}<mark className="dt-mark">{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>
}
function Result({ name, open, children }: { name: ReactNode; open: (() => void) | undefined; children: ReactNode }) {
  return <li className="dt-row dt-link"><div className="dt-row-main">
    <div className="dt-row-title">{open ? <button type="button" className="dt-open" onClick={open}>{name}</button> : name}</div>
    <div className="dt-row-meta">{children}</div>
  </div></li>
}
function SearchResults({ result, query, onNavigate, onDismiss }: {
  result: SearchView; query: string; onNavigate: () => void; onDismiss: () => void
}) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const empty = !result.items.length && !result.threads.length && !result.tickets.length
  const counts = { tickets: result.tickets.length, threads: result.threads.length, items: result.items.length }
  const go = (route: Route) => () => { onNavigate(); navigate(route) }
  return <div className="dt-search-results" role="region" aria-label={t('searchLabel')}>
    <div className="dt-search-head">
      <span className="dt-hint">{empty ? t(setup?.accounts?.feishu ? 'searchNone' : 'searchNoneGithub')
        : t(result.items.length >= 20 ? 'searchFoundCapped' : 'searchFound', counts)}</span>
      <Button variant="ghost" size="sm" icon={<Icon name="close" size={14} />} aria-label={t('close')} onClick={onDismiss} />
    </div>
    {!empty && <ul className="dt-list">
      {result.tickets.map(ticket => <Result key={ticket.id} name={<Highlight text={ticket.title} query={query} />}
        open={go({ page: 'execution', id: ticket.id })}>
        <span>{t('term.ticket')}</span><span>{ticket.stage === 'ended' ? t('ticket.ended') : ticketMark(t, ticket).label}</span>
      </Result>)}
      {result.threads.map(thread => <Result key={thread.key} name={<Highlight text={readableMarkers(t, thread.title)} query={query} />}
        open={go({ page: 'trigger', id: thread.key })}>
        <span>{t('term.thread')}</span>
      </Result>)}
      {/* Filtered triggers have no Thread and display their filter reason instead of a link. */}
      {result.items.map(item => <Result key={item.id} name={<Highlight text={readableMarkers(t, item.preview) || t('empty')}
        query={query} />}
        open={item.filtered === undefined && item.threads.length > 0 ? go({ page: 'trigger', id: item.threads[0]!, query: { trigger: item.id } }) : undefined}>
        <span>{valueLabel(t, 'source', item.source)}</span><span>{actorName(t, item.actor)}</span><When at={item.at} />
        {item.threadTitle && <span className="dt-ellipsis">{t('inThread', { thread: readableMarkers(t, item.threadTitle) })}</span>}
        {item.filtered !== undefined && <span>{t('searchFiltered', { reason: reasonLabel(t, item.filtered) })}</span>}
      </Result>)}
    </ul>}
  </div>
}

function ConnectionStatus() {
  const { t } = usePanel()
  const { state, error } = usePanelData()
  const connection = error ? state ? 'stale' : 'offline' : !state ? 'pending' : state.paused ? 'paused' : 'ready'
  const connectionKey = ({ ready: 'connectionReady', paused: 'connectionPaused', stale: 'connectionStale', offline: 'connectionOffline', pending: 'connectionPending' } as const)[connection]
  return <span className="dt-connection" data-connection={connection} role="status">
    <Icon name={connection === 'offline' || connection === 'stale' ? 'alert' : connection === 'paused' ? 'pause' : connection === 'pending' ? 'clock' : 'decision'} size={14} />
    {t(connectionKey)}
  </span>
}

function Header({ masterId }: { masterId: string | undefined }) {
  const { t, call, openSession, notify, navigate } = usePanel()
  const { state } = usePanelData()
  const [glossary, setGlossary] = useState(false)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ query: string; value: SearchView }>()
  const [searching, setSearching] = useState(false)
  // Ignore responses from superseded, edited or dismissed search requests.
  const latest = useRef(0)
  const show = (value?: { query: string; value: SearchView }) => { latest.current++; setResult(value); setSearching(false) }
  const search = useRef<HTMLFormElement>(null)
  const dismissSearch = () => {
    show()
    // Explicit dismissal returns keyboard users to the query; selecting a result or leaving the form does not.
    search.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
  }
  useEffect(() => {
    if (!result && !searching) return
    const close = (event: PointerEvent) => { if (!search.current?.contains(event.target as Node)) show() }
    document.addEventListener('pointerdown', close)
    return () => { document.removeEventListener('pointerdown', close) }
  }, [result, searching])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = query.trim()
    if (!text) { show(); return }
    if (searching) return
    const request = ++latest.current
    setResult(undefined); setSearching(true)
    call('GET search', { query: { q: text } }).then(value => {
      if (request === latest.current) { setResult({ query: text, value }); setSearching(false) }
    }, failure => {
      if (request === latest.current) { setSearching(false); notify(errorText(failure)) }
    })
  }
  return <header className="dt-head">
    <div className="dt-head-title">
      <button type="button" className="dt-brand" onClick={() => navigate(HOME)} aria-label={`${t('title')}: ${t('openOverview')}`}>
        <span className="dt-brand-symbol"><NavigationIcon name="execution" /></span>{t('title')}
      </button>
      <span className="dt-repository">{state?.setup.accounts?.repository ?? t('opsSubtitle')}</span>
    </div>
    <div className="dt-toolbar">
      <form ref={search} className="dt-search" role="search" aria-busy={searching} onSubmit={submit}
        onKeyDown={event => { if (event.key === 'Escape' && (result || searching)) { event.preventDefault(); dismissSearch() } }}
        onBlur={event => {
          const next = event.relatedTarget as Node | null
          if (next && !search.current?.contains(next)) show()
        }}>
        <Input type="search" icon={<Icon name="search" />} value={query} placeholder={t('searchPlaceholder')} aria-label={t('searchLabel')}
          onChange={event => { setQuery(event.target.value); show() }} />
        <Button type="submit" className="dt-search-submit" size="sm" variant="ghost" disabled={!query.trim()}
          aria-disabled={searching || undefined} aria-label={t('searchLabel')} icon={<Icon name="chevron-right" />} />
        {searching && <div className="dt-search-progress" role="status">{t('searchPending')}</div>}
        {result && <SearchResults result={result.value} query={result.query} onNavigate={() => { show() }} onDismiss={dismissSearch} />}
      </form>
      <Button variant="ghost" size="sm" icon={<Icon name="question" />} aria-label={t('glossary')} title={t('glossary')} aria-haspopup="dialog"
        onClick={() => setGlossary(true)} />
      <Button className="dt-open-master" variant="primary" size="sm" icon={<Icon name="session" size={18} />} aria-label={t('openMaster')} disabled={!masterId}
        onClick={() => { if (masterId) openSession(masterId).catch(failure => notify(errorText(failure))) }}><span>{t('openMaster')}</span></Button>
    </div>
    <Glossary open={glossary} onClose={() => setGlossary(false)} />
  </header>
}

function Pages({ route, openTab, deploymentForm }: { route: Route; openTab: (tab: Tab) => void; deploymentForm: DeploymentForm }) {
  const { t } = usePanel()
  const { state, error, reload } = usePanelData()
  const activeTab = primaryTab(route)
  const isSettingsDetail = route.page === 'settings' && route.query.group !== 'home'
  const isAdminDetail = activeTab === 'admin' && (route.page !== 'admin' || route.query?.view === 'metrics')
  const title = route.page === 'settings' ? ({ home: 'workspaceTitle.settings', source: 'settingsConnections', eval: 'settingsPermissions',
    execution: 'settingsExecution', prompts: 'adminPrompts', deployment: 'adminDeployment' } as const)[route.query.group]
    : route.page === 'admin' && route.query?.view === 'metrics' ? 'adminMetrics' : `workspaceTitle.${route.page}` as const
  const intro = route.page === 'settings' ? ({ home: 'workspaceIntro.settings', source: 'settingsConnectionsHint', eval: 'settingsPermissionsHint',
    execution: 'settingsExecutionHint', prompts: 'adminPromptsHint', deployment: 'adminDeploymentHint' } as const)[route.query.group]
    : route.page === 'admin' && route.query?.view === 'metrics' ? 'adminMetricsHint' : `workspaceIntro.${route.page}` as const
  useEffect(() => { document.getElementById(`dt-tab-${activeTab}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }, [activeTab])
  const waiting = error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint">{t('loading')}</p>
  const page = (() => {
    switch (route.page) {
      case 'overview': return <OverviewPage />
      case 'admin': return <AdminPage metrics={route.query?.view === 'metrics'} />
      case 'source': return <SourceStatus />
      case 'trigger': return route.id !== undefined ? <ThreadPage key={route.id} id={route.id} target={route.query?.trigger} />
        : <TriggerStatus filter={route.query?.filter ?? 'subscribed'} />
      case 'eval': return <EvalStatus filter={route.query?.filter ?? 'work'} window={route.query?.window}
        paused={!!state?.paused} />
      case 'execution': return route.id !== undefined ? <TicketPage key={route.id} id={route.id} />
        : state ? <ExecutionStatus filter={route.query?.filter ?? 'open'} state={state} reload={reload} /> : waiting
      case 'settings': return state ? <SettingsPage key={state.masterId} group={route.query.group} query={route.query} state={state}
        deploymentForm={deploymentForm} /> : waiting
    }
  })()
  return <div className="dt-page">
    <a className="dt-skip-link" href="#dt-page">{t('skipToContent')}</a>
    <div className="dt-column">
      <Header masterId={state?.masterId} />
      <div className="dt-workspace-nav">
        <SegmentedTabs className="dt-tabs" label={t('pagesLabel')} value={activeTab} onChange={openTab}
          items={TABS.map(value => ({ value, label: t(`nav.${value}`), icon: <NavigationIcon name={value} />, id: `dt-tab-${value}`, panelId: 'dt-page' }))} />
        <ConnectionStatus />
      </div>
      {error && state && <p className="dt-error dt-stale-banner" role="status">{t('staleData')} {error.message}</p>}
      <main id="dt-page" role="tabpanel" tabIndex={-1} aria-labelledby={`dt-tab-${activeTab}`} data-section={activeTab}
        className={route.page === 'overview' ? 'dt-main dt-ops-overview' : 'dt-main'}>
        {(isSettingsDetail || isAdminDetail) && <HubBack admin={isAdminDetail} />}
        {!route.id && <div className="dt-workspace-heading">
          <h1>{t(title)}</h1>
          <p>{t(intro)}</p>
        </div>}
        {page}
      </main>
    </div>
  </div>
}

/** Root panel component managing route history and shared panel state. */
export function App({ t, openSession, deploymentForm, liveEvents = false }: AppProps) {
  const [location, setLocation] = useState(initialLocation)
  useEffect(() => { remember(location) }, [location])
  // Keep stored history compatible while top-level navigation opens a predictable section home.
  const move = useCallback((next: (current: Location) => Pick<Location, 'route' | 'stack'>) =>
    setLocation(current => ({ ...next(current), group: lastSettingsGroup(current) })), [])
  /** Navigates to `route`; `replace` swaps the current entry (filters, paging) instead of pushing a back step. */
  const navigate = useCallback((route: Route, replace = false) => move(current => ({ route,
    stack: replace ? current.stack : [...current.stack, current.route].slice(-20) })), [move])
  const back = useCallback(() => move(current => ({ route: current.stack.at(-1) ?? HOME, stack: current.stack.slice(0, -1) })), [move])
  const openTab = useCallback((tab: Tab) => move(current => ({ stack: [], route: tab === 'settings'
    ? SETTINGS_HOME : { page: tab, id: undefined } })), [move])
  return <PanelProvider t={t} liveEvents={liveEvents} openSession={openSession} navigate={navigate} back={back} backLabel={routeLabel(t, location.stack.at(-1) ?? HOME)}>
    <Pages route={location.route} openTab={openTab} deploymentForm={deploymentForm} />
  </PanelProvider>
}
