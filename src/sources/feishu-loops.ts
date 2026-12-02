/** Feishu background loops: live event stream consumer, chat/topic history backfill, chat name refresh, and subscribed thread polling. */
import { spawn } from 'node:child_process'
import { z } from 'zod'
import { threadKey, type Thread, type Trigger } from '../core/index.ts'
import { feishuChatLink } from './feishu-channel.ts'
import type { FeishuBot } from '../deployment.ts'
import { serverNotBeforeOf } from '../app/retry-policy.ts'
import { terminateChild, validItems, type Tally } from '../infra/commands.ts'
import { readFeishu, type FeishuRef } from './feishu-read.ts'
import { feishuRef, feishuTime, feishuTrigger, HistoricalMessageSchema, historyEvent, HistoryPageSchema, SOURCE, topicEvent }
  from './feishu-trigger.ts'
import { health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, polled, pollThreads as pollEach, reconcileDue, recoverySince } from './poll.ts'
export { reconcileDue, recoverySince } from './poll.ts'
import type { FeishuConfig } from './feishu.ts'

interface Embargo { untilMs: number }
const STDERR_LINE_LIMIT = 16 * 1024
const MAX_SEEN_IDS = 5000

const noteEmbargo = (embargo: Embargo, error: unknown): boolean => {
  const notBefore = serverNotBeforeOf(error)
  if (notBefore !== undefined && Number.isFinite(notBefore) && notBefore > Date.now()) {
    embargo.untilMs = Math.max(embargo.untilMs, Math.min(notBefore, 8.64e15))
    return true
  }
  return false
}

const sanitizeDiagnostic = (line: string): string =>
  line.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 500)

async function sleepUntil(untilMs: number, signal: AbortSignal, keepWaiting: () => boolean, floorMs: () => number): Promise<void> {
  let remaining = Math.max(0, untilMs - Date.now())
  while (!signal.aborted && keepWaiting()) {
    const floorRemaining = Math.max(0, floorMs() - Date.now())
    const step = Math.max(remaining, floorRemaining)
    if (step <= 0) break
    const slice = Math.min(step, 5_000)
    await pause(slice, signal)
    remaining = Math.max(0, remaining - slice)
  }
}

export const runFeishu = (ctx: SourceContext, signal: AbortSignal): Promise<unknown> => {
  const embargo: Embargo = { untilMs: 0 }
  return Promise.allSettled([watch, backfillLoop, chatNamesLoop].map(loop => loop(ctx, signal, embargo)))
}
const enabled = (ctx: SourceContext): FeishuConfig | undefined => ctx.config<FeishuConfig>(SOURCE)
const bot = (ctx: SourceContext): FeishuBot => {
  const resolved = ctx.deployment.feishu
  if (!resolved) throw new Error('The Feishu Source has no working bot CLI')
  return resolved
}
async function receive(ctx: SourceContext, trigger: Trigger): Promise<void> {
  await ctx.receive(trigger)
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: chatLink(ctx, chatId), facts: { chat } })
}
const chatLink = (ctx: SourceContext, chatId: string): string => feishuChatLink(ctx.deployment.feishu?.brand ?? 'feishu', chatId)
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.feishu) return true
  const waiting = health('paused', ctx.configured() ? 'feishuCliUnset' : 'setupPending')
  ctx.report('feishu', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}

/** Runs the live event consumer only while the Source is enabled; disabling it stops the consumer within five seconds. */
async function watch(ctx: SourceContext, signal: AbortSignal, embargo: Embargo): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let retry: number | undefined
  while (!signal.aborted) {
    if (!enabled(ctx)) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      await pause(5000, signal)
      continue
    }
    if (embargo.untilMs > Date.now()) {
      ctx.report('feishu', { state: 'paused', detail: `Waiting for Feishu rate-limit embargo until ${new Date(embargo.untilMs).toISOString()}` })
      await sleepUntil(embargo.untilMs, signal, () => !!enabled(ctx), () => embargo.untilMs)
      continue
    }
    const running = new AbortController()
    const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
    const stop = () => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const began = Date.now()
    try { await consume(ctx, running.signal) }
    catch (error) {
      noteEmbargo(embargo, error)
      if (!running.signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) })
    }
    finally { clearInterval(check); signal.removeEventListener('abort', stop) }
    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await sleepUntil(Date.now() + retry, signal, () => !!enabled(ctx), () => embargo.untilMs)
  }
}
/** Wait before restarting the event consumer: 1s after a run that stayed up for a minute, otherwise exponential backoff up to 60s. */
export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)
/** Byte-bounded NDJSON framing. Pulling one line at a time propagates backpressure to the child stream.
 * Undefined represents one oversized discarded frame; the next valid line remains readable.
 */
