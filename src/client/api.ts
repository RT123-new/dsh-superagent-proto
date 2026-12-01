/** Same-origin client and polling hook for the orchestrator management API. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, ApiRequest, ApiResponse } from '../app/api.ts'
import { USER_ERRORS, type UserErrorCode } from '../core/errors.ts'
import type { TicketStage } from '../core/stage.ts'
import type { SetupProblem } from '../setup.ts'

/** Host rejection identified by a structured user error code and interpolation values. */
export interface UserFailure { code: UserErrorCode; values: Record<string, string> }
/**
 * Represents a failed management API request with a localized message and structured diagnostic details.
 * Thrown by API callers and inspected by UI views and draft state to distinguish validation issues, missing records,
 * and unreachable hosts (`details.unreachable` is set when `dsh-superagent` did not answer at all, such as during a restart,
 * in which case a 404 does not mean a record is missing).
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number,
    readonly details: { issues?: { path: string; message: string }[]; setup?: SetupProblem; user?: UserFailure; unreachable?: boolean } = {}) {
    super(message)
  }
  get issues() { return this.details.issues ?? [] }
  /** True when the host confirmed the record does not exist, rather than being unreachable. */
  get missing() { return this.status === 404 && !this.details.unreachable }
}
export interface ApiMessages {
  offline: string; notRunning: string; serverError: (status: number) => string; requestFailed: (status: number) => string
  setup: (problem: SetupProblem) => string
  user: (failure: UserFailure) => string
  invalidResponse?: string; readTimeout?: string; mutationUnknown?: string
}
const isUserError = (code: unknown): code is UserErrorCode => typeof code === 'string' && Object.hasOwn(USER_ERRORS, code)

/** Calls one management endpoint; the `x-orchestrator-request` header marks the request as originating from this page. */
async function api<T>(messages: ApiMessages, path: string, method: string, body?: unknown): Promise<T> {
  let response: Response, text: string
  const json = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const controller = new AbortController()
  // Bound both header and body reads. Never automatically retry a mutation: the server may have committed it.
  const read = method === 'GET'
  const timer = setTimeout(() => controller.abort(), read ? 30_000 : 60_000)
  try {
    response = await fetch(`/orchestrator/api/${path}`, { method, ...json, signal: controller.signal,
      headers: { 'x-orchestrator-request': '1', ...json.headers } })
    text = await response.text()
  } catch {
    const message = read ? controller.signal.aborted ? messages.readTimeout ?? messages.offline : messages.offline
      : messages.mutationUnknown ?? messages.offline
    throw new ApiError(message, 0, { unreachable: true })
  } finally { clearTimeout(timer) }
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) {
    const failure = (value ?? {}) as { error?: unknown; issues?: unknown; setup?: SetupProblem; code?: unknown
      values?: Record<string, string> }
    const issues = Array.isArray(failure.issues) ? failure.issues as { path: string; message: string }[] : []
    const user = isUserError(failure.code) ? { code: failure.code, values: failure.values ?? {} } : undefined
    // dsh-superagent always responds with a body; an empty 404 comes from the DSH web server when dsh-superagent routes are unmounted during startup or restart.
    const { status } = response
    const message = failure.setup ? messages.setup(failure.setup) : user ? messages.user(user)
      : typeof failure.error === 'string' ? failure.error : !text && status === 404 ? messages.notRunning
      : status >= 500 ? messages.serverError(status) : messages.requestFailed(status)
    throw new ApiError(message, status, { issues, ...failure.setup ? { setup: failure.setup } : {}, ...user ? { user } : {},
      ...text ? {} : { unreachable: true } })
  }
  // A successful status with a missing/malformed body is not a successful management response.
  if (!text.trim() || value === undefined || value === null || typeof value !== 'object')
    throw new ApiError(read ? messages.invalidResponse ?? messages.requestFailed(502)
      : messages.mutationUnknown ?? messages.requestFailed(502), response.status, { unreachable: true })
  return value as T
}

