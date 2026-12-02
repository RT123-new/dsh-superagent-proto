/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Metrics, type MetricsSnapshot } from '../infra/metrics.ts'
import { Probe, type MetricsLike } from '../infra/metrics-probe.ts'
import { DomainTimeline } from '../infra/metrics-lifecycle.ts'
import { processUsage, type ProcessUsage } from '../infra/metrics-process.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { EventBus } from './events.ts'
import { BudgetGuard } from './budget.ts'
import { GithubWebhookIntake } from '../sources/github-webhook.ts'
import { FeishuWebhookIntake } from '../sources/feishu-webhook.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, type SessionsHost } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  private readonly metrics: MetricsLike | undefined
  private probe!: Probe
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly events: EventBus
  readonly budget: BudgetGuard
  readonly webhook: GithubWebhookIntake
  readonly feishuWebhook: FeishuWebhookIntake
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** @param metrics - The instrumentation collector; defaults to a new bounded in-memory `Metrics`, and `null` turns instrumentation off. */
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, metrics: MetricsLike | null = new Metrics(),
    options?: { pricing?: SessionsHost['pricing']; onUsage?: SessionsHost['onUsage']; githubWebhookSecret?: string }) {
    super(ctx, 'orchestrator')
    this.metrics = metrics ?? undefined
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const probe = this.probe = new Probe(this.metrics)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime, probe)
      const board = this.board
      const events = this.events = new EventBus()
      const budget = this.budget = new BudgetGuard(store, () => store.settings(), board.claim('budget', { state: 'ready', detail: 'Within budget' }),
        status => { events.publish('budget', status.reason === 'daily_cost_unknown' ? 'unverified' : status.exceeded ? 'exceeded' : 'warning', {
          reason: status.reason ?? null, todayTokens: status.summary.today.tokens, todayCostUsd: status.summary.today.costUsd,
          todayUnknownCostCalls: status.summary.costCoverage?.todayUnknownCalls ?? status.summary.today.unknownCostCalls ?? 0,
        }) })
      const effects = this.effects = new Effects(store, board, undefined, probe, undefined, () => this.closing())
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, probe,
        ...(options?.pricing ? { pricing: options.pricing } : {}),
        onUsage: info => { budget.record(info); options?.onUsage?.(info) },
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ executorChanged: () => { this.executor.sampleSlots(); budget.refreshHealth() }, store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, masterId, probe, sessions, closing: () => this.closing(), paused: () => this.paused(),
        budgetAllowed: ticketId => budget.check(ticketId),
        authorized: ticket => settingsPolicy(store.settings(), sources).revalidate(ticket.mandate),
        sourceInstalled: (ticket, signal) => { const source = ticket.mandate.basis.source; return source ? sources.installed(source, signal) : Promise.resolve(true) },
        environment, sourceLink: link,
        repository: () => setup.deployment.repository, repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), budgetAllowed: () => budget.check().allowed, probe, threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(), probe })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const timeline = new DomainTimeline(probe, () => (this.metrics?.mono ?? performance.now.bind(performance))(), 5000, id => store.decisions.get(id)?.evalId)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          store.afterCommit(() => {
            timeline.observe(event)
            events.publish('domain', event.type, { ...(event.data as Record<string, unknown> | undefined) })
          })
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, probe, arrival: { note: id => timeline.arrived(id), drop: id => timeline.abandoned(id) }, configured: () => setup.configured(), closing: () => this.closing() })
      this.webhook = new GithubWebhookIntake({
        enabled: () => sources.instance('github')?.enabled === true,
        secret: () => options?.githubWebhookSecret ?? process.env.DSH_GITHUB_WEBHOOK_SECRET,
        repository: () => setup.configured() ? setup.deployment.repository : undefined,
        login: () => setup.configured() ? setup.deployment.github.login : undefined,
        receive: trigger => passes.receive(trigger),
        threadClosed: (ref, outcome, at) => { engine.threadClosed(ref, outcome, at) },
        state: { get: k => store.get(k), set: (k, v) => { store.set(k, v) } },
        openTickets: () => store.tickets.open(),
        bindPullRequest: (ticketId, ref, own = true, meta) => {
          store.atomic(() => {
            engine.bindThread(ticketId, ref, own)
            if (meta) store.threads.patchMeta(`github:${meta.number}`, meta)
          })
        },
        describeThread: (threadKeyVal, patch) => { store.threads.describe(threadKeyVal, patch) },
        onAccepted: () => { passes.request() },
      })
      this.feishuWebhook = new FeishuWebhookIntake({
        enabled: () => sources.instance('feishu')?.enabled === true,
        verificationToken: () => {
          const config = store.settings().sources.feishu?.config as { webhookVerificationToken?: string } | undefined
          return config?.webhookVerificationToken || process.env.DSH_FEISHU_WEBHOOK_VERIFICATION_TOKEN
        },
        encryptKey: () => {
          const config = store.settings().sources.feishu?.config as { webhookEncryptKey?: string } | undefined
          return config?.webhookEncryptKey || process.env.DSH_FEISHU_WEBHOOK_ENCRYPT_KEY
        },
        bot: () => setup.configured() && setup.deployment.feishu
          ? { botId: setup.deployment.feishu.botId, appId: setup.deployment.feishu.appId }
          : undefined,
        receive: trigger => passes.receive(trigger),
        state: { get: k => store.get(k), set: (k, v) => { store.set(k, v) } },
        onAccepted: () => { passes.request() },
      })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, budget, probe,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        boundAssignment: ticketId => executor.boundAssignment(ticketId),
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  /** State of the most recent metricsSnapshot() read: `off` (instrumentation disabled), `ok`, or `failed` (the snapshot threw). Never recomputes. */
  metricsState(): 'off' | 'ok' | 'failed' { return this.lastMetricsState }
  private lastMetricsState: 'off' | 'ok' | 'failed' = 'off'
  /** A point-in-time metrics snapshot, or undefined when instrumentation is off or the snapshot failed (see `metricsState`). One read per call: reconciles queue lengths once, counts a failure once. */
  metricsSnapshot(): (MetricsSnapshot & { process: ProcessUsage }) | undefined {
    if (!this.metrics) { this.lastMetricsState = 'off'; return undefined }
    try { this.effects.measure(); const snapshot = { ...this.metrics.snapshot(), process: processUsage() }; this.lastMetricsState = 'ok'; return snapshot }
    catch { this.lastMetricsState = 'failed'; this.probe.count('metrics_error'); return undefined }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  /** Stopping, or the state lock was lost: both abort `lifetime`, and a runtime that may no longer own its directory must not accept work. */
  private closing(): boolean { return this.closingFlag || this.stopped.signal.aborted }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, effects, health, machine, masterId, ready, sourceLinks, setup, passes, events, budget, webhook, feishuWebhook } = this
    return { store, sources, prompts, sessions, settings, engine, executor, effects, health, machine, masterId, ready, sourceLinks, events, budget,
      githubWebhook: (headers, rawBody) => webhook.handle(headers, rawBody),
      feishuWebhook: (headers, rawBody) => feishuWebhook.handle(headers, rawBody),
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, metricsSnapshot: () => runtime.metricsSnapshot(), metricsState: () => runtime.metricsState(), models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.events.dispose(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.budget.flush() } catch { /* Store may already be closed on failed startup. */ }
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