export async function* boundedEventLines(input: AsyncIterable<Buffer>, limit = 1_048_576): AsyncGenerator<string | undefined> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_048_576) throw new RangeError('Invalid event line limit')
  const buffer = Buffer.allocUnsafe(limit)
  let used = 0; let oversized = false
  for await (const chunk of input) {
    for (let at = 0; at < chunk.length;) {
      const lf = chunk.indexOf(10, at)
      const end = lf < 0 ? chunk.length : lf
      const size = end - at
      if (!oversized) {
        if (used + size > limit) { oversized = true; used = 0 }
        else { chunk.copy(buffer, used, at, end); used += size }
      }
      if (lf < 0) break
      yield oversized ? undefined : buffer.subarray(0, used).toString('utf8').replace(/\r$/, '')
      used = 0; oversized = false; at = lf + 1
    }
  }
  if (oversized || used) yield oversized ? undefined : buffer.subarray(0, used).toString('utf8').replace(/\r$/, '')
}
async function consume(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  const child = spawn(bot(ctx).cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
  })
  let diagnostic = ''; let ready = false; let reportedError = false; let timedOut = false; let stopping = false
  let cancelForce: (() => void) | undefined
  const stop = (): void => {
    if (stopping) return
    stopping = true
    child.stdin?.end()
    cancelForce = terminateChild(child)
  }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => {
    timedOut = true
    diagnostic = 'Feishu event consumer did not become ready within 45 seconds'
    stop()
  }, 45_000)
  const stderrLoop = (async () => {
    try {
      for await (const line of boundedEventLines(child.stderr, STDERR_LINE_LIMIT)) {
        if (signal.aborted || timedOut) break
        if (line === undefined) {
          diagnostic = 'Feishu event consumer stderr line exceeded 16 KiB'
          continue
        }
        const clean = sanitizeDiagnostic(line)
        diagnostic = clean
        if (line.startsWith('[event] ready')) {
          ready = true; clearTimeout(timeout)
          // stdout/stderr are independent streams: readiness must not erase frame/parse or fatal errors already observed in this run.
          if (!reportedError) ctx.report('feishu', { state: 'ready', detail: 'Listening for bot events', at: new Date().toISOString() })
        } else if (/drop|error/i.test(line)) {
          reportedError = true
          ctx.report('feishu', { state: 'error', detail: clean })
        } else if (/WARN/.test(line)) {
          ctx.report('feishu', { state: 'error', detail: clean })
        }
      }
    } catch (error) {
      if (!stopping && !signal.aborted) throw error
    }
  })()
  // Avoid unhandled rejections if child.stderr is destroyed while stdout is still being awaited.
  stderrLoop.catch(() => {})
  // Register lifecycle listeners before reading; the process can exit while persistence is pending.
  // Resolve with an error rather than reject early while the reader is still active.
  const closed = new Promise<Error | undefined>(resolve => {
    child.once('error', error => resolve(error))
    child.once('close', code => resolve(signal.aborted ? undefined : new Error(`Feishu event consumer exited (${code}, ready=${ready}): ${diagnostic}`)))
  })
  if (signal.aborted) stop()
  const reportFrameError = (detail: string) => { reportedError = true; ctx.report('feishu', { state: 'error', detail }) }
  try {
    try {
      for await (const line of boundedEventLines(child.stdout)) {
        if (signal.aborted) break
        if (line === undefined) { reportFrameError('Feishu event exceeds 1 MiB'); continue }
        let value: unknown
        try { value = JSON.parse(line) } catch { reportFrameError('Invalid Feishu event JSON'); continue }
        try {
          const trigger = feishuTrigger(value, bot(ctx).botId, bot(ctx).appId)
          if (!trigger || !enabled(ctx) || signal.aborted) continue
          const chats = ctx.state.get(KV.feishu.chats) ?? {}
          chats[String(trigger.meta.chatId)] = trigger.meta.direct === true
          ctx.state.set(KV.feishu.chats, chats)
          await receive(ctx, trigger)
        } catch (error) { reportFrameError(String(error)) }
      }
    } catch (error) {
      if (!stopping && !signal.aborted) throw error
    }
    const failure = await closed
    if (failure && !signal.aborted) throw failure
  } finally {
    clearTimeout(timeout); signal.removeEventListener('abort', stop)
    if (child.exitCode === null && child.signalCode === null) { stop(); await closed }
    else { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy() }
    await stderrLoop.catch(() => {})
    cancelForce?.()
  }
}