const HIDDEN_FACTOR = 6
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
const sameDeps = (a: readonly unknown[] | undefined, b: readonly unknown[]) =>
  !!a && a.length === b.length && a.every((item, index) => Object.is(item, b[index]))
/**
 * Poll an endpoint while mounted, backing off when the document is hidden.
 * Preserves the last successful value across dependency changes and errors (unless `resetKey` changes),
 * marks `stale` while new dependencies load, skips state updates when the response is unchanged,
 * and drops stale responses when `deps` or `intervalMs` changes start a new subscription.
 */
export function usePoll<T>(load: () => Promise<T>, deps: readonly unknown[],
  options: number | { intervalMs?: number; resetKey?: unknown } = 5000) {
  const intervalMs = typeof options === 'number' ? options : (options.intervalMs ?? 5000)
  const hasResetKey = typeof options === 'object' && options !== null && 'resetKey' in options
  const resetKey = hasResetKey ? options.resetKey : undefined
  const [state, setState] = useState<{ data?: T; error?: Error; resetKey?: unknown }>(() => ({ resetKey }))
  const loader = useRef(load)
  loader.current = load
  const committedSettledDeps = useRef<readonly unknown[] | undefined>(undefined)
  const refresh = useRef<() => Promise<void>>(async () => {})
  const resetChanged = hasResetKey && !Object.is(state.resetKey, resetKey)
  const data = resetChanged ? undefined : state.data
  const error = resetChanged ? undefined : state.error
  const stale = data !== undefined && committedSettledDeps.current !== undefined && !sameDeps(committedSettledDeps.current, deps)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    if (hasResetKey) {
      setState(previous => Object.is(previous.resetKey, resetKey) ? previous : { resetKey })
      if (resetChanged) committedSettledDeps.current = undefined
    }
    // At most one active request and one trailing refresh. A reload during a read
    // waits for the trailing read (important after mutations), not for stale data.
    let current: Promise<void> | undefined
    let trailing: { promise: Promise<void>; resolve: () => void } | undefined
    const once = async () => {
      if (!active) return
      try {
        const value = await loader.current()
        if (active) {
          const settled = sameDeps(committedSettledDeps.current, deps)
          committedSettledDeps.current = deps
          setState(previous => settled && Object.is(previous.resetKey, resetKey) && same(previous.data, value)
            ? (previous.error ? { data: previous.data as T, resetKey } : previous)
            : { data: value, resetKey })
        }
      } catch (failure) {
        if (active) {
          committedSettledDeps.current = deps
          const nextError = failure instanceof Error ? failure : new Error(String(failure))
          setState(previous => Object.is(previous.resetKey, resetKey)
            ? { ...previous, error: nextError }
            : { error: nextError, resetKey })
        }
      }
    }
    const run = (): Promise<void> => {
      if (!active) return Promise.resolve()
      clearTimeout(timer)
      if (current) {
        if (!trailing) {
          let resolve!: () => void
          const promise = new Promise<void>(done => { resolve = done })
          trailing = { promise, resolve }
        }
        return trailing.promise
      }
      current = Promise.resolve().then(once).finally(() => {
        current = undefined
        const queued = trailing; trailing = undefined
        if (queued) { if (active) void run().then(queued.resolve); else queued.resolve() }
        else if (active) timer = setTimeout(() => { void run() }, document.hidden ? intervalMs * HIDDEN_FACTOR : intervalMs)
      })
      return current
    }
    const shown = () => { if (!document.hidden) void run() }
    refresh.current = run
    void run()
    document.addEventListener('visibilitychange', shown)
    window.addEventListener('dsh-superagent:refresh', shown)
    return () => {
      active = false; clearTimeout(timer); trailing?.resolve(); trailing = undefined
      document.removeEventListener('visibilitychange', shown)
      window.removeEventListener('dsh-superagent:refresh', shown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs, resetKey])
  const reload = useCallback(() => refresh.current(), [])
  return { data, error, stale, reload }
}

