/** Push-driven Feishu Open Platform webhook receiver with URL challenge, SHA-256 signature verification, replay guard, and durable event dedup. */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import type { ReceiveResult, Trigger } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import { feishuTrigger } from './feishu-trigger.ts'

const MAX_SEEN_EVENTS = 2_000
const REPLAY_WINDOW_SECONDS = 300

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

/** Constant-time equality comparison for webhook verification tokens without leaking length differences. */
export function verifyFeishuToken(provided: string | undefined, expected: string): boolean {
  if (!expected || !provided) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * Verifies Feishu's `X-Lark-Signature` (`sha256(timestamp + nonce + encryptKey + rawBody)`) in constant time
 * and enforces a 300-second freshness window on `X-Lark-Request-Timestamp` to reject replay attacks.
 */
export function verifyFeishuSignature(
  rawBody: Buffer,
  headers: IncomingHttpHeaders,
  encryptKey: string,
  nowMs = Date.now(),
): { ok: boolean; reason?: 'missing_headers' | 'invalid_timestamp' | 'stale_timestamp' | 'invalid_signature' } {
  const timestamp = header(headers, 'x-lark-request-timestamp')
  const nonce = header(headers, 'x-lark-request-nonce')
  const signature = header(headers, 'x-lark-signature')
  if (!encryptKey || !timestamp || !nonce || !signature) return { ok: false, reason: 'missing_headers' }
  if (!/^\d{1,13}$/.test(timestamp)) return { ok: false, reason: 'invalid_timestamp' }
  const tsSeconds = Number(timestamp)
  if (!Number.isFinite(tsSeconds)) return { ok: false, reason: 'invalid_timestamp' }
  if (Math.abs(nowMs / 1000 - tsSeconds) > REPLAY_WINDOW_SECONDS) return { ok: false, reason: 'stale_timestamp' }
  if (!/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, reason: 'invalid_signature' }
  const expected = createHash('sha256')
    .update(timestamp + nonce + encryptKey, 'utf8')
    .update(rawBody)
    .digest()
  const provided = Buffer.from(signature, 'hex')
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return { ok: false, reason: 'invalid_signature' }
  }
  return { ok: true }
}

const MentionIdSchema = z.union([
  z.string(),
  z.looseObject({ open_id: z.string().optional(), user_id: z.string().optional(), union_id: z.string().optional() }),
])
const WebhookMentionSchema = z.looseObject({
  key: z.string().optional(),
  id: MentionIdSchema.optional(),
  name: z.string().optional(),
})
const ReceiveMessageEventSchema = z.looseObject({
  sender: z.looseObject({
    sender_id: z.looseObject({
      open_id: z.string().optional(),
      user_id: z.string().optional(),
      union_id: z.string().optional(),
    }).optional(),
    sender_type: z.string().default('user'),
  }),
  message: z.looseObject({
    message_id: z.string().min(1),
    chat_id: z.string().min(1),
    chat_type: z.string().default('group'),
    content: z.string().default(''),
    create_time: z.union([z.string(), z.number()]).transform(v => String(v)),
    root_id: z.string().optional(),
    parent_id: z.string().optional(),
    thread_id: z.string().optional(),
    mentions: z.array(WebhookMentionSchema).optional(),
  }),
})

function extractMessageText(rawContent: string): string {
  if (!rawContent) return ''
  let parsed: unknown
  try { parsed = JSON.parse(rawContent) }
  catch { return rawContent }
  if (typeof parsed === 'string') return parsed
  if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof (parsed as { text?: unknown }).text === 'string') {
    return (parsed as { text: string }).text
  }
  return JSON.stringify(parsed)
}

export interface FeishuWebhookHost {
  enabled(): boolean
  verificationToken(): string | undefined
  encryptKey(): string | undefined
  bot(): { botId: string; appId: string } | undefined
  receive(trigger: Trigger): ReceiveResult
  /** Optional durable KV store backing event_id deduplication across restarts. */
  state?: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V): void }
  onAccepted?(): void
  now?(): number
}

/**
 * Validates and ingests pushed Feishu Open Platform event callbacks into the Orchestrator Engine.
 * Normalizes `im.message.receive_v1` events through `feishuTrigger` so webhook triggers share the exact
 * deterministic Trigger ID (`feishu:<message_id>`) produced by `lark-cli` polling and history backfill.
 */
export class FeishuWebhookIntake {
  private readonly seenEvents = new Set<string>()
  private loaded = false