/** Refreshes the map of joined chats (`chat_id -> name`); throws on failure so the previously stored list remains intact. */
export async function refreshChatNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const commands = ctx.commands.withSignal(signal)
  const result = z.looseObject({ chats: z.array(z.looseObject({ chat_id: z.string(), name: z.string().nullish() })).optional() })
    .parse(await commands.lark(['im', '+chat-list', '--page-all', '--page-size', '100']))
  const names = Object.fromEntries((result.chats ?? []).filter(chat => chat.name).map(chat => [chat.chat_id, chat.name!]))
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
/** Rereads the chat list every minute independently of history backfill (whose rounds can take much longer), so newly joined chats appear within a minute. */
async function chatNamesLoop(ctx: SourceContext, signal: AbortSignal, embargo: Embargo): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx) && embargo.untilMs <= Date.now()) {
      try { await refreshChatNames(ctx, signal) }
      catch (error) { noteEmbargo(embargo, error) /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await sleepUntil(Date.now() + 60_000, signal, () => true, () => enabled(ctx) ? embargo.untilMs : 0)
  }
}
async function backfillLoop(ctx: SourceContext, signal: AbortSignal, embargo: Embargo): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('history', health('paused', 'feishuBotMissing')); return }
  while (!signal.aborted) {
    const config = enabled(ctx)
    if (!config) {
      ctx.report('history', health('paused', 'sourceOff'))
      await pause(60_000, signal)
      continue
    }
    if (embargo.untilMs > Date.now()) {
      ctx.report('history', { state: 'paused', detail: `Waiting for Feishu rate-limit embargo until ${new Date(embargo.untilMs).toISOString()}` })
      await sleepUntil(embargo.untilMs, signal, () => !!enabled(ctx), () => embargo.untilMs)
      continue
    }
    const seen = ctx.state.get(KV.feishu.chats) ?? {}
    const known = Object.entries(seen).filter(([, direct]) => direct && config.directMessages)
    const chats = { ...Object.fromEntries(config.chats.map(chat => [chat.chatId, false])), ...Object.fromEntries(known) }
    const errors: string[] = []
    const tally = { skipped: 0 }
    for (const [chatId, direct] of Object.entries(chats)) {
      if (signal.aborted || !enabled(ctx) || embargo.untilMs > Date.now()) break
      const started = new Date().toISOString()
      const cursorKey = KV.feishu.history(chatId)
      const since = ctx.state.get(cursorKey)
      if (since === undefined) {
        ctx.atomic(() => { ctx.state.set(cursorKey, started); ctx.state.set(KV.feishu.started(chatId), started) })
        continue
      }
      // Legacy cursors have no first-seen boundary. Adopt conservatively, never authorizing older historical requests.
      const floor = ctx.state.get(KV.feishu.started(chatId)) ?? since
      if (ctx.state.get(KV.feishu.started(chatId)) === undefined) ctx.state.set(KV.feishu.started(chatId), floor)
      try {
        // The cursor trails each completed scan by the configured replay window so a message Feishu indexes late is
        // still scanned; when the reconciliation cadence is due, the round scans the wider horizon instead.
        const reconcile = reconcileDue(ctx.state.get(KV.feishu.reconcile(chatId)), started, config.reconcileMinutes)
        const window = new Date(Math.max(Date.parse(floor), Date.parse(recoverySince(since, started, reconcile, config.reconcileHorizonSeconds)))).toISOString()
        await backfillChat(ctx, chatId, direct, window, started, signal, tally)
        if (!signal.aborted) {
          // The checkpoint advances only after the whole chat (and its active topics) completed durably.
          ctx.state.set(cursorKey, cursorAt(started, (config.replaySeconds + 1) * 1000))
          if (reconcile) ctx.state.set(KV.feishu.reconcile(chatId), started)
        }
      } catch (error) {
        if (!signal.aborted) {
          errors.push(`${chatId}: ${String(error)}`)
          if (noteEmbargo(embargo, error)) break
        }
      }
    }
    if (!signal.aborted && enabled(ctx) && embargo.untilMs <= Date.now()) {
      try { await pollThreads(ctx, signal, tally, error => noteEmbargo(embargo, error)) }
      catch (error) {
        if (!signal.aborted) {
          noteEmbargo(embargo, error)
          errors.push(`threads: ${String(error)}`)
        }
      }
    }
    const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
    if (!signal.aborted && enabled(ctx)) ctx.report('history', errors.length
      ? { state: 'error', detail: errors.join('\n') }
      : { state: 'ready', detail: `Configured groups and known direct chats recovered${skipped}`, at: new Date().toISOString() })
    await sleepUntil(Date.now() + 60_000, signal, () => !!enabled(ctx), () => embargo.untilMs)
  }
}
/**
 * Backfills chat messages and active topic replies between `since` and `until` before the caller advances the chat cursor.
 * Topics are stored as `{ id: lastSeenAt }`, and unsubscribed topics older than the polling horizon are pruned.
 */
