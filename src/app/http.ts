/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type BlockedEffect, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type DecisionKind, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import { ATTEMPT_UNKNOWN, type EffectKind, type Effects } from './effects.ts'
import type { EventBus } from './events.ts'
import type { BudgetGuard } from './budget.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { MetricsSnapshot } from '../infra/metrics.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'> & Partial<Pick<DshExecutor, 'pruneWorkspaces'>>
  readonly effects: Pick<Effects, 'blocked' | 'blockedPage' | 'blockedCount' | 'rearm'> & Partial<Pick<Effects, 'rearmAll'>>
  readonly events?: EventBus
  readonly budget?: Pick<BudgetGuard, 'summary'> & Partial<Pick<BudgetGuard, 'ticketUsage'>>
  githubWebhook?(headers: IncomingMessage['headers'], rawBody: Buffer): { status: number; body: Record<string, unknown> }
  feishuWebhook?(headers: IncomingMessage['headers'], rawBody: Buffer): { status: number; body: Record<string, unknown> }
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  /** A point-in-time metrics snapshot, or undefined when instrumentation is off or not wired. */
  metricsSnapshot?(): MetricsSnapshot | undefined
  /** Optional: state of the latest metricsSnapshot() read, to explain a missing snapshot without a second read. */
  metricsState?(): 'off' | 'ok' | 'failed'
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readRawBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Buffer> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  const raw = await readRawBody(req, maxBytes)
  try { return JSON.parse(raw.toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host?.toLowerCase()
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) return false
  const origin = req.headers.origin?.toLowerCase()
  return req.headers['x-orchestrator-request'] === '1' && (origin === undefined || origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    const paths = issues.map(issue => issue.path).filter(Boolean)
    const summary = paths.length ? `Invalid settings: ${paths.join(', ')}` : `Invalid request: ${issues.map(issue => issue.message).join(', ')}`
    return [400, { error: summary, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  const usage = runtime.budget?.ticketUsage?.(id)
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [], ...(usage ? { usage } : {}) }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>; signal: AbortSignal
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })

function metricsFields(runtime: HttpHost): { metrics?: MetricsSnapshot; metricsState: 'off' | 'ok' | 'failed' } {
  // Exactly one read per request: metricsSnapshot() is authoritative (hosts may override it). A missing snapshot is explained by
  // the state that same read recorded; a state of 'ok' without a snapshot (an override returned nothing) is reported as 'off'.
  const metrics = runtime.metricsSnapshot?.()
  if (metrics) return { metrics, metricsState: 'ok' }
  const state = runtime.metricsState?.() ?? 'off'
  return { metricsState: state === 'failed' ? 'failed' : 'off' }
}
function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => ({ ...overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem), ...metricsFields(runtime) }),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      if (kind.length > 512) throw new RouteError(400, 'Invalid decision kind')
      const kinds = [...new Set(kind.split(',').filter(Boolean))]
      if (kinds.some(token => !DECISION_KIND_SET.has(token))) throw new RouteError(400, 'Invalid decision kind')
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kinds.slice(0, DECISION_KIND_SET.size), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'GET effects/blocked': ({ query }) => {
      // Bounded by default; keyset by the global effect seq so growing history never shifts a continuation.
      const { limit, cursor } = BlockedQuery.parse(query)
      const rows = runtime.effects.blockedPage({ limit: limit + 1, after: cursor })
      const page = rows.slice(0, limit)
      const nextCursor = rows.length > limit ? String(page.at(-1)!.seq) : undefined
      return { items: page.map(row => blockedItem(row.kind, row, runtime)), count: runtime.effects.blockedCount(), nextCursor }
    },
    'POST effects/:kind/rearm': async ({ params, body }) => {
      const kind = z.enum(EFFECT_KINDS).safeParse(params.kind)
      if (!kind.success) throw new RouteError(404, 'Unknown effect kind')
      // The server independently validates explicit acknowledgements before rearming an unknown-outcome or expired-window row.
      const { key, acknowledgeUnknownOutcome, acknowledgeExpiredWindow, expectedGeneration } = z.object({
        key: z.string().min(1).max(512),
        acknowledgeUnknownOutcome: z.boolean().optional(),
        acknowledgeExpiredWindow: z.boolean().optional(),
        expectedGeneration: z.number().int().nonnegative().optional(),
      }).strict().parse(await body())
      return runtime.effects.rearm(kind.data, key, { acknowledgeUnknownOutcome, acknowledgeExpiredWindow, expectedGeneration })
    },
    'POST effects/rearm-all': async ({ body }) => {
      if (!runtime.effects.rearmAll) throw new RouteError(404, 'Bulk rearm is unavailable')
      const parsed = z.object({
        kind: z.enum(EFFECT_KINDS).optional(),
        class: z.string().regex(/^[a-z_]+$/).optional(),
        acknowledgeUnknownOutcome: z.boolean().optional(),
        acknowledgeExpiredWindow: z.boolean().optional(),
      }).strict().parse(await body())
      return runtime.effects.rearmAll({
        kind: parsed.kind,
        errorClass: parsed.class,
        acknowledgeUnknownOutcome: parsed.acknowledgeUnknownOutcome,
        acknowledgeExpiredWindow: parsed.acknowledgeExpiredWindow,
      })
    },
    'POST decisions/dismiss-all': async ({ body }) => {
      const parsed = z.object({ window: z.literal('24h').optional() }).strict().parse(await body())
      const since = parsed.window === '24h' ? new Date(Date.now() - 86_400_000).toISOString() : undefined
      return { dismissed: store.read.dismissAllUnavailable(since) }
    },
    'POST store/prune': async ({ body }) => {
      const parsed = z.object({
        olderThanDays: z.number().int().min(1).max(3650),
        dryRun: z.boolean().default(true),
        pruneOutbox: z.boolean().default(false),
      }).strict().parse(await body())
      const result = store.prune(parsed)
      return { ...result, stats: store.stats() }
    },
    'GET store/integrity': () => store.integrityCheck(),
    'POST store/backup': async ({ body }) => {
      const parsed = z.object({
        label: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).optional(),
        keepLatest: z.number().int().min(1).max(1000).optional(),
      }).strict().parse(await body())
      return store.backup(join(runtime.machine.stateDir, 'backups'), parsed)
    },
    'POST executor/prune-workspaces': async ({ body }) => {
      if (!runtime.executor.pruneWorkspaces) throw new RouteError(404, 'Workspace pruning unavailable')
      const parsed = z.object({
        olderThanDays: z.number().int().min(0).max(3650).optional(),
        dryRun: z.boolean().optional(),
        includeDirty: z.boolean().optional(),
      }).strict().parse(await body())
      return runtime.executor.pruneWorkspaces(parsed)
    },
    'GET diagnostics/export': () => {
      const dbStats = typeof (store as Partial<Store>).stats === 'function' ? store.stats() : undefined
      const rawSources = store.settings().sources
      const sources = Object.fromEntries(Object.entries(rawSources).map(([id, instance]) => [
        id,
        { enabled: instance.enabled, config: redactSensitive(instance.config) },
      ]))
      return {
        exportedAt: new Date().toISOString(),
        state: stateView(runtime),
        sources,
        ...(dbStats ? { dbStats } : {}),
        blocked: {
          count: runtime.effects.blockedCount(),
          sample: runtime.effects.blockedPage({ limit: 50 }).map(row => blockedItem(row.kind, row, runtime)),
        },
        ...(runtime.budget ? { budget: runtime.budget.summary() } : {}),
        ...metricsFields(runtime),
      }
    },
    'GET budget': () => {
      if (!runtime.budget) throw new RouteError(404, 'Budget tracking unavailable')
      return runtime.budget.summary()
    },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