  constructor(private readonly host: FeishuWebhookHost) {}

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    const persisted = this.host.state?.get(KV.feishu.webhookEvents)
    if (!Array.isArray(persisted)) return
    for (const id of persisted.slice(-MAX_SEEN_EVENTS)) {
      if (typeof id === 'string' && id) this.seenEvents.add(id)
    }
  }

  private rememberEvent(eventId: string | undefined): void {
    if (!eventId) return
    this.ensureLoaded()
    if (this.seenEvents.has(eventId)) return
    while (this.seenEvents.size >= MAX_SEEN_EVENTS) {
      this.seenEvents.delete(this.seenEvents.values().next().value!)
    }
    this.seenEvents.add(eventId)
    this.host.state?.set(KV.feishu.webhookEvents, [...this.seenEvents])
  }

  /** Processes one raw Feishu webhook HTTP request and returns the HTTP status code and JSON body. */
  handle(headers: IncomingHttpHeaders, rawBody: Buffer): { status: number; body: Record<string, unknown> } {
    if (!this.host.enabled()) return { status: 404, body: { error: 'Feishu webhooks are not enabled' } }
    const token = this.host.verificationToken()?.trim() || undefined
    const encryptKey = this.host.encryptKey()?.trim() || undefined
    if (!token && !encryptKey) return { status: 404, body: { error: 'Feishu webhooks are not configured' } }

    const nowMs = this.host.now ? this.host.now() : Date.now()
    if (encryptKey) {
      const checked = verifyFeishuSignature(rawBody, headers, encryptKey, nowMs)
      if (!checked.ok) {
        return { status: 401, body: { error: 'Invalid Feishu webhook signature', reason: checked.reason } }
      }
    }

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawBody.toString('utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object')
      payload = parsed as Record<string, unknown>
    } catch {
      return { status: 400, body: { error: 'Malformed Feishu webhook JSON payload' } }
    }

    // URL verification handshake (v1/v2 callback verification challenge)
    if (payload.type === 'url_verification') {
      const providedToken = typeof payload.token === 'string' ? payload.token : undefined
      if (token && !verifyFeishuToken(providedToken, token)) {
        return { status: 401, body: { error: 'Invalid Feishu verification token' } }
      }
      if (typeof payload.challenge !== 'string' || !payload.challenge) {
        return { status: 400, body: { error: 'Missing url_verification challenge' } }
      }
      return { status: 200, body: { challenge: payload.challenge } }
    }

    const eventHeader = payload.header && typeof payload.header === 'object' && !Array.isArray(payload.header)
      ? payload.header as Record<string, unknown>
      : undefined
    const payloadToken = typeof eventHeader?.token === 'string'
      ? eventHeader.token
      : typeof payload.token === 'string' ? payload.token : undefined
    if (token && !verifyFeishuToken(payloadToken, token)) {
      return { status: 401, body: { error: 'Invalid Feishu verification token' } }
    }

    const eventId = typeof eventHeader?.event_id === 'string' ? eventHeader.event_id : undefined
    this.ensureLoaded()
    if (eventId && this.seenEvents.has(eventId)) {
      return { status: 200, body: { accepted: true, duplicate: true } }
    }

    const eventType = typeof eventHeader?.event_type === 'string'
      ? eventHeader.event_type
      : typeof payload.type === 'string' ? payload.type : ''
    if (eventType !== 'im.message.receive_v1') {
      this.rememberEvent(eventId)
      return { status: 202, body: { ignored: eventType || 'unknown_event' } }
    }

    const bot = this.host.bot()
    if (!bot) {
      return { status: 503, body: { error: 'Feishu bot identity is not ready' } }
    }

    let trigger: Trigger | undefined
    try {
      const parsed = ReceiveMessageEventSchema.parse(payload.event)
      const { sender, message } = parsed
      const senderId = sender.sender_id?.open_id ?? sender.sender_id?.user_id ?? sender.sender_id?.union_id ?? ''
      if (!senderId) throw new Error('Missing sender_id')
      const mentions = (message.mentions ?? []).flatMap(item => {
        const id = typeof item.id === 'string' ? item.id : (item.id?.open_id ?? item.id?.user_id ?? item.id?.union_id ?? '')
        return id ? [{ id, ...(item.key ? { key: item.key } : {}), ...(item.name ? { name: item.name } : {}) }] : []
      })
      const normalized = {
        message_id: message.message_id,
        chat_id: message.chat_id,
        chat_type: message.chat_type === 'p2p' ? 'p2p' : 'group',
        sender_id: senderId,
        sender_type: sender.sender_type === 'user' ? 'user' : 'bot',
        content: extractMessageText(message.content),
        create_time: message.create_time,
        mentions,
        ...(message.root_id ? { root_id: message.root_id } : {}),
        ...(message.parent_id ? { parent_id: message.parent_id } : {}),
        ...(message.thread_id ? { thread_id: message.thread_id } : {}),
      }
      trigger = feishuTrigger(normalized, bot.botId, bot.appId)
    } catch {
      return { status: 400, body: { error: 'Invalid Feishu im.message.receive_v1 payload' } }
    }

    if (!trigger) {
      this.rememberEvent(eventId)
      return { status: 202, body: { ignored: 'self_actor' } }
    }

    const result = this.host.receive(trigger)
    this.rememberEvent(eventId)
    this.host.onAccepted?.()
    return { status: 200, body: { accepted: true, event: eventType, triggerId: trigger.id, result } }
  }
}