export async function backfillChat(ctx: SourceContext, chatId: string, direct: boolean, since: string, until: string,
  signal: AbortSignal, tally: Tally = { skipped: 0 }): Promise<void> {
  const commands = ctx.commands.withSignal(signal)
  const topicsKey = KV.feishu.topics(chatId)
  const topics = { ...ctx.state.get(topicsKey) }
  const scan = async (kind: 'chat' | 'thread', id: string): Promise<void> => {
    let page: string | undefined
    const pages = new Set<string>()
    do {
      if (signal.aborted) throw signal.reason
      const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000))
      const parameters = { container_id_type: kind, container_id: id, start_time: seconds(since), end_time: seconds(until),
        sort_type: 'ByCreateTimeAsc', page_size: 50, ...(page ? { page_token: page } : {}) }
      const request = ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(parameters)]
      const result = HistoryPageSchema.parse(await commands.lark(request))
      for (const message of validItems(HistoricalMessageSchema, result.items, tally)) {
        const outside = message.chat_id !== chatId || (kind === 'thread' && message.thread_id !== id)
        if (outside) throw new Error('Feishu history returned a message outside the requested chat or thread')
        if (message.deleted) continue
        const at = feishuTime(message.create_time)
        const floor = ctx.state.get(KV.feishu.started(chatId))
        if (floor && Date.parse(at) < Date.parse(floor)) continue
        if (message.thread_id && !(Date.parse(topics[message.thread_id] ?? '') >= Date.parse(at))) topics[message.thread_id] = at
        const trigger = feishuTrigger(historyEvent(message, chatId, direct), bot(ctx).botId, bot(ctx).appId)
        if (trigger) await receive(ctx, trigger)
      }
      const stuck = result.has_more && (!result.page_token || pages.has(result.page_token))
      if (stuck) throw new Error('Feishu history pagination did not advance')
      page = result.has_more ? result.page_token : undefined
      if (page) pages.add(page)
    } while (page)
  }
  await scan('chat', chatId)
  // A quiet topic is forgotten unless a subscribed Thread that is still polled follows it.
  const followed = new Set(ctx.threads.subscribed(SOURCE).filter(thread => polled(ctx, thread))
    .map(thread => String(thread.meta.threadId ?? ctx.triggers.latest(thread.key)?.meta.threadId ?? '')))
  for (const [id, seen] of Object.entries(topics)) {
    if (!followed.has(id) && Date.parse(until) - Date.parse(seen) >= POLL_HORIZON_MS) delete topics[id]
  }
  ctx.state.set(topicsKey, topics)
  for (const id of Object.keys(topics)) await scan('thread', id)
  ctx.state.set(topicsKey, topics)
}

