import type { ReactNode } from 'react'
import { usePoll, type StateView } from './api.ts'
import { Button, Icon, NavigationIcon } from './controls.tsx'
import { MetricsPanel } from './metrics.tsx'
import { usePanel } from './provider.tsx'
import { ADMIN_HOME, SETTINGS_HOME, settingsRoute, type Route } from './route.ts'
import { Hint, LoadState } from './widgets.tsx'

export function HubBack({ admin = false }: { admin?: boolean }) {
  const { t, navigate } = usePanel()
  return <div className="dt-hub-back"><Button variant="ghost" icon={<Icon name="chevron-left" />}
    onClick={() => navigate(admin ? ADMIN_HOME : SETTINGS_HOME)}>{t(admin ? 'adminHome' : 'settingsHome')}</Button></div>
}

function PreferenceRow({ title, hint, icon, route, value }: {
  title: string; hint: string; icon: ReactNode; route: Route; value?: string
}) {
  const { navigate } = usePanel()
  return <li className="dt-preference-item"><button type="button" className="dt-preference-row" aria-label={title}
    data-destination={route.page} data-settings-group={route.page === 'settings' ? route.query.group : undefined}
    onClick={() => navigate(route)}>
    <span className="dt-preference-icon">{icon}</span>
    <span className="dt-preference-copy"><span className="dt-preference-title">{title}</span>
      <span className="dt-preference-hint">{hint}</span></span>
    {value && <span className="dt-preference-value">{value}</span>}
    <span className="dt-preference-chevron"><Icon name="chevron-right" size={20} /></span>
  </button></li>
}

function PreferenceGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="dt-preference-section"><h2>{title}</h2><ul className="dt-preference-group">{children}</ul></section>
}

function UsageSummary() {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET budget'), [call])
  const unknownToday = data?.costCoverage?.todayUnknownCalls ?? data?.today.unknownCostCalls ?? 0
  const limit = data?.limits.dailyTokenLimit
  const percent = data && limit && Number.isFinite(limit) && limit > 0
    ? Math.max(0, Math.round(100 * data.today.tokens / limit)) : undefined
  return <section className="dt-usage-summary" aria-label={t('settingsUsageTitle')}>
    <div className="dt-usage-heading"><h2>{t('settingsUsageTitle')}</h2>
      {percent !== undefined && <span className={percent >= 100 ? 'dt-usage-exceeded' : undefined}>
        {t('settingsUsageLimit', { percent })}</span>}</div>
    {data ? <>
      <p className="dt-usage-total">{t('settingsUsageTokens', { tokens: data.today.tokens.toLocaleString(t('lang')) })}</p>
      <p className="dt-hint">{t('settingsUsageCalls', { calls: data.today.calls.toLocaleString(t('lang')) })}</p>
      {percent !== undefined ? <meter className="dt-usage-meter" min={0} max={100} value={Math.min(100, percent)}
        aria-label={t('dailyTokenLimitLabel')} aria-valuetext={t('settingsUsageLimit', { percent })} />
        : <p className="dt-hint">{t('settingsUsageNoLimit')}</p>}
      <p className="dt-hint">{t(percent !== undefined ? 'settingsUsageReset' : 'settingsUsageRecorded')}</p>
      {unknownToday > 0 && <p className="dt-hint">{t('budgetCostIncomplete', { unknown: unknownToday.toLocaleString(t('lang')) })}</p>}
      {unknownToday > 0 && data.limits.dailyCostUsdLimit !== null && <p className="dt-error" role="status">{t('budgetUnknownCostPaused')}</p>}
    </> : error ? <p className="dt-hint" role="status">{t('settingsUsageUnavailable')}</p>
      : <div className="dt-summary-loading" role="status" aria-label={t('loading')}><span /><span /></div>}
    {error && data && <p className="dt-error" role="status">{t('staleData')}</p>}
    <div className="dt-usage-actions"><Button variant="ghost" onClick={() => navigate(settingsRoute('execution'))}>
      {t('settingsUsageAction')}</Button>
      {error && <Button variant="ghost" icon={<Icon name="refresh" />} onClick={() => { void reload() }}>{t('retry')}</Button>}
    </div>
  </section>
}

