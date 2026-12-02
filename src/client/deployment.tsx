/**
 * Deployment settings view shared between the panel Settings tab and the DSH Plugin Manager config page.
 * Edits host-level plugin configuration limits through DSH `ConfigForm` when writable.
 */
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { LIMITS } from '../limits.ts'
import type { SetupView } from './api.ts'
import { Button, Icon, InfoTip, Input } from './controls.tsx'
import { SaveBar, useDraft } from './draft.tsx'
import { PanelProvider, usePanel, usePanelData } from './provider.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { errorText, setupText, type T } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, KeyValues, Section, SetupMessage } from './widgets.tsx'

export type DeploymentForm = ConfigPageForm | undefined
type Op = Parameters<ConfigPageForm['mutate']>[0][number]

const MACHINE_LIMITS = ['promptMaxChars', 'admissionContextMaxPages', 'admissionContextTimeoutMs'] as const
type Limits = Record<typeof MACHINE_LIMITS[number], string>
const text = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value) : ''
const limitsOf = (values: object | undefined): Limits =>
  Object.fromEntries(MACHINE_LIMITS.map(key => [key, text((values as Record<string, unknown> | undefined)?.[key])])) as Limits

export function usePageForm(form: ConfigForm<Record<string, unknown>> | undefined): DeploymentForm {
  const subscribe = useCallback((listener: () => void) => form ? form.subscribe(listener) : () => {}, [form])
  const state = useSyncExternalStore(subscribe, () => form?.getSnapshot())
  return useMemo(() => form && state ? { state, mutate: form.mutate.bind(form) } : undefined, [form, state])
}

