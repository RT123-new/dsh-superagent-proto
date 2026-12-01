/** HMAC-SHA256-verified GitHub webhook receiver translating live repository events into domain Triggers and closes. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import type { ReceiveResult, ThreadRef, Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { CommentSchema, IssueSchema, SOURCE, commentTrigger, issueTrigger, pullTrigger } from './github-trigger.ts'

const MAX_SEEN_DELIVERIES = 5_000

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

const RepoSchema = z.looseObject({ full_name: z.string() })
const UserLoginSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable().transform(u => u ?? { login: 'ghost', type: 'User' })
const WebhookPullSchema = z.looseObject({
  number: z.number(),
  title: z.string().default(''),
  body: z.string().nullish(),
  user: z.preprocess(value => value ?? null, UserLoginSchema),
  created_at: z.string().optional(),
  closed_at: z.string().nullish(),
  merged_at: z.string().nullish(),
  merged: z.boolean().optional(),
  html_url: z.string(),
})

export interface GithubWebhookHost {
  secret(): string | undefined
  repository(): string | undefined
  login(): string | undefined
  receive(trigger: Trigger): ReceiveResult
  threadClosed(ref: ThreadRef, outcome: 'merged' | 'closed', at: string): void
  onAccepted?(): void
}

/**
 * Validates and ingests signed GitHub webhook deliveries into the Orchestrator Engine using the same Trigger IDs as polling
 * so webhook events and fallback polling deduplicate cleanly. Fails closed with HTTP 404 when no webhook secret is configured.
 */
export class GithubWebhookIntake {
  private readonly seenDeliveries = new Set<string>()

  constructor(private readonly host: GithubWebhookHost) {}

  private rememberDelivery(deliveryId: string | undefined): void {
    if (!deliveryId) return
    if (this.seenDeliveries.has(deliveryId)) return
    if (this.seenDeliveries.size >= MAX_SEEN_DELIVERIES) {
      this.seenDeliveries.delete(this.seenDeliveries.values().next().value!)
    }
    this.seenDeliveries.add(deliveryId)
  }

  /** Processes one raw GitHub webhook HTTP request and returns the response status and JSON body. */
  handle(headers: IncomingHttpHeaders, rawBody: Buffer): { status: number; body: Record<string, unknown> } {
    const secret = this.host.secret()
    if (!secret) return { status: 404, body: { error: 'GitHub webhooks are not enabled' } }

    const sig = header(headers, 'x-hub-signature-256')
    if (!verifyGithubSignature(rawBody, sig, secret)) {
      return { status: 401, body: { error: 'Invalid webhook signature' } }
    }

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
    const action = typeof payload.action === 'string' ? payload.action : ''
    let receiveResult: ReceiveResult | undefined
    let closed = false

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
      } else if (event === 'pull_request' && action === 'opened') {
        const pr = WebhookPullSchema.parse(payload.pull_request)
        if (login && sameName(pr.user.login, login)) {
          this.rememberDelivery(deliveryId)
          return { status: 202, body: { ignored: 'self_actor' } }
        }
        receiveResult = this.host.receive(pullTrigger({
          number: pr.number, title: pr.title, body: pr.body, user: pr.user,
          created_at: pr.created_at ?? new Date().toISOString(), html_url: pr.html_url,
        }, login))
      } else if (event === 'pull_request' && action === 'closed') {
        const pr = WebhookPullSchema.parse(payload.pull_request)
        const outcome = pr.merged ? 'merged' : 'closed'
        this.host.threadClosed({ source: SOURCE, id: String(pr.number) }, outcome, pr.merged_at ?? pr.closed_at ?? new Date().toISOString())
        closed = true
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
    return { status: 200, body: { accepted: true, event, ...(receiveResult !== undefined ? { result: receiveResult } : {}), ...(closed ? { closed: true } : {}) } }
  }
}
