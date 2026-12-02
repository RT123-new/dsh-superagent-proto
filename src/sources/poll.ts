/** Shared polling helpers for subscribed threads, overlap-safe cursors, and timer-friendly delays. */
import { liveTicket, type Thread } from '../core/index.ts'
import type { SourceContext } from './host.ts'

/** How long a subscribed Thread with no live Ticket continues to be polled after its last Trigger or Ticket end. */
export const POLL_HORIZON_MS = 14 * 24 * 3600_000
/** True when a subscribed thread has a live ticket or recent activity/completion within `POLL_HORIZON_MS`. */
export function polled(ctx: SourceContext, thread: Thread, now = Date.now()): boolean {
  const tickets = thread.subscriptions.map(id => ctx.tickets.get(id))
  if (tickets.some(ticket => !!ticket && liveTicket(ticket))) return true
  const times = [thread.lastAt ?? thread.createdAt, ...tickets.map(ticket => ticket?.ended?.at ?? '')]
    .map(Date.parse).filter(Number.isFinite)
  return now - Math.max(...times) < POLL_HORIZON_MS
}
/** Steps a poll start timestamp back by `replayMs` (default five seconds) so late-arriving remote events are not missed; deterministic trigger IDs deduplicate overlaps. */
export const cursorAt = (started: string, replayMs = 5000): string => new Date(Date.parse(started) - replayMs).toISOString()
/** True when a wide reconciliation scan is due: enabled (`intervalMinutes` above zero), and never run or last run at least that long ago. */
export const reconcileDue = (last: string | undefined, started: string, intervalMinutes: number): boolean =>
  intervalMinutes > 0 && (last === undefined || Date.parse(started) - Date.parse(last) >= intervalMinutes * 60_000)
/** The window a recovery round scans: ordinarily from the cursor; when reconciliation is due, from the wider horizon. */
export const recoverySince = (cursor: string, started: string, reconcile: boolean, horizonSeconds: number): string =>
  reconcile ? new Date(Math.min(Date.parse(cursor), Date.parse(started) - horizonSeconds * 1000)).toISOString() : cursor
/** Polls each subscribed Thread of `source` within the horizon with slow-start bounded concurrency; halts immediately if a provider-wide embargo is raised. */
export async function pollThreads(ctx: SourceContext, source: string, stopped: () => boolean, poll: (thread: Thread) => Promise<void>,
  skip: (thread: Thread) => boolean = () => false, haltOnError: (error: unknown) => boolean = () => false, concurrency = 4): Promise<void> {
  const eligible = ctx.threads.subscribed(source).filter(thread => !skip(thread) && polled(ctx, thread))
  if (!eligible.length) return
  let halted: unknown
  let hasHalted = false
  const pollOne = async (thread: Thread): Promise<void> => {
    try {
      await poll(thread)
      ctx.threads.patch(thread.key, { pollError: undefined })
    } catch (error) {
      if (stopped()) return
      let patchError: unknown
      let hasPatchError = false
      try { ctx.threads.patch(thread.key, { pollError: String(error) }) }
      catch (e) { patchError = e; hasPatchError = true }
      // A provider-wide limit must reach the caller even if saving its diagnostic fails.
      if (haltOnError(error)) {
        if (!hasHalted) { halted = error; hasHalted = true }
        return
      }
      if (hasPatchError) throw patchError
    }
  }
  // Probe the first thread sequentially so an active provider embargo aborts before fanning out.
  await pollOne(eligible[0]!)
  if (hasHalted) throw halted
  if (stopped() || eligible.length <= 1) return
  let next = 1
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency), eligible.length - 1))
  const run = async () => {
    while (!stopped() && !hasHalted) {
      const thread = eligible[next++]
      if (!thread) return
      await pollOne(thread)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, run))
  if (hasHalted) throw halted
}
/** Waits `ms` or until `signal` aborts using global `setTimeout` so test fake timers can drive polling loops. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  // setTimeout fires immediately for delays above 2^31-1 ms, so a long trusted embargo is waited out in bounded slices (counted, not clock-read, so fake timers still drive it).
  const SLICE = 2 ** 30
  let left = Number.isFinite(ms) && ms > 0 ? ms : 0
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    let timer: ReturnType<typeof setTimeout>
    const stop = () => { clearTimeout(timer); resolve() }
    const wait = (): void => {
      if (left <= SLICE) { timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, left); return }
      left -= SLICE
      timer = setTimeout(wait, SLICE)
    }
    signal.addEventListener('abort', stop, { once: true })
    wait()
  })
}