function MaintenanceCard() {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [backupResult, setBackupResult] = useState<string>()
  const [pruneDays, setPruneDays] = useState('30')
  const [pruneResult, setPruneResult] = useState<string>()
  const [wsDays, setWsDays] = useState('14')
  const [wsResult, setWsResult] = useState<string>()

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(undefined)
    try { await fn() }
    catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  const createBackup = () => run(async () => {
    const res = await call('POST store/backup', { body: {} })
    const summary = t('backupDone', { file: res.fileName, bytes: res.sizeBytes.toLocaleString() })
    setBackupResult(summary)
    notify(summary)
  })
  const runPruneDb = (dryRun: boolean) => run(async () => {
    const olderThanDays = Math.max(1, Math.min(3650, Math.floor(Number(pruneDays) || 30)))
    const res = await call('POST store/prune', { body: { olderThanDays, dryRun } })
    const summary = t('pruneDbSummary', {
      mode: t(res.dryRun ? 'pruneModePreview' : 'pruneModeApplied'),
      tickets: res.deleted.tickets ?? 0,
      threads: res.deleted.threads ?? 0,
      triggers: res.deleted.triggers ?? 0,
      decisions: res.deleted.decisions ?? 0,
      kvKeys: res.deleted.kvKeys ?? 0,
    })
    setPruneResult(summary)
    if (!dryRun) notify(summary)
  })
  const runPruneWorkspaces = (dryRun: boolean) => run(async () => {
    const olderThanDays = parsedWsDays
    const res = await call('POST executor/prune-workspaces', { body: { olderThanDays, dryRun } })
    const summary = t('pruneWsSummary', {
      mode: t(res.dryRun ? 'pruneModePreview' : 'pruneModeApplied'),
      removed: res.removed.length,
      dirty: res.skippedDirty.length,
      active: res.skippedActive.length,
    })
    setWsResult(summary)
    if (!dryRun) notify(summary)
  })
  const downloadDiagnostics = () => run(async () => {
    const payload = await call('GET diagnostics/export')
    const jsonText = JSON.stringify(payload, null, 2)
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([jsonText], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `dsh-superagent-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    }
    notify(t('diagnosticsDownloaded'))
  })

  const parsedPruneDays = Math.max(1, Math.min(3650, Math.floor(Number(pruneDays) || 30)))
  const parsedWsDays = wsDays.trim() && Number.isFinite(Number(wsDays))
    ? Math.max(0, Math.min(3650, Math.floor(Number(wsDays)))) : 14

  return <Section title={t('maintenanceTitle')} hint={t('maintenanceHint')}>
    {error && <p className="dt-error" role="alert">{error}</p>}
    <div className="dt-maint-row">
      <Button variant="outline" size="sm" icon={<Icon name="copy" size={14} />} disabled={busy} onClick={() => { void createBackup() }}>
        {t('backupCreate')}
      </Button>
      <Button variant="outline" size="sm" icon={<Icon name="external" size={14} />} disabled={busy} onClick={() => { void downloadDiagnostics() }}>
        {t('diagnosticsDownload')}
      </Button>
    </div>
    {backupResult && <p className="dt-maint-result dt-mono">{backupResult}</p>}
    <div className="dt-maint-row">
      <Field label={t('pruneDbDaysLabel')}>
        <Input type="number" min={1} max={3650} step={1} value={pruneDays} disabled={busy}
          onChange={event => setPruneDays(event.target.value)} />
      </Field>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { void runPruneDb(true) }}>{t('pruneDbPreview')}</Button>
      <ConfirmButton variant="outline" icon="trash" disabled={busy} label={t('pruneDbRun')} title={t('pruneDbRun')}
        message={t('pruneDbConfirm', { days: parsedPruneDays })} onConfirm={() => runPruneDb(false)} />
    </div>
    {pruneResult && <p className="dt-maint-result">{pruneResult}</p>}
    <div className="dt-maint-row">
      <Field label={t('pruneWsDaysLabel')}>
        <Input type="number" min={0} max={3650} step={1} value={wsDays} disabled={busy}
          onChange={event => setWsDays(event.target.value)} />
      </Field>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { void runPruneWorkspaces(true) }}>{t('pruneWsPreview')}</Button>
      <ConfirmButton variant="outline" icon="trash" disabled={busy} label={t('pruneWsRun')} title={t('pruneWsRun')}
        message={t('pruneWsConfirm', { days: parsedWsDays })} onConfirm={() => runPruneWorkspaces(false)} />
    </div>
    {wsResult && <p className="dt-maint-result">{wsResult}</p>}
  </Section>
}

/** Deployment configuration form; falls back to read-only display when DSH config forms are unavailable or read-only. */
export function DeploymentPage({ setup, form, accounts: showAccounts }: { setup: SetupView; form: DeploymentForm; accounts?: boolean }) {
  const { t, notify } = usePanel()
  const { state } = usePanelData()
  const snapshot = form?.state
  const editable = snapshot?.status === 'ready' && snapshot.writable
  // Pass `revision` only while DSH serves writable values so a draft started before `ready` rebases once writable.
  const draft = useDraft({ key: `dsh-superagent/draft/${state?.masterId ?? setup.machine.stateDir}/deployment`,
    saved: limitsOf(editable ? snapshot.value : setup.machine), revision: editable ? snapshot.revision : undefined,
    reload: async () => {},
    save: async (value, revision, base) => {
      const ops: Op[] = MACHINE_LIMITS.filter(key => value[key].trim() !== base[key].trim())
        .map(key => value[key].trim() ? { op: 'set', path: [key], value: Number(value[key]) } : { op: 'unset', path: [key] })
      if (!form || !await form.mutate(ops, revision)) throw new Error(t('deploymentRefused'))
      notify(t('saved'))
      return { revision: revision + 1, restarting: false }
    } })
  const accounts = setup.accounts
  // Remote browsers (`memory` mode) are read-only; `unavailable` indicates `dsh-superagent` is still starting.
  const readOnlyHint = !form ? t('deploymentNoForms') : snapshot?.mode === 'memory' ? t('deploymentReadOnly')
    : snapshot?.status === 'loading' ? t('loading') : snapshot?.status === 'unavailable' ? t('deploymentUnavailable')
    : !editable ? t('deploymentReadOnly') : undefined
  // A retained edit remains recoverable, but read-only clients must display the actual machine values.
  const displayed = editable ? draft.value : limitsOf(setup.machine)
  const limit = (key: typeof MACHINE_LIMITS[number], label: string) => <Field label={label}>
    <Input type="number" min={LIMITS[key].min} max={LIMITS[key].max} step={1} value={displayed[key]} disabled={!editable}
      onChange={event => draft.edit({ ...draft.value, [key]: event.target.value })} />
  </Field>
  const feishu = accounts?.feishu ? accounts.feishu.name || accounts.feishu.botId
    : setup.feishuProblem ? setupText(t, setup.feishuProblem) : t('deploymentFeishuNone')
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <Hint>{t('deploymentIntro')}</Hint>
        {setup.problem && <div className="dt-row-buttons">
          <p className="dt-error" role="status"><SetupMessage problem={setup.problem} lead /></p><CheckSetupButton />
        </div>}
        {showAccounts && <Section title={t('deploymentDerived')} hint={t('deploymentDerivedHint')}>
          <KeyValues rows={[[t('deploymentRepository'), accounts?.repository ?? '—'],
            [t('deploymentAgent'), accounts ? `@${accounts.agent}` : '—'], [t('deploymentFeishu'), feishu]]} />
          <Hint>{t('deploymentAccountsWhere')}</Hint>
        </Section>}
        <Section title={t('deploymentMachine')}>
          {readOnlyHint && <Hint>{readOnlyHint}</Hint>}
          <div className="dt-field">
            <span className="dt-field-head">{t('deploymentStateDir')}<InfoTip text={t('deploymentStateDirHint')} /></span>
            <span className="dt-mono">{setup.machine.stateDir}</span>
          </div>
        </Section>
        <Section title={t('deploymentLimits')} hint={t('deploymentLimitsHint')}>
          {limit('promptMaxChars', t('deploymentPromptMaxChars'))}
          {limit('admissionContextMaxPages', t('deploymentContextPages'))}
          {limit('admissionContextTimeoutMs', t('deploymentContextTimeout'))}
        </Section>
      </Fields>
      {editable && <SaveBar {...draft} onDiscard={draft.discard} />}
    </form>
    <MaintenanceCard />
  </div>
}

/** Plugin Manager config page; includes derived repository and accounts because Source settings live in the main panel. */
function PluginPage({ form }: { form: DeploymentForm }) {
  const { t } = usePanel()
  const { state, error } = usePanelData()
  return <div className="dt-embedded">
    {state ? <DeploymentPage key={state.masterId ?? state.setup.machine.stateDir} setup={state.setup} form={form} accounts />
      : error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint">{t('loading')}</p>}
  </div>
}
/** DSH Plugin Manager config view entry; renders nothing in `summary` mode because DSH displays the package description. */
export function PluginConfig({ t, view, form }: { t: T; view: 'page' | 'summary'; form: DeploymentForm }) {
  return view === 'page' ? <PanelProvider t={t} interval={10_000}><PluginPage form={form} /></PanelProvider> : null
}