const DECISION_KINDS = ['ignore', 'accept', 'reopen', 'stop', 'unavailable'] as const satisfies readonly DecisionKind[]
const DECISION_KIND_SET: ReadonlySet<string> = new Set(DECISION_KINDS)
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost'])
const EFFECT_KINDS = ['assessment', 'launch', 'delivery', 'relay', 'notice', 'reply'] as const satisfies readonly EffectKind[]
const BlockedQuery = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200), cursor: z.coerce.number().int().nonnegative().optional() }).strict()
const ERROR_CLASSES: ReadonlySet<string> = new Set(['cancelled', 'unauthorized', 'permanent', 'programming_error', 'rate_limited', 'provider_temporary', 'transient'])
const SENSITIVE_KEY = /(?:secret|token|encryptkey|password|apikey)/i
function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [
    k,
    SENSITIVE_KEY.test(k) && typeof v === 'string' && v.length > 0 ? '[redacted]' : redactSensitive(v),
  ]))
}
/** Only the static class and counters leave the host: the stored error text can carry remote content and is never returned. */
export function blockedItem(
  kind: EffectKind,
  row: { key: string; error: string; attempts: number; since: string; generation: number },
  runtime?: Pick<HttpHost, 'store' | 'sources'>,
): BlockedEffect {
  const found = /^blocked:([a-z_]+):/.exec(row.error)?.[1] ?? ''
  const attemptUnknown = row.error.endsWith(` ${ATTEMPT_UNKNOWN}`) || row.error === ATTEMPT_UNKNOWN
  let expiredWindow = false
  if (kind === 'reply' && attemptUnknown && runtime?.store?.receipts && runtime?.sources?.channelIdempotencyWindow) {
    const receipt = runtime.store.receipts.get(row.key)
    const window = receipt?.status === 'pending' && receipt.providerContact && receipt.unknownAcknowledged !== true
      ? runtime.sources.channelIdempotencyWindow(receipt.channel.source)
      : undefined
    if (window !== undefined) {
      const queuedAt = receipt!.queuedAt ? Date.parse(receipt!.queuedAt) : Number.NaN
      const now = Date.now()
      if (!Number.isFinite(queuedAt) || queuedAt > now || now - queuedAt >= window) expiredWindow = true
    }
  }
  return {
    kind, key: row.key, class: ERROR_CLASSES.has(found) ? found : 'unknown', attempts: row.attempts, since: row.since,
    attemptUnknown, ...(expiredWindow ? { expiredWindow: true } : {}), generation: row.generation,
  }
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (!LOOPBACK_HOSTS.has(ctx.webServer.host.toLowerCase())) throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const streams = new Set<() => void>()
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: async (req, res) => {
      const controller = new AbortController()
      const onReqClose = () => { if (!req.complete) controller.abort() }
      const onResClose = () => { if (!res.writableEnded) controller.abort() }
      req.on?.('close', onReqClose)
      res.on?.('close', onResClose)
      try {
        let url: URL
        try { url = new URL(req.url ?? '/', 'http://localhost') }
        catch { throw new RouteError(400, 'Malformed request URL') }
        if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
        if ((req.method ?? 'GET') === 'POST' && url.pathname === '/orchestrator/api/webhooks/github') {
          if (!runtime.githubWebhook) { json(res, 404, { error: 'GitHub webhooks are not enabled' }); return }
          const rawBody = await readRawBody(req, 1024 * 1024)
          await runtime.ready
          const result = runtime.githubWebhook(req.headers, rawBody)
          json(res, result.status, result.body)
          return
        }
        if ((req.method ?? 'GET') === 'POST' && url.pathname === '/orchestrator/api/webhooks/feishu') {
          if (!runtime.feishuWebhook) { json(res, 404, { error: 'Feishu webhooks are not enabled' }); return }
          const rawBody = await readRawBody(req, 1024 * 1024)
          await runtime.ready
          const result = runtime.feishuWebhook(req.headers, rawBody)
          json(res, result.status, result.body)
          return
        }
        if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
        await runtime.ready
        if ((req.method ?? 'GET') === 'GET' && url.pathname === '/orchestrator/api/events') {
          if (!runtime.events) { json(res, 404, { error: 'Event stream unavailable' }); return }
          if (controller.signal.aborted || res.destroyed || res.writableEnded) return
          const rawSince = (Array.isArray(req.headers['last-event-id']) ? req.headers['last-event-id'][0] : req.headers['last-event-id'])
            ?? url.searchParams.get('since') ?? undefined
          const lastEventId = rawSince !== undefined && /^\d+$/.test(rawSince) ? Number(rawSince) : undefined
          let unsubscribe: (() => void) | undefined
          let heartbeat: ReturnType<typeof setInterval> | undefined
          let headersSent = false
          let closed = false
          const backlog: string[] = []
          let settle!: () => void
          const finished = new Promise<void>(resolve => { settle = resolve })
          const cleanup = (destroy = false) => {
            if (closed) return
            closed = true
            clearInterval(heartbeat)
            unsubscribe?.()
            unsubscribe = undefined
            streams.delete(stop)
            controller.signal.removeEventListener('abort', stop)
            res.off?.('error', broken)
            // A stalled peer must not retain a potentially growing ServerResponse buffer.
            if (destroy && !res.destroyed) res.destroy()
            else if (!res.writableEnded && !res.destroyed) res.end()
            settle()
          }
          const stop = () => { cleanup() }
          const broken = () => { cleanup(true) }
          const write = (frame: string) => {
            if (closed) return
            try { if (res.write(frame) === false) cleanup(true) } catch { cleanup(true) }
          }
          unsubscribe = runtime.events.subscribe(event => {
            if (controller.signal.aborted || res.writableEnded || res.destroyed) { cleanup(); return }
            const frame = `event: ${event.kind}\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`
            if (!headersSent) { backlog.push(frame); return }
            write(frame)
          }, { lastEventId })
          if (!unsubscribe) { json(res, 503, { error: 'Too many event stream clients' }); return }
          streams.add(stop)
          controller.signal.addEventListener('abort', stop, { once: true })
          res.on?.('error', broken)
          try {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache, no-store',
              connection: 'keep-alive',
              'x-content-type-options': 'nosniff',
            })
            headersSent = true
            // Replay before the current cursor so Last-Event-ID never moves backwards on reconnect.
            for (const frame of backlog) write(frame)
            write(`event: ready\nid: ${runtime.events.latestId()}\ndata: {}\n\n`)
            if (!closed) {
              heartbeat = setInterval(() => {
                if (controller.signal.aborted || res.writableEnded || res.destroyed) { cleanup(); return }
                write(': keepalive\n\n')
              }, 25_000)
              heartbeat.unref?.()
            }
            await finished
          } finally { cleanup() }
          return
        }
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes),
          signal: controller.signal }))
      } catch (error) {
        if (!res.writableEnded && !res.headersSent) json(res, ...failure(error))
        else if (!res.writableEnded) res.end()
      } finally {
        req.off?.('close', onReqClose)
        res.off?.('close', onResClose)
      }
    } })]
  return () => {
    for (const stop of [...streams]) stop()
    for (const dispose of disposers) dispose()
  }
}
