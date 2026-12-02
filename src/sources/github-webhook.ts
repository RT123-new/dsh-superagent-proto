/** HMAC-SHA256-verified GitHub webhook receiver translating live repository events into domain Triggers, PR bindings, and CI transitions. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import type { ReceiveResult, ThreadFact, ThreadRef, Ticket, Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { KV, type Key } from '../kv.ts'
import { pullsOf, ticketBranch } from './github-pull.ts'
import { ciFact } from './github-read.ts'
import { CommentSchema, IssueSchema, SOURCE, branchCiTrigger, ciTrigger, commentTrigger, githubPage, issueTrigger, pullTrigger } from './github-trigger.ts'

const MAX_SEEN_DELIVERIES = 2_000
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'])
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

/** Verifies GitHub's `X-Hub-Signature-256` HMAC-SHA256 digest over raw request bytes in constant time. */
export function verifyGithubSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false
  const providedHex = signatureHeader.slice('sha256='.length)
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const provided = Buffer.from(providedHex, 'hex')
  return expected.length === provided.length && timingSafeEqual(expected, provided)
}

const RepoSchema = z.looseObject({ full_name: z.string(), default_branch: z.string().optional() })
const UserLoginSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable().transform(u => u ?? { login: 'ghost', type: 'User' })
const WebhookPullSchema = z.looseObject({
  number: z.number(),
  title: z.string().default(''),
  body: z.string().nullish(),
  state: z.string().optional(),
  user: z.preprocess(value => value ?? null, UserLoginSchema),
  created_at: z.string().optional(),
  closed_at: z.string().nullish(),
  merged_at: z.string().nullish(),
  merged: z.boolean().optional(),
  auto_merge: z.unknown().optional(),
  html_url: z.string(),
  head: z.looseObject({
    sha: z.string(),
    ref: z.string(),
    repo: z.looseObject({ full_name: z.string() }).nullish(),
  }).optional(),
})
const WebhookPrRefSchema = z.looseObject({ number: z.number() })
const CheckSuiteSchema = z.looseObject({
  head_sha: z.string(),
  head_branch: z.string().nullish(),
  conclusion: z.string().nullish(),
  app: z.looseObject({ name: z.string().optional() }).nullish(),
  pull_requests: z.array(WebhookPrRefSchema).default([]),
})
const WorkflowRunSchema = z.looseObject({
  name: z.string().default('workflow'),
  head_sha: z.string(),
  head_branch: z.string().nullish(),
  conclusion: z.string().nullish(),
  html_url: z.string().optional(),
  pull_requests: z.array(WebhookPrRefSchema).default([]),
})

export interface GithubWebhookHost {
  secret(): string | undefined
  repository(): string | undefined
  login(): string | undefined
  defaultBranch?(): string | undefined
  receive(trigger: Trigger): ReceiveResult
  threadClosed(ref: ThreadRef, outcome: 'merged' | 'closed', at: string): void
  /** Optional durable KV store backing delivery dedup and CI transition tracking across restarts. */
  state?: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V): void }
  /** Open tickets used to auto-bind agent-authored branch PRs and map branch CI runs to PRs. */
  openTickets?(): Ticket[]
  /** Binds an open ticket to follow a PR thread (`own = true` for agent-authored branch PRs). */
  bindPullRequest?(ticketId: string, ref: ThreadRef, own?: boolean, meta?: { number: number; isPr: true; url: string; prAuthor: string }): void
  /** Updates thread metadata (`label`, `url`, `facts`) when PR or CI state changes. */
  describeThread?(key: string, patch: { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }): void
  onAccepted?(): void
}

/**
 * Validates and ingests signed GitHub webhook deliveries into the Orchestrator Engine using the same Trigger IDs as polling
 * so webhook events and fallback polling deduplicate cleanly. Persists a bounded ring buffer of seen delivery IDs in SQLite KV
 * when `host.state` is provided, and fails closed with HTTP 404 when no webhook secret is configured.
 */
export class GithubWebhookIntake {
  private readonly seenDeliveries = new Set<string>()
  private deliveriesLoaded = false

  constructor(private readonly host: GithubWebhookHost) {}

  private ensureLoaded(): void {
    if (this.deliveriesLoaded) return
    this.deliveriesLoaded = true
    const persisted = this.host.state?.get(KV.github.webhookDeliveries)
    if (!Array.isArray(persisted)) return
    for (const id of persisted.slice(-MAX_SEEN_DELIVERIES)) {
      if (typeof id === 'string' && id) this.seenDeliveries.add(id)
    }
  }

