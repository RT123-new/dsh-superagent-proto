/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema } from '../deployment.ts'
import { classifyError, retryDecision, serverNotBeforeOf } from '../app/retry-policy.ts'
import { CliError, splitResponseHeaders, validItems, type Commands, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddress, issueTrigger, IssueSchema, pullTrigger, SOURCE }
  from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, PullRef } from './github-trigger.ts'
import { observePull, pullsOf, readPull, type Pull } from './github-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach, reconcileDue } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
})

const GithubConfigSchema = GithubAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  replaySeconds: z.number().int().min(5).max(3600).default(120),
  reconcileMinutes: z.number().int().min(0).max(1440).default(30),
  reconcileHorizonSeconds: z.number().int().min(60).max(86400).default(3600),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。', en: 'The agent\'s GitHub accounts; receives notifications to it in the repository, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。这个来源接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它，然后重启 dsh-superagent。', en: 'Written owner/name. This Source receives the repository\'s notifications and discussion; saving checks that the agent account can push to it, then restarts dsh-superagent.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the repository, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  // GitHub offers no provider idempotency key. The message-id marker pre-check makes an explicit operator rearm
  // converge (the first post is visible by then), but it cannot prove an immediate automatic retry sees the first
  // post (read-visibility race), so ambiguous post-attempt failures park for explicit recovery instead of auto-retrying.
  channel: { send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // Bare numbers are local shorthand; qualified URLs must name this instance's repository.
  find: (query, config) => {
    const value = query.trim()
    const local = /^#?(\d+)$/.exec(value)?.[1]
    const address = !local && config?.repository ? githubAddress(value, config.repository) : undefined
    const number = local ?? address?.number
    return { threads: number !== undefined ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository this Source watches, as owner/name. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: deployment.repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
/**
 * Seconds to wait before the next poll. A rate-limited failure backs off exponentially with jitter (via the shared retry policy, capped at one hour)
 * instead of re-polling every interval into the same limit; no delay is ever read from error text, and other outcomes keep the configured interval.
 */
export function pollPauseSeconds(configured: number, failures: number, error: unknown, rng: () => number = Math.random, now = Date.now()): number {
  const base = Number.isFinite(configured) && configured > 0 ? configured : 60
  // A trusted server not-before is never shortened or capped: polling earlier would dispatch inside a known embargo.
  const notBefore = error ? serverNotBeforeOf(error) : undefined
  const server = notBefore !== undefined && Number.isFinite(now) && notBefore > now ? Math.ceil((notBefore - now) / 1000) : 0
  if (!error || classifyError(error) !== 'rate_limited') return Math.max(base, server)
  const decision = retryDecision(error, Number.isFinite(failures) ? Math.max(0, failures - 1) : 0, base * 1000, 3600_000, rng, now)
  const backoff = decision.retry ? Math.ceil(decision.delay / 1000) : 0
  return Math.max(base, backoff, server)
}
/** Preserve the original transport error and stop further provider reads as soon as a limit or trusted embargo is observed. */
const mustPause = (error: unknown): boolean => classifyError(error) === 'rate_limited' || (serverNotBeforeOf(error) ?? 0) > Date.now()
/** Clears a stored embargo once a round has succeeded; a failed write leaves the older, longer-or-equal value, which at worst waits once more. */
function clearEmbargo(ctx: SourceContext): void {
  try { if (ctx.state.get(KV.github.notBefore) !== undefined) ctx.state.set(KV.github.notBefore, undefined) } catch { /* retained until the next success */ }
}
/** Rearm: switching the Source back on makes every parked read eligible again, keeping its original `since`, and gives the notifications lane a fresh probe, since the credential may have changed. A restart rearms neither. */
export function rearmParked(ctx: SourceContext): number {
  const retries = { ...ctx.state.get(KV.github.retries) }
  let count = 0
  for (const [number, retry] of Object.entries(retries)) if (retry.parked) { const { parked: _parked, ...rest } = retry; retries[number] = { ...rest, failedAt: new Date().toISOString() }; count += 1 }
  if (count) ctx.state.set(KV.github.retries, retries)
  if (ctx.state.get(KV.github.notificationsLane) !== undefined) ctx.state.set(KV.github.notificationsLane, undefined)
  return count
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  let lastError: unknown
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  // A plain start or restart never rearms: a parked read stays blocked until the owner switches the Source off and on.
  // A trusted server not-before from a failure survives a restart: nothing is read inside a known embargo, yet the loop stays responsive to the Source setting and to stopping.
  let floor = Number(ctx.state.get(KV.github.notBefore))
  if (!Number.isFinite(floor)) floor = 0
  let embargo = floor
  let unsaved = false
  let wasOn = true
  const waitWhileEnabled = async (ms: number): Promise<void> => {
    let left = Number.isFinite(ms) && ms > 0 ? ms : 0
    while (!signal.aborted && ctx.config<GithubConfig>(SOURCE) && left > 0) {
      const step = Math.min(left, 5_000)
      left -= step
      await pause(step, signal)
    }
  }
  while (!signal.aborted) {
    const config = ctx.config<GithubConfig>(SOURCE)
    if (config && !wasOn) rearmParked(ctx)
    wasOn = !!config
    if (!config) {
      ctx.report('github', health('paused', 'sourceOff'))
      failures = 0; lastError = undefined
      await pause(5_000, signal)
      continue
    }
    if (embargo > Date.now()) {
      // An embargo that could not be saved stays an error for as long as it is held in memory only; each slice retries the write.
      if (unsaved) {
        try { ctx.state.set(KV.github.notBefore, String(Math.min(Math.floor(floor), 8.64e15))); unsaved = false } catch { /* still unsaved */ }
      }
      const until = new Date(Math.min(embargo, 8.64e15)).toISOString()
      ctx.report('github', unsaved
        ? { state: 'error', detail: `The server's not-before (${until}) could not be saved, so a restart would forget it; nothing is read until then`, at: new Date().toISOString() }
        : { state: 'paused', detail: `Waiting for the server's not-before (${until}); nothing is read until then`, at: new Date().toISOString() })
      await waitWhileEnabled(Math.min(embargo - Date.now(), 60_000))
      continue
    }
    try {
      interval = await pollRound(ctx, signal); embargo = 0; floor = 0; unsaved = false; clearEmbargo(ctx)
      failures = 0; lastError = undefined
    } catch (error) {
      failures += 1; lastError = error
      const notBefore = serverNotBeforeOf(error)
      const typed = notBefore !== undefined && Number.isFinite(notBefore) && notBefore > Date.now()
      if (typed) floor = Math.max(floor, Math.min(notBefore!, 8.64e15))
      if (typed) {
        try { ctx.state.set(KV.github.notBefore, String(Math.min(Math.floor(notBefore), 8.64e15))) } catch { unsaved = true }
      }
      const failed = pollFailure(failures, config.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
      // The embargo is still honoured in this process; only its survival across a restart is lost. The error text is never copied into health.
      if (unsaved && !signal.aborted) ctx.report('github', { state: 'error', detail: "The server's not-before could not be saved, so a restart would forget it", at: new Date().toISOString() })
    }
    const waitMs = pollPauseSeconds(Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60), failures, lastError) * 1000
    // With a typed server floor the loop above holds and waits in slices, so settings changes, retries of the save and stopping stay responsive.
    if (floor > Date.now()) { embargo = Math.max(embargo, floor, Math.min(Date.now() + waitMs, 8.64e15)); continue }
    await waitWhileEnabled(waitMs)
  }
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  pulls: Map<number, Promise<Pull>>; read: Set<number>; failures: string[]; dropped: number[]; abandoned: number[]; parked: number[]
  tally: Tally
  /** Set when the notifications lane failed this round with the fine-grained-token marker and was parked. */
  notificationsParked: boolean
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], parked: [], tally: { skipped: 0 }, notificationsParked: false })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** `parked` marks a read that kept failing past the retry window: it is kept with its original `since`, not retried, and reported as an error until the Source is rearmed. */
export interface Retry { since: string; pr: boolean; failedAt?: string; attempts?: number; parked?: boolean }
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
/**
 * Marker of GitHub's HTTP 403 when a fine-grained personal access token calls an endpoint it cannot use at all; the notifications
 * endpoints are documented as accepting only personal access tokens (classic). Kept distinct from rate limiting (a different
 * message with typed retry headers) and from bad or revoked credentials (HTTP 401): only this exact 403 parks the lane.
 */
const FINE_GRAINED_UNSUPPORTED = 'Resource not accessible by personal access token'
export const notificationsUnsupported = (error: unknown): boolean =>
  error instanceof CliError && error.code === 403 && error.message.includes(FINE_GRAINED_UNSUPPORTED)
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, number: number, error: unknown, parked = false): void {
  if (deleted(error)) round.dropped.push(number)
  else if (parked) round.parked.push(number)
  else round.failures.push(`#${number}: ${String(error)}`)
  try { ctx.threads.patch(`github:${number}`, { pollError: String(error) }) }
  catch (writeError) {
    // A failed diagnostic write cannot erase the provider's trusted embargo before watch sees it.
    if (mustPause(error)) throw error
    throw writeError
  }
}
function included(raw: string): { headers: string; body: string } {
  const { status, headers, body } = splitResponseHeaders(raw)
  if (status === undefined) {
    const failure = new CliError('GitHub returned no HTTP headers')
    failure.unreadable = true
    throw failure
  }
  return { headers, body: body.trim() }
}
function parseJson(body: string): unknown {
  try { return JSON.parse(body) }
  catch {
    const failure = new CliError('GitHub returned output that is not valid JSON')
    failure.unreadable = true
    throw failure
  }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
/** Polls repository-wide streams (new Issues/PRs, comments, default-branch CI); each stream reads from when it was switched on, resets when switched off, and fails independently. */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const stream of STREAMS) {
    if (stopped(ctx, round)) return
    if (!stream.observed(config)) { ctx.state.set(KV.github.stream(stream.id), undefined); continue }
    try { await readStream(ctx, round, stream.id, stream.path, config) }
    catch (error) {
      if (stopped(ctx, round)) return
      if (mustPause(error)) throw error
      round.failures.push(`${stream.id}: ${String(error)}`)
    }
  }
  // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.github.branchCi)
    ctx.state.set(KV.github.branchCi, seen && { revision: seen.revision })
    return
  }
  try { await pollBranchCi(ctx, round) }
  catch (error) {
    if (stopped(ctx, round)) return
    if (mustPause(error)) throw error
    round.failures.push(`default branch CI: ${String(error)}`)
  }
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor, following every pagination page before the
 * cursor steps one configured replay window before the newest item (`cursorAt`), relying on Trigger ID deduplication so repeated
 * messages are no-ops; a burst sharing one timestamp therefore cannot starve the stream. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), a single-page response ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, id: string, path: string, config: GithubConfig): Promise<void> {
  const name = KV.github.stream(id)
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const reconcile = stored !== undefined && reconcileDue(stored.lastReconciliation, round.started, config.reconcileMinutes)
  const baseSince = Math.max(Date.parse(stored?.since ?? round.started), horizon)
  const since = new Date(reconcile ? Math.max(horizon, Math.min(baseSince, Date.parse(round.started) - config.reconcileHorizonSeconds * 1000)) : baseSince).toISOString()
  const conditional = !reconcile && stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await ctx.commands.withSignal(round.signal).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = included(raw)
  // Read every page before staging anything: a failed later page ingests nothing and leaves the cursor where it was.
  const first = validItems(ListedSchema, z.array(z.unknown()).parse(parseJson(body)), round.tally)
  const rest = /rel="next"/.test(headers)
    ? await ctx.commands.withSignal(round.signal).pages(ListedSchema, `${listed}&page=2`, round.tally)
    : []
  // Deterministic order by (updated_at, id) keeps identical-timestamp bursts stable; trigger identity deduplicates replays.
  const items = [...first, ...rest]
    .sort((a, b) => Date.parse(a.updated_at ?? '') - Date.parse(b.updated_at ?? '') || a.id - b.id)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      await ctx.receive(pr ? pullTrigger(issue.data, login) : issueTrigger(issue.data, login))
      nameThread(ctx, issue.data.number, issue.data.title)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (trigger.text) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString(), (config.replaySeconds + 1) * 1000) : since
  const next = new Date(Math.max(baseSince, Date.parse(moved))).toISOString()
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // A page-one ETag cannot certify later pages. Cache only single-page lists with the exact unchanged request.
  ctx.state.set(name, { since: next, started,
    ...reconcile ? { lastReconciliation: round.started } : stored?.lastReconciliation ? { lastReconciliation: stored.lastReconciliation } : {},
    ...etag && next === since && !/rel="next"/.test(headers) ? { etag } : {} })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const previous = ctx.state.get(KV.github.branchCi)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, `github/commits/${head.sha}/checks`)
    const url = `https://github.com/${ctx.deployment.repository}/commit/${head.sha}`
    await ctx.receive(branchCiTrigger(branch, head.sha, revision, summary, url))
    ctx.threads.describe(`github:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(KV.github.branchCi, { branch, failures: now, revision })
}
/**
 * One polling round: notifications, then observed repository streams, then the PRs of open tickets with their CI, then
 * subscribed Threads. Ordinary failures are independent; a provider limit or trusted retry embargo stops the round immediately.
 * Other read failures (including 404) fail the round toward the error threshold, whereas deleted (410) or abandoned
 * (24h+) threads are recorded only on the thread and in health detail.
 * A notifications lane parked on the documented fine-grained-token limitation is skipped between reconciliation-cadence
 * probes instead of failing every round; the repository streams, ticket PRs and subscribed Threads still run, and their
 * failures still fail the round.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const config = ctx.config<GithubConfig>(SOURCE)
  // A parked notifications lane is skipped between probes; the reconciliation cadence probes it again so a credential or
  // endpoint change resumes the full intake without a restart. A probe failure that is not the unsupported-marker fails the round.
  const lane = ctx.state.get(KV.github.notificationsLane)
  const probe = lane !== undefined && reconcileDue(lane.probeAt, round.started, config?.reconcileMinutes ?? 30)
  const skipped = lane !== undefined && !probe
  const notified = skipped
    ? { value: { count: 0, interval: Math.max(60, config?.pollSeconds ?? 60), reconciled: 0 } }
    : await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  if ('error' in notified && mustPause(notified.error)) throw notified.error
  let laneParked = skipped
  if (!('error' in notified) && !skipped && lane !== undefined) {
    // Only a real probe that ran and succeeded clears the lane; clear immediately so downstream embargoes do not re-park it.
    ctx.state.set(KV.github.notificationsLane, undefined)
    laneParked = false
  }
  if (skipped) {
    for (const [number, retry] of Object.entries(ctx.state.get(KV.github.retries) ?? {})) {
      if (retry.parked) round.read.add(Number(number))
    }
  }
  await pollRepository(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round, 4)
  let result: { count: number; interval: number; reconciled: number }
  if ('error' in notified) {
    if (!notificationsUnsupported(notified.error)) throw notified.error
    ctx.state.set(KV.github.notificationsLane, { since: lane?.since ?? round.started, probeAt: round.started })
    round.notificationsParked = true
    laneParked = true
    result = { count: 0, interval: Math.max(60, config?.pollSeconds ?? 60), reconciled: 0 }
  } else {
    result = notified.value
  }
  const { count, interval, reconciled } = result
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (numbers: number[]) => [...new Set(numbers)].sort((a, b) => a - b).map(number => `#${number}`).join(', ')
  const parkedNote = round.parked.length ? `; parked, not retried until the source is rearmed: ${named(round.parked)}` : ''
  const dropped = parkedNote + (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped${round.tally.rejected?.length ? ` (${round.tally.rejected.slice(0, 5).map(item => `${item.id ?? '?'}: ${item.fields.join('/')}`).join(', ')})` : ''}` : '')
    + (reconciled ? `; reconciliation recovered ${reconciled} earlier` : '')
  if (round.parked.length) {
    ctx.report('github', { state: 'error', detail: `${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  } else if (laneParked) {
    // Honest capability labels: ready only names the repository streams that actually carry intake; with every observe switch
    // off the Source receives nothing, so it reports paused with the reason instead of a silent healthy idle.
    const streams = ([['new Issues', config?.observeIssues], ['new pull requests', config?.observePulls], ['comments', config?.observeComments],
      ['default-branch CI', config?.observeCi]] as const).filter(([, on]) => on).map(([name]) => name).join(', ')
    ctx.report('github', streams
      ? { ...health('ready', 'notificationsUnsupported', { streams }), detail: `${health('ready', 'notificationsUnsupported', { streams }).detail}; next poll ≥ ${interval}s${dropped}`, at: round.started }
      : { ...health('paused', 'notificationsUnsupportedIdle'), at: round.started })
  } else {
    ctx.report('github', { state: 'ready', detail: `${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  }
  return interval
}
/** Fetches the first notifications page with `--include`, then follows Link rel="next" pages from page 2 so the first page is never re-requested. */
async function fetchNotifications(commands: Commands, path: string, tally: Tally): Promise<{ headers: string; notifications: z.infer<typeof NotificationSchema>[] }> {
  const raw = await commands.api(path, '--include')
  const { headers, body } = included(raw)
  const first = validItems(NotificationSchema, z.array(z.unknown()).parse(parseJson(body)), tally)
  const rest = /rel="next"/.test(headers) ? await commands.pages(NotificationSchema, `${path}&page=2`, tally) : []
  return { headers, notifications: [...first, ...rest] }
}
/**
 * Reads notifications since the replay cursor and each Issue or PR they name, advancing the cursor atomically with the
 * retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. The cursor trails each
 * completed scan by the configured replay window (plus a one-second edge guard, because `since` filters strictly
 * after), so a notification GitHub delivers late is still listed; trigger identity deduplicates the overlap. A periodic
 * reconciliation scan over a wider horizon recovers notifications delayed beyond the replay window, at the configured
 * cadence; `reconcileMinutes: 0` switches it off and accepts the residual risk.
 */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number; reconciled: number }> {
  const { state } = ctx
  const commands = ctx.commands.withSignal(round.signal)
  const config = ctx.config<GithubConfig>(SOURCE)
  const replayMs = ((config?.replaySeconds ?? 120) + 1) * 1000
  const since = state.get(KV.github.since) ?? round.started
  if (state.get(KV.github.since) === undefined) state.set(KV.github.since, since)
  const { repository } = ctx.deployment
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const { headers, notifications } = await fetchNotifications(commands, path, round.tally)
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map(Object.entries(retries).map(([number, retry]) => [Number(number), retry]))
  const enqueue = (listed: z.infer<typeof NotificationSchema>[], listedSince: string, reconcile = false): number => {
    let added = 0
    for (const notification of [...listed].reverse()) {
      if (!sameName(notification.repository.full_name, repository)) continue
      const address = githubAddress(notification.subject.url ?? '', repository)
      if (!address || address.discussion) continue
      const { number, pr } = address
      const previous = items.get(number)
      const boundary = reconcile ? listedSince : [state.get(KV.github.cursor(number)) ?? listedSince, listedSince].sort().at(-1)!
      // Reconciliation must read behind a newer thread cursor; merge repeated subjects at the earliest required boundary.
      items.set(number, { ...previous, since: previous ? [previous.since, boundary].sort()[0]! : boundary, pr })
      if (previous) continue
      added += 1
    }
    return added
  }
  enqueue(notifications, since)
  // Periodic reconciliation: a wider scan recovers notifications GitHub delivered later than the replay window covers.
  let reconciled = 0
  let lastReconciliation = state.get(KV.github.scan)?.lastReconciliation
  if (state.get(KV.github.scan) !== undefined && reconcileDue(lastReconciliation, round.started, config?.reconcileMinutes ?? 30)) {
    const horizonMs = (config?.reconcileHorizonSeconds ?? 3600) * 1000
    const wideSince = new Date(Math.min(Date.parse(since), Date.parse(round.started) - horizonMs)).toISOString()
    try {
      const wide = await fetchNotifications(commands, `notifications?all=true&per_page=50&since=${encodeURIComponent(wideSince)}`, round.tally)
      reconciled = enqueue(wide.notifications, wideSince, true)
      lastReconciliation = round.started
    } catch (error) {
      if (mustPause(error)) throw error
      if (!stopped(ctx, round)) round.failures.push(`notification reconciliation: ${String(error)}`)
    }
  }
  for (const [number, item] of items) {
    if (stopped(ctx, round)) return { count: notifications.length, interval, reconciled }
    round.read.add(number)
    if (item.parked) { round.parked.push(number); retries[number] = item; continue }
    try {
      await readNotified(ctx, round, number, item)
      delete retries[number]
    } catch (error) {
      if (stopped(ctx, round)) return { count: notifications.length, interval, reconciled }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const parked = !deleted(error) && Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, number, error, parked)
      if (!deleted(error)) retries[number] = parked ? { ...retry, parked: true } : retry
      else delete retries[number]
      if (mustPause(error)) {
        // Keep retry ownership, but leave the scan cursor untouched so unvisited notifications replay after the embargo.
        try { state.set(KV.github.retries, retries) }
        finally { throw error } // Preserve the embargo even if the retry checkpoint cannot be written.
      }
    }
  }
  // The checkpoint advances only after every notified item is durably processed, atomically with the retry and scan records.
  ctx.atomic(() => {
    state.set(KV.github.since, cursorAt(round.started, replayMs))
    state.set(KV.github.retries, retries)
    state.set(KV.github.scan, { lastCompletedScan: round.started, ...lastReconciliation ? { lastReconciliation } : {} })
  })
  return { count: notifications.length, interval, reconciled }
}
async function readNotified(ctx: SourceContext, round: Round, number: number, item: Retry): Promise<void> {
  const { since } = item
  let isPr = item.pr
  if (!isPr) {
    const issue = await ctx.commands.withSignal(round.signal).api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await ctx.receive(issueTrigger(issue, login))
      await intakeComments(ctx, { number, isPr: false, url: issue.html_url }, since, round)
      nameThread(ctx, number, issue.title)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, number)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(opened, login))
    }
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
    if (pr.title) nameThread(ctx, number, pr.title)
  }
  const replayMs = ((ctx.config<GithubConfig>(SOURCE)?.replaySeconds ?? 120) + 1) * 1000
  ctx.state.set(KV.github.cursor(number), cursorAt(round.started, replayMs))
  ctx.threads.patch(`github:${number}`, { pollError: undefined })
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, number: number): Promise<Pull> {
  let read = round.pulls.get(number)
  if (!read) {
    read = readPull(ctx, number, round.signal).then(async pr => { await observePull(ctx, pr); return pr })
    round.pulls.set(number, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  const pathFor = (kind: typeof kinds[number]) => {
    const suffix = `&since=${encodeURIComponent(since)}`
    return kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}`
      : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}`
      : `pulls/${ref.number}/reviews?per_page=100`
  }
  const settled = await Promise.allSettled(kinds.map(kind => commands.pages(CommentSchema, pathFor(kind), round.tally)))
  if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
  const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
  if (rejected.length) throw rejected.find(mustPause) ?? rejected[0]
  for (let index = 0; index < kinds.length; index++) {
    const kind = kinds[index]!
    const comments = (settled[index] as PromiseFulfilledResult<GithubComment[]>).value
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const numbers = [...new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)))]
  if (!numbers.length) return
  let pausedError: unknown
  let hasPaused = false
  const pollOne = async (number: number) => {
    try {
      const pr = await pull(ctx, round, number)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, number, pr)
    } catch (error) {
      if (stopped(ctx, round)) return
      failed(ctx, round, number, error)
      if (mustPause(error) && !hasPaused) { pausedError = error; hasPaused = true }
    }
  }
  await pollOne(numbers[0]!)
  if (hasPaused) throw pausedError
  if (stopped(ctx, round) || numbers.length <= 1) return
  let next = 1
  const workerCount = Math.min(4, numbers.length - 1)
  const run = async () => {
    while (!stopped(ctx, round) && !hasPaused) {
      const number = numbers[next++]
      if (number === undefined) return
      await pollOne(number)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, run))
  if (hasPaused) throw pausedError
}
/** Polls a PR's CI checks; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, number: number, pr: Pull): Promise<void> {
  const snapshot = await pullChecks(ctx.commands.withSignal(round.signal), pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const previous = ctx.state.get(KV.github.ci(number))
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`)))
  ctx.state.set(KV.github.ci(number), { fingerprint, revision })
  ctx.threads.describe(`github:${number}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
function nameThread(ctx: SourceContext, number: number, title: string): void {
  ctx.threads.patch(`github:${number}`, { title })
  ctx.threads.describe(`github:${number}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal), concurrency = 1): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error)) round.dropped.push(Number(thread.ref.id)); else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(Number(thread.ref.id)), mustPause, concurrency)
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const number = Number(thread.ref.id)
  if (!number) throw new Error('Subscribed thread has no GitHub issue or PR number')
  round.read.add(number)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await ctx.commands.withSignal(round.signal).api(IssueSchema, `issues/${number}`)
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, number, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(number)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, number)
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
  } else await intakeComments(ctx, { number, isPr: false }, since, round)
  const replayMs = ((ctx.config<GithubConfig>(SOURCE)?.replaySeconds ?? 120) + 1) * 1000
  ctx.state.set(checkpoint, cursorAt(round.started, replayMs))
}