/** Resolves the retained source message reference for polling a subscribed thread. */
export function threadRef(ctx: SourceContext, thread: Thread): FeishuRef | undefined {
  const meta = thread.meta as { sourceTriggerId?: string; chatId?: string; messageId?: string }
  if (meta.chatId && meta.messageId && meta.sourceTriggerId) {
    return { triggerId: meta.sourceTriggerId, chatId: meta.chatId, messageId: meta.messageId }
  }
  const trigger = ctx.triggers.latest(thread.key)
  return trigger ? feishuRef(trigger) : undefined
}
/** Polls subscribed Feishu threads within the polling horizon so replies missed by the live stream become triggers. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, tally?: Tally, onEmbargo?: (error: unknown) => boolean): Promise<void> {
  await pollEach(ctx, SOURCE, () => !!signal?.aborted || !enabled(ctx), thread => pollThread(ctx, thread, signal, tally),
    undefined, error => onEmbargo?.(error) ?? false)
}
async function pollThread(ctx: SourceContext, thread: Thread, signal?: AbortSignal, tally?: Tally): Promise<void> {
  const ref = threadRef(ctx, thread)
  if (!ref) throw new Error('Subscribed thread has no retained source message')
  const config = enabled(ctx)
  // The Source was turned off; the next round polls again.
  if (!config) return
  const commands = ctx.commands.withSignal(signal)
  const pageSize = config.readPageSize
  const checkpoint = KV.feishu.seen(thread.key)
  const existing = ctx.state.get(checkpoint) ?? []
  const known = new Set(existing)
  const initialized = ctx.state.get(KV.feishu.initialized(thread.key))
  const root = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  const pinned = new Set<string>([root, ref.messageId])
  if (!initialized) {
    // Mark root and parent messages as seen on first poll so historical context is not ingested as new triggers.
    for (const section of ['root', 'parent']) {
      const result = await readFeishu(commands, ref, `feishu/${ref.triggerId}/${section}`, pageSize)
      if ('message' in result && result.message) {
        known.add(result.message.message_id)
        pinned.add(result.message.message_id)
      }
    }
  }
  const direct = ctx.state.get(KV.feishu.chats)?.[ref.chatId] === true
  const since = Date.parse(thread.createdAt)
  let resource: string | null = `feishu/${ref.triggerId}/thread`
  const observedNewestFirst: string[] = []
  while (resource) {
    if (signal?.aborted) return
    const result = await readFeishu(commands, ref, resource, pageSize, 'desc')
    if (!('messages' in result)) throw new Error('Expected Feishu thread messages')
    if (tally && 'skipped' in result) tally.skipped += result.skipped ?? 0
    if ('thread_id' in result && result.thread_id && thread.meta.threadId !== result.thread_id) {
      ctx.threads.patch(thread.key, { threadId: result.thread_id })
    }
    const encounteredKnown = result.messages.some(message => known.has(message.message_id))
    const { botId, appId } = bot(ctx)
    for (const message of result.messages.filter(item => !known.has(item.message_id) && !item.deleted).reverse()) {
      if (signal?.aborted) return
      const trigger = feishuTrigger(topicEvent(message, ref.chatId, direct, root), botId, appId)
      // Ignore messages older than the thread subscription on initial poll.
      if (!trigger || (!initialized && Date.parse(trigger.at) < since)) continue
      if (!ctx.triggers.get(trigger.id)) await receive(ctx, trigger)
    }
    for (const message of result.messages) {
      if (!known.has(message.message_id)) {
        known.add(message.message_id)
        observedNewestFirst.push(message.message_id)
      }
    }
    if (initialized && encounteredKnown) break
    resource = result.next_resource
  }
  const retainedPinned = [...pinned].filter(id => known.has(id))
  const nonPinned = [...new Set([...observedNewestFirst, ...existing])].filter(id => !pinned.has(id))
  const retained = [...retainedPinned, ...nonPinned.slice(0, Math.max(0, MAX_SEEN_IDS - retainedPinned.length))]
  ctx.atomic(() => {
    ctx.state.set(checkpoint, retained)
    ctx.state.set(KV.feishu.initialized(thread.key), true)
  })
}