  private rememberDelivery(deliveryId: string | undefined): void {
    if (!deliveryId) return
    this.ensureLoaded()
    if (this.seenDeliveries.has(deliveryId)) return
    while (this.seenDeliveries.size >= MAX_SEEN_DELIVERIES) {
      this.seenDeliveries.delete(this.seenDeliveries.values().next().value!)
    }
    this.seenDeliveries.add(deliveryId)
    this.host.state?.set(KV.github.webhookDeliveries, [...this.seenDeliveries])
  }

  /** Attempts to auto-bind an open agent-authored branch PR to the unique matching open ticket (mirroring `observePull`). */
  private tryAutoBindPull(pr: z.infer<typeof WebhookPullSchema>, configuredRepo: string, login: string): string | undefined {
    if (!login || pr.state === 'closed' || pr.merged) return undefined
    if (!sameName(pr.user.login, login)) return undefined
    const headRef = pr.head?.ref
    if (!headRef) return undefined
    const headRepo = pr.head?.repo?.full_name
    if (headRepo && !sameName(headRepo, configuredRepo)) return undefined
    const open = this.host.openTickets?.() ?? []
    const candidates = open.filter(ticket => ticketBranch(ticket, headRef))
    if (candidates.length !== 1) return undefined
    const ticket = candidates[0]!
    const owner = open.find(item => pullsOf(item, true).includes(pr.number))
    if (owner && owner.id !== ticket.id) return undefined
    const reopened = ticket.follows?.some(item => item.thread === `${SOURCE}:${pr.number}` && item.closed)
    if (!reopened && !pullsOf(ticket, true).every(number => number === pr.number)) return undefined
    this.host.bindPullRequest?.(ticket.id, { source: SOURCE, id: String(pr.number) }, true, {
      number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login,
    })
    return ticket.id
  }

  /** Synthesizes deterministic PR or default-branch CI triggers when a completed check suite or workflow run flips status. */
  private handleCiCompleted(input: {
    configuredRepo: string
    defaultBranch?: string | undefined
    login: string
    name: string
    headSha: string
    headBranch: string | null | undefined
    conclusion: string | null | undefined
    htmlUrl?: string | undefined
    pullNumbers: number[]
  }): { triggered: number; receiveResults: ReceiveResult[] } {
    const failing = FAILING_CONCLUSIONS.has(input.conclusion ?? '')
    const status = failing ? 'failing' : 'passing'
    const receiveResults: ReceiveResult[] = []

    const prNumbers = new Set<number>(input.pullNumbers)
    if (!prNumbers.size && input.headBranch) {
      for (const ticket of this.host.openTickets?.() ?? []) {
        if (ticketBranch(ticket, input.headBranch)) {
          for (const num of pullsOf(ticket, true)) prNumbers.add(num)
        }
      }
    }

    if (prNumbers.size > 0) {
      for (const number of prNumbers) {
        const previous = this.host.state?.get(KV.github.ci(number))
        const fingerprint = failing ? `webhook:failing:${input.name}` : 'webhook:passing'
        const shouldEmit = previous ? previous.fingerprint !== fingerprint : failing
        const revision = shouldEmit ? (previous ? previous.revision + 1 : 1) : (previous?.revision ?? 0)
        if (shouldEmit) {
          const shortSha = input.headSha.slice(0, 7)
          const summary = failing
            ? `CI failed on PR #${number} at ${shortSha}: ${input.name} (${input.conclusion ?? 'failure'})\nRead github/pulls/${number}/checks for every check.`
            : `CI passed on PR #${number} at ${shortSha}: ${input.name}\nRead github/pulls/${number}/checks for every check.`
          const prUrl = githubPage(input.configuredRepo, number, true)
          receiveResults.push(this.host.receive(ciTrigger({ number, html_url: prUrl, user: { login: input.login || 'github' } }, revision, summary)))
        }
        this.host.state?.set(KV.github.ci(number), { fingerprint, revision })
        this.host.describeThread?.(`github:${number}`, { facts: { ci: ciFact({ failed: failing ? 1 : 0, running: 0 }) } })
      }
      return { triggered: receiveResults.length, receiveResults }
    }

    if (input.headBranch && input.defaultBranch && input.headBranch === input.defaultBranch) {
      const previous = this.host.state?.get(KV.github.branchCi)
      const prevFailed = (previous?.failures?.length ?? 0) > 0
      const url = input.htmlUrl ?? `https://github.com/${input.configuredRepo}/commit/${input.headSha}`
      const shortSha = input.headSha.slice(0, 7)
      if (failing) {
        const failures = [input.name]
        if (!prevFailed || JSON.stringify(previous?.failures) !== JSON.stringify(failures)) {
          const revision = (previous?.revision ?? 0) + 1
          const summary = `CI failed on ${input.headBranch} at ${shortSha}: ${input.name} (${input.conclusion ?? 'failure'})\nRead github/commits/${input.headSha}/checks for every check.`
          receiveResults.push(this.host.receive(branchCiTrigger(input.headBranch, input.headSha, revision, summary, url)))
          this.host.state?.set(KV.github.branchCi, { branch: input.headBranch, failures, revision })
        }
      } else if (prevFailed) {
        const revision = (previous?.revision ?? 0) + 1
        const summary = `CI passed on ${input.headBranch} at ${shortSha}: ${input.name}\nRead github/commits/${input.headSha}/checks for every check.`
        receiveResults.push(this.host.receive(branchCiTrigger(input.headBranch, input.headSha, revision, summary, url)))
        this.host.state?.set(KV.github.branchCi, { branch: input.headBranch, failures: [], revision })
      } else if (!previous) {
        this.host.state?.set(KV.github.branchCi, { branch: input.headBranch, failures: [], revision: 0 })
      }
    }

    return { triggered: receiveResults.length, receiveResults }
  }

