/** Bounded in-memory event bus with monotonic sequence IDs and replay ring buffer for SSE management clients. */

export type StreamEventKind = 'domain' | 'health' | 'settings' | 'effects' | 'budget' | 'ready'

export interface StreamEvent {
  id: number
  kind: StreamEventKind
  type: string
  at: string
  data?: Record<string, unknown>
}

/**
 * Publishes redacted host state-change events to up to `maxClients` SSE subscribers and retains a bounded replay buffer
 * so reconnecting clients sending `Last-Event-ID` do not miss recent updates.
 */
export class EventBus {
  private seq = 0
  private readonly history: StreamEvent[] = []
  private readonly listeners = new Set<(event: StreamEvent) => void>()
  private disposed = false

  constructor(private readonly maxHistory = 200, private readonly maxClients = 32) {}

  /** Records `event` in the replay ring and broadcasts it to all connected listeners. */
  publish(kind: StreamEventKind, type: string, data?: Record<string, unknown>, at = new Date().toISOString()): StreamEvent {
    const event: StreamEvent = { id: ++this.seq, kind, type, at, ...(data ? { data } : {}) }
    if (this.disposed) return event
    if (this.maxHistory > 0) {
      if (this.history.length >= this.maxHistory) this.history.shift()
      this.history.push(event)
    }
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch { /* Isolate broken stream clients from publisher and peers. */ }
    }
    return event
  }

  /**
   * Registers a stream listener and optionally replays buffered events newer than `lastEventId`.
   * Returns `undefined` when `maxClients` listeners are already connected so callers can fail closed with HTTP 503.
   */
  subscribe(listener: (event: StreamEvent) => void, options?: { lastEventId?: number }): (() => void) | undefined {
    if (this.disposed || this.listeners.size >= this.maxClients) return undefined
    const lastId = options?.lastEventId
    if (lastId !== undefined && Number.isInteger(lastId) && lastId >= 0) {
      for (const event of this.history) {
        if (event.id <= lastId) continue
        try { listener(event) } catch { return undefined }
      }
    }
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  clientCount(): number { return this.listeners.size }
  latestId(): number { return this.seq }

  /** Releases all active subscribers and clears retained event history on host shutdown. */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    this.history.length = 0
  }
}