export const DECISION_FILTERS = ['work', 'stop', 'ignore', 'unavailable', 'all'] as const
export type DecisionFilter = typeof DECISION_FILTERS[number]
export const DECISION_KINDS: Readonly<Record<DecisionFilter, string>> = { work: 'accept,reopen', stop: 'stop', ignore: 'ignore',
  unavailable: 'unavailable', all: '' }

/** Subscribes to `/orchestrator/api/events` SSE stream when supported by the host; degrades silently to polling if unavailable. */
export function subscribeLiveEvents(onEvent: () => void): () => void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return () => {}
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastEventId = ''
  const connect = async (): Promise<void> => {
    let wasStream = false
    try {
      const response = await fetch('/orchestrator/api/events', {
        headers: { 'x-orchestrator-request': '1', accept: 'text/event-stream', ...(lastEventId ? { 'last-event-id': lastEventId } : {}) },
        signal: controller.signal,
      })
      const contentType = response?.headers?.get?.('content-type') ?? ''
      if (!response?.ok || !contentType.includes('text/event-stream') || !response.body?.getReader) {
        await response?.text?.().catch(() => {})
        return
      }
      wasStream = true
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        for (let sep = buffer.indexOf('\n\n'); sep >= 0; sep = buffer.indexOf('\n\n')) {
          const frame = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          let eventName = ''
          for (const line of frame.split('\n')) {
            if (line.startsWith('id:')) lastEventId = line.slice(3).trim()
            else if (line.startsWith('event:')) eventName = line.slice(6).trim()
          }
          if (eventName && eventName !== 'ready') onEvent()
        }
      }
    } catch { /* Fall back cleanly on abort or network interruption. */ }
    if (!controller.signal.aborted && wasStream) {
      timer = setTimeout(() => { if (!controller.signal.aborted) void connect() }, 2000)
    }
  }
  void connect()
  return () => { controller.abort(); clearTimeout(timer) }
}

export type Call = <K extends keyof Api>(route: K, ...request: {} extends ApiRequest<K> ? [request?: ApiRequest<K>] : [request: ApiRequest<K>])
  => Promise<ApiResponse<K>>
/** Build a typed route caller that resolves localized error messages on each request. */
export function caller(messages: () => ApiMessages): Call {
  return (route, ...[request]) => {
    const [method, pattern] = route.split(' ') as [string, string]
    const values = (request ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    const query = Object.entries(values.query ?? {}).filter(([, value]) => value !== undefined && value !== '')
      .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
    return api(messages(), query ? `${path}?${query}` : path, method, values.body)
  }
}

export type StateView = ApiResponse<'GET state'>
export type SetupView = StateView['setup']
export type SettingsView = ApiResponse<'GET settings'>
export type Settings = { [B in keyof SettingsView['blocks']]: SettingsView['blocks'][B]['value'] }
export type SourceView = SettingsView['sources'][number]
export type SourceStatusRow = ApiResponse<'GET sources'>[number]
export type TicketRow = ApiResponse<'GET tickets'>['items'][number]
export type TicketPageView = ApiResponse<'GET tickets/:id'>
export type ThreadRow = ApiResponse<'GET threads'>['items'][number]
export type ThreadPageView = ApiResponse<'GET threads/:key'>
export type TriggerRow = ThreadPageView['timeline'][number]
export type DecisionRow = ApiResponse<'GET decisions'>['items'][number]
export type Problem = ApiResponse<'GET overview'>['problems'][number]
export type DroppedReply = SourceStatusRow['dropped'][number]
export type SearchView = ApiResponse<'GET search'>
export type TicketSummary = SearchView['tickets'][number]
export type { TicketStage }
export type HistoryView = ApiResponse<'GET policy/history'>
export type PromptsView = ApiResponse<'GET prompts'>
export type PromptConfig = PromptsView['defaults']
export type ThreadFacts = TicketRow['threads'][number]
export type Actor = TriggerRow['actor']