  /** Processes one raw GitHub webhook HTTP request and returns the response status and JSON body. */
  handle(headers: IncomingHttpHeaders, rawBody: Buffer): { status: number; body: Record<string, unknown> } {
    const secret = this.host.secret()
    if (!secret) return { status: 404, body: { error: 'GitHub webhooks are not enabled' } }

    const sig = header(headers, 'x-hub-signature-256')
    if (!verifyGithubSignature(rawBody, sig, secret)) {
      return { status: 401, body: { error: 'Invalid webhook signature' } }
    }

    this.ensureLoaded()
    const deliveryId = header(headers, 'x-github-delivery')
    if (deliveryId && this.seenDeliveries.has(deliveryId)) {
      return { status: 200, body: { accepted: true, duplicate: true } }
    }

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawBody.toString('utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object')
      payload = parsed as Record<string, unknown>
    } catch {
      return { status: 400, body: { error: 'Malformed webhook JSON payload' } }
    }

    const event = header(headers, 'x-github-event') ?? ''
    if (event === 'ping') {
      this.rememberDelivery(deliveryId)
      return { status: 200, body: { ok: true, pong: true } }
    }

    const configuredRepo = this.host.repository()
    const repoResult = RepoSchema.safeParse(payload.repository)
    if (!configuredRepo || !repoResult.success || !sameName(repoResult.data.full_name, configuredRepo)) {
      this.rememberDelivery(deliveryId)
      return { status: 202, body: { ignored: 'repository_mismatch' } }
    }

    const login = this.host.login() ?? ''
    const defaultBranch = repoResult.data.default_branch ?? this.host.defaultBranch?.()
    const action = typeof payload.action === 'string' ? payload.action : ''
    let receiveResult: ReceiveResult | undefined
    let closed = false
    let boundTicketId: string | undefined
    let ciTriggered = 0