export function SettingsHome({ state }: { state: StateView }) {
  const { t } = usePanel()
  return <div className="dt-settings-hub">
    <div className="dt-workspace-identity"><span className="dt-identity-icon"><Icon name="pull" size={24} /></span>
      <div><span className="dt-hint">{t('settingsRepository')}</span>
        <p>{state.setup.accounts?.repository ?? t('settingsUnconfigured')}</p></div></div>
    <UsageSummary />
    <PreferenceGroup title={t('preferencesGroup')}>
      <PreferenceRow title={t('settingsConnections')} hint={t('settingsConnectionsHint')} icon={<NavigationIcon name="source" />}
        route={settingsRoute('source')} />
      <PreferenceRow title={t('settingsPermissions')} hint={t('settingsPermissionsHint')} icon={<Icon name="shield" size={24} />}
        route={settingsRoute('eval')} />
      <PreferenceRow title={t('settingsExecution')} hint={t('settingsExecutionHint')} icon={<NavigationIcon name="execution" />}
        route={settingsRoute('execution')} />
    </PreferenceGroup>
    <PreferenceGroup title={t('preferencesAdvanced')}>
      <PreferenceRow title={t('settingsAdmin')} hint={t('settingsAdminHint')} icon={<NavigationIcon name="admin" />} route={ADMIN_HOME} />
    </PreferenceGroup>
    <p className="dt-hub-footnote">{t('settingsHostPreferences')}</p>
  </div>
}

function AdminMetrics() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET overview'), [call])
  if (!data) return <div className="dt-admin-metrics"><LoadState error={error} loading />
    {error && <Button variant="outline" icon={<Icon name="refresh" />} onClick={() => { void reload() }}>{t('retry')}</Button>}
  </div>
  return <div className="dt-admin-metrics">
    {error && <div className="dt-actions"><p className="dt-error" role="status">{t('staleData')}</p>
      <Button variant="outline" icon={<Icon name="refresh" />} onClick={() => { void reload() }}>{t('retry')}</Button></div>}
    {data.metrics ? <MetricsPanel metrics={data.metrics} t={t} /> : <div className="dt-workspace-empty">
      <Icon name="clock" size={24} /><Hint>{t(data.metricsState === 'failed' ? 'metricsSnapshotFailed' : 'metricsDisabled')}</Hint>
    </div>}
  </div>
}

export function AdminPage({ metrics = false }: { metrics?: boolean }) {
  const { t } = usePanel()
  if (metrics) return <AdminMetrics />
  return <div className="dt-settings-hub dt-admin-hub">
    <PreferenceGroup title={t('adminMonitor')}>
      <PreferenceRow title={t('adminSource')} hint={t('adminSourceHint')} icon={<NavigationIcon name="source" />} route={{ page: 'source' }} />
      <PreferenceRow title={t('adminDecisions')} hint={t('adminDecisionsHint')} icon={<NavigationIcon name="eval" />} route={{ page: 'eval' }} />
      <PreferenceRow title={t('adminMetrics')} hint={t('adminMetricsHint')} icon={<Icon name="clock" size={24} />}
        route={{ page: 'admin', query: { view: 'metrics' } }} />
    </PreferenceGroup>
    <PreferenceGroup title={t('adminConfigure')}>
      <PreferenceRow title={t('adminPrompts')} hint={t('adminPromptsHint')} icon={<Icon name="session" size={24} />} route={settingsRoute('prompts')} />
      <PreferenceRow title={t('adminDeployment')} hint={t('adminDeploymentHint')} icon={<Icon name="settings" size={24} />} route={settingsRoute('deployment')} />
    </PreferenceGroup>
    <p className="dt-hub-footnote">{t('adminAccessHint')}</p>
  </div>
}