    try {
      if (event === 'issues' && action === 'opened') {
        const issue = IssueSchema.parse(payload.issue)
        if (login && sameName(issue.user.login, login)) {
          this.rememberDelivery(deliveryId)
          return { status: 202, body: { ignored: 'self_actor' } }
        }
        receiveResult = this.host.receive(issueTrigger(issue, login))
      } else if (event === 'issues' && action === 'closed') {
        const issue = z.looseObject({ number: z.number(), closed_at: z.string().nullish() }).parse(payload.issue)
        this.host.threadClosed({ source: SOURCE, id: String(issue.number) }, 'closed', issue.closed_at ?? new Date().toISOString())
        closed = true
      } else if (event === 'pull_request' && (action === 'opened' || action === 'reopened' || action === 'synchronize' || action === 'edited')) {
        const pr = WebhookPullSchema.parse(payload.pull_request)
        boundTicketId = this.tryAutoBindPull(pr, configuredRepo, login)
        this.host.describeThread?.(`github:${pr.number}`, {
          ...(pr.title ? { label: `#${pr.number} ${pr.title}` } : {}),
          url: pr.html_url,
          facts: { autoMerge: pr.auto_merge != null ? AUTO_MERGE_ON : null },
        })
        if (action === 'synchronize' && pr.head?.sha) {
          const previous = this.host.state?.get(KV.github.ci(pr.number))
          this.host.state?.set(KV.github.ci(pr.number), { fingerprint: `webhook:pending:${pr.head.sha}`, revision: previous?.revision ?? 0 })
        }
        if (action === 'opened') {
          if (login && sameName(pr.user.login, login)) {
            this.rememberDelivery(deliveryId)
            if (boundTicketId) {
              this.host.onAccepted?.()
              return { status: 200, body: { accepted: true, event, bound: boundTicketId } }
            }
            return { status: 202, body: { ignored: 'self_actor' } }
          }
          receiveResult = this.host.receive(pullTrigger({
            number: pr.number, title: pr.title, body: pr.body, user: pr.user,
            created_at: pr.created_at ?? new Date().toISOString(), html_url: pr.html_url,
          }, login))
        }
      } else if (event === 'pull_request' && action === 'closed') {
        const pr = WebhookPullSchema.parse(payload.pull_request)
        const outcome = pr.merged ? 'merged' : 'closed'
        this.host.threadClosed({ source: SOURCE, id: String(pr.number) }, outcome, pr.merged_at ?? pr.closed_at ?? new Date().toISOString())
        this.host.describeThread?.(`github:${pr.number}`, { facts: { autoMerge: null } })
        closed = true
      } else if (event === 'check_suite' && action === 'completed') {
        const suite = CheckSuiteSchema.parse(payload.check_suite)
        const ci = this.handleCiCompleted({
          configuredRepo,
          defaultBranch,
          login,
          name: suite.app?.name || 'check_suite',
          headSha: suite.head_sha,
          headBranch: suite.head_branch,
          conclusion: suite.conclusion,
          pullNumbers: suite.pull_requests.map(pr => pr.number),
        })
        ciTriggered = ci.triggered
        receiveResult = ci.receiveResults[0]
      } else if (event === 'workflow_run' && action === 'completed') {
        const run = WorkflowRunSchema.parse(payload.workflow_run)
        const ci = this.handleCiCompleted({
          configuredRepo,
          defaultBranch,
          login,
          name: run.name,
          headSha: run.head_sha,
          headBranch: run.head_branch,
          conclusion: run.conclusion,
          htmlUrl: run.html_url,
          pullNumbers: run.pull_requests.map(pr => pr.number),
        })
        ciTriggered = ci.triggered
        receiveResult = ci.receiveResults[0]
      } else if (event === 'issue_comment' && action === 'created') {
        const comment = CommentSchema.parse(payload.comment)
        const issue = IssueSchema.pick({ number: true, html_url: true, pull_request: true }).parse(payload.issue)
        if (login && sameName(comment.user.login, login)) {
          this.rememberDelivery(deliveryId)
          return { status: 202, body: { ignored: 'self_actor' } }
        }
        const trigger = commentTrigger(comment, { number: issue.number, isPr: !!issue.pull_request, url: issue.html_url }, 'conversation', login)
        if (trigger.text) receiveResult = this.host.receive(trigger)
      } else if (event === 'pull_request_review' && action === 'submitted') {
        const pr = WebhookPullSchema.pick({ number: true, html_url: true, user: true }).parse(payload.pull_request)
        const review = CommentSchema.parse({ ...(payload.review as Record<string, unknown>), created_at: (payload.review as { submitted_at?: string })?.submitted_at })
        if (login && sameName(review.user.login, login)) {
          this.rememberDelivery(deliveryId)
          return { status: 202, body: { ignored: 'self_actor' } }
        }
        const trigger = commentTrigger(review, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, 'review', login)
        if (trigger.text) receiveResult = this.host.receive(trigger)
      } else if (event === 'pull_request_review_comment' && action === 'created') {
        const pr = WebhookPullSchema.pick({ number: true, html_url: true, user: true }).parse(payload.pull_request)
        const comment = CommentSchema.parse(payload.comment)
        if (login && sameName(comment.user.login, login)) {
          this.rememberDelivery(deliveryId)
          return { status: 202, body: { ignored: 'self_actor' } }
        }
        const trigger = commentTrigger(comment, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, 'inline', login)
        if (trigger.text) receiveResult = this.host.receive(trigger)
      } else {
        this.rememberDelivery(deliveryId)
        return { status: 202, body: { ignored: `${event}:${action}` } }
      }
    } catch {
      return { status: 400, body: { error: `Invalid ${event} webhook payload` } }
    }

    this.rememberDelivery(deliveryId)
    this.host.onAccepted?.()
    return {
      status: 200,
      body: {
        accepted: true,
        event,
        ...(receiveResult !== undefined ? { result: receiveResult } : {}),
        ...(closed ? { closed: true } : {}),
        ...(boundTicketId ? { bound: boundTicketId } : {}),
        ...(ciTriggered > 0 ? { ciTriggered } : {}),
      },
    }
  }
}
