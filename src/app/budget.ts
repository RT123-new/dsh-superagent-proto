/** Persistent SQLite token/spend accounting and pre-flight budget enforcement across coordinator, worker, and subagent sessions. */
import { ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { TokenUsage } from '../infra/metrics.ts'
import type { Settings } from '../policy.ts'
import type { Store } from './store.ts'

export type BudgetReason = 'daily_tokens' | 'daily_cost' | 'daily_cost_unknown' | 'ticket_tokens'

export interface ComponentUsageSummary {
  tokens: number
  /** Sum of positively priced observations only; incomplete when unknownCostCalls is present. */
  costUsd: number
  calls: number
  unknownCostCalls?: number
}

export interface BudgetSummary {
  day: string
  today: {
    tokens: number
    costUsd: number
    calls: number
    unknownCostCalls?: number
    byComponent: Record<'coordinator' | 'worker' | 'subagent', ComponentUsageSummary>
  }
  allTime: ComponentUsageSummary
  /** Optional for compatibility with older management clients/fixtures; current summaries always include it. */
  costCoverage?: { todayUnknownCalls: number; allTimeUnknownCalls: number }
  limits: {
    dailyTokenLimit: number | null
    dailyCostUsdLimit: number | null
    perTicketTokenLimit: number | null
  }
  exceeded: {
    dailyTokens: boolean
    dailyCost: boolean
  }
  topTickets: Array<{ ticketId: string; tokens: number; costUsd: number; calls: number; unknownCostCalls?: number }>
}

export interface BudgetStatus {
  exceeded: boolean
  warning: boolean
  reason?: BudgetReason
  summary: BudgetSummary
}

interface UsageRow {
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  cost_usd: number
  calls: number
  unknown_cost_calls: number
}

const zeroSummary = (): ComponentUsageSummary => ({ tokens: 0, costUsd: 0, calls: 0 })
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

function sumTokens(row: Partial<UsageRow> | undefined): number {
  if (!row) return 0
  // Follow the metrics contract: separately reported reasoning is diagnostic, not another billed category.
  return Number(row.input_tokens ?? 0) + Number(row.cache_read_tokens ?? 0) + Number(row.output_tokens ?? 0)
    + Number(row.cache_write_tokens ?? 0)
}
function usageSummary(row: Partial<UsageRow> | undefined): ComponentUsageSummary {
  if (!row) return zeroSummary()
  const unknownCostCalls = Number(row.unknown_cost_calls ?? 0)
  return { tokens: sumTokens(row), costUsd: Number(row.cost_usd ?? 0), calls: Number(row.calls ?? 0),
    ...(unknownCostCalls > 0 ? { unknownCostCalls } : {}) }
}
const costText = (summary: BudgetSummary): string => {
  const unknown = summary.costCoverage?.todayUnknownCalls ?? summary.today.unknownCostCalls ?? 0
  return unknown > 0 ? `$${summary.today.costUsd.toFixed(4)} known cost; ${unknown} calls unpriced` : `$${summary.today.costUsd.toFixed(4)} today`
}

interface PendingDelta {
  day: string
  scope: string
  input: number
  cacheRead: number
  output: number
  cacheWrite: number
  reasoning: number
  cost: number
  calls: number
  unknownCostCalls: number
}

/**
 * Tracks persistent token and USD spend in SQLite (`budget_usage`) across restarts using coalesced buffered writes
 * and enforces configured daily and per-ticket caps before launching worker sessions or dispatching assessments.
 */
export class BudgetGuard {
  private lastWarnDay = ''
  private lastExceedKey = ''
  private readonly pending = new Map<string, PendingDelta>()
  private flushScheduled = false

  constructor(
    private readonly store: Pick<Store, 'db' | 'atomic'>,
    private readonly settings: () => Settings,
    private readonly health?: HealthEntry,
    private readonly onThreshold?: (status: BudgetStatus) => void,
  ) {}

  private accumulate(day: string, scope: string, usage: TokenUsage | undefined, costUsd: number | null): void {
    const key = `${day}\0${scope}`
    let entry = this.pending.get(key)
    if (!entry) {
      entry = { day, scope, input: 0, cacheRead: 0, output: 0, cacheWrite: 0, reasoning: 0, cost: 0, calls: 0, unknownCostCalls: 0 }
      this.pending.set(key, entry)
    }
    entry.input += Math.max(0, Math.floor(usage?.inputCacheMiss ?? 0))
    entry.cacheRead += Math.max(0, Math.floor(usage?.inputCacheHit ?? 0))
    entry.output += Math.max(0, Math.floor(usage?.output ?? 0))
    entry.cacheWrite += Math.max(0, Math.floor(usage?.cacheWrite ?? 0))
    entry.reasoning += Math.max(0, Math.floor(usage?.reasoning ?? 0))
    if (costUsd !== null && Number.isFinite(costUsd) && costUsd >= 0) entry.cost += costUsd
    else entry.unknownCostCalls++
    entry.calls += 1
  }

  /** Flushes buffered token and USD usage deltas to SQLite in a single atomic transaction. */
  flush(): void {
    if (!this.pending.size) return
    const batch = [...this.pending.values()]
    this.store.atomic(() => {
      const stmt = this.store.db.prepare(
        `INSERT INTO budget_usage (day, scope, input_tokens, cache_read_tokens, output_tokens, cache_write_tokens, reasoning_tokens, cost_usd, calls, unknown_cost_calls)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, scope) DO UPDATE SET
           input_tokens = input_tokens + excluded.input_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
           cost_usd = cost_usd + excluded.cost_usd,
           calls = calls + excluded.calls,
           unknown_cost_calls = unknown_cost_calls + excluded.unknown_cost_calls`,
      )
      for (const item of batch) {
        stmt.run(item.day, item.scope, item.input, item.cacheRead, item.output, item.cacheWrite, item.reasoning, item.cost, item.calls, item.unknownCostCalls)
      }
    })
    // A failed transaction must retain all its deltas for the next flush/check; clearing first silently
    // forgets already-incurred spend and lets later admission checks undercount it.
    this.pending.clear()
  }

  private readRow(day: string, scope: string): ComponentUsageSummary {
    const row = this.store.db.prepare(
      'SELECT input_tokens, cache_read_tokens, output_tokens, cache_write_tokens, reasoning_tokens, cost_usd, calls, unknown_cost_calls FROM budget_usage WHERE day = ? AND scope = ?',
    ).get(day, scope) as Partial<UsageRow> | undefined
    return usageSummary(row)
  }

  /** Re-evaluates today's usage against current executor limits and updates the `budget` health entry accordingly. */
  refreshHealth(now: Date | number = Date.now(), summary?: BudgetSummary): BudgetSummary {
    const nowMs = now instanceof Date ? now.getTime() : now
    const current = summary ?? this.summary(nowMs)
    const at = new Date(nowMs).toISOString()
    const hasLimits = current.limits.dailyTokenLimit !== null || current.limits.dailyCostUsdLimit !== null || current.limits.perTicketTokenLimit !== null
    if (!hasLimits) {
      this.health?.set({
        state: 'ready',
        detail: `No budget limits configured (${current.today.tokens} tokens / ${costText(current)})`,
        at,
      })
      return current
    }
    if (current.limits.dailyCostUsdLimit !== null && (current.costCoverage?.todayUnknownCalls ?? current.today.unknownCostCalls ?? 0) > 0) {
      this.health?.set({ state: 'error', detail: `USD budget cannot be verified: ${costText(current)}`, at })
      return current
    }
    if (current.exceeded.dailyTokens || current.exceeded.dailyCost) {
      const reason: BudgetReason = current.exceeded.dailyTokens ? 'daily_tokens' : 'daily_cost'
      this.health?.set({
        state: 'error',
        detail: `Budget limit exceeded (${reason}): ${current.today.tokens} tokens / ${costText(current)}`,
        at,
      })
      return current
    }
    const warning = Boolean(
      (current.limits.dailyTokenLimit !== null && current.today.tokens >= current.limits.dailyTokenLimit * 0.8)
      || (current.limits.dailyCostUsdLimit !== null && current.today.costUsd >= current.limits.dailyCostUsdLimit * 0.8),
    )
    this.health?.set({
      state: 'ready',
      detail: warning
        ? `Approaching budget limit: ${current.today.tokens} tokens / ${costText(current)}`
        : `Within configured budget: ${current.today.tokens} tokens / ${costText(current)}`,
      at,
    })
    return current
  }

  /** Returns persisted all-time token, USD cost, and call totals for `ticketId`, or `undefined` if no calls have been recorded. */
  ticketUsage(ticketId: string): ComponentUsageSummary | undefined {
    this.flush()
    const row = this.store.db.prepare(
      "SELECT input_tokens, cache_read_tokens, output_tokens, cache_write_tokens, reasoning_tokens, cost_usd, calls, unknown_cost_calls FROM budget_usage WHERE day = 'total' AND scope = ?",
    ).get(`ticket:${ticketId}`) as Partial<UsageRow> | undefined
    if (!row) return undefined
    const result = usageSummary(row)
    if (result.tokens === 0 && result.costUsd === 0 && result.calls === 0) return undefined
    return result
  }

  /** Buffers one model usage observation and enforces configured budget thresholds (flushing synchronously when caps exist). */
  record(
    info: { sessionId: string; ticketId?: string; component: 'coordinator' | 'worker' | 'subagent'; usage?: TokenUsage; costUsd: number | null },
    nowMs = Date.now(),
  ): void {
    const day = utcDay(nowMs)
    const cost = info.costUsd
    // The host knows a managed child's owning ticket; its arbitrary session ID need not be worker-<ticket>.
    const ticketId = info.ticketId ?? ticketOfSession(info.sessionId)
    this.accumulate(day, 'all', info.usage, cost)
    this.accumulate(day, `component:${info.component}`, info.usage, cost)
    this.accumulate('total', 'all', info.usage, cost)
    if (ticketId) this.accumulate('total', `ticket:${ticketId}`, info.usage, cost)

    const exec = this.settings().executor
    const hasLimits = exec.dailyTokenLimit != null || exec.dailyCostUsdLimit != null || exec.perTicketTokenLimit != null
    if (!hasLimits) {
      if (this.health?.get()?.state === 'error') this.refreshHealth(nowMs)
      if (!this.flushScheduled) {
        this.flushScheduled = true
        queueMicrotask(() => {
          this.flushScheduled = false
          try { this.flush() }
          catch {
            // Keep the pending deltas. A later record, summary, or admission check retries persistence.
            this.health?.set({ state: 'error', detail: 'Usage accounting could not be saved; totals are unavailable until persistence recovers', at: new Date().toISOString() })
          }
        })
      }
      return
    }

    const checked = this.check(ticketId, nowMs)
    const { summary } = checked
    const warning = !checked.allowed ? false : Boolean(
      (summary.limits.dailyTokenLimit !== null && summary.today.tokens >= summary.limits.dailyTokenLimit * 0.8)
      || (summary.limits.dailyCostUsdLimit !== null && summary.today.costUsd >= summary.limits.dailyCostUsdLimit * 0.8),
    )
    const status: BudgetStatus = { exceeded: !checked.allowed, warning, ...(checked.reason ? { reason: checked.reason } : {}), summary }
    const at = new Date(nowMs).toISOString()
    if (status.exceeded) {
      this.health?.set({
        state: 'error',
        detail: checked.reason === 'daily_cost_unknown' ? `USD budget cannot be verified: ${costText(summary)}`
          : `Budget limit exceeded (${checked.reason ?? 'limit'}): ${summary.today.tokens} tokens / ${costText(summary)}`,
        at,
      })
      const exceedKey = `${day}:${checked.reason}:${ticketId ?? ''}`
      if (this.lastExceedKey !== exceedKey) {
        this.lastExceedKey = exceedKey
        this.onThreshold?.(status)
      }
    } else {
      this.refreshHealth(nowMs, summary)
      if (warning && this.lastWarnDay !== day) {
        this.lastWarnDay = day
        this.onThreshold?.(status)
      }
    }
  }

  /** Evaluates whether work is permitted under configured daily token/USD and per-ticket token caps. */
  check(ticketId?: string, nowMs = Date.now()): { allowed: boolean; reason?: BudgetReason; summary: BudgetSummary } {
    this.flush()
    const summary = this.summary(nowMs)
    this.refreshHealth(nowMs, summary)
    if (summary.exceeded.dailyTokens) return { allowed: false, reason: 'daily_tokens', summary }
    if (summary.exceeded.dailyCost) return { allowed: false, reason: 'daily_cost', summary }
    if (summary.limits.dailyCostUsdLimit !== null && (summary.costCoverage?.todayUnknownCalls ?? summary.today.unknownCostCalls ?? 0) > 0)
      return { allowed: false, reason: 'daily_cost_unknown', summary }
    if (ticketId && summary.limits.perTicketTokenLimit !== null) {
      const ticket = this.readRow('total', `ticket:${ticketId}`)
      if (ticket.tokens >= summary.limits.perTicketTokenLimit) return { allowed: false, reason: 'ticket_tokens', summary }
    }
    return { allowed: true, summary }
  }

  /** Returns persisted daily, all-time, component, and top-ticket spend statistics. */
  summary(nowMs = Date.now()): BudgetSummary {
    this.flush()
    const day = utcDay(nowMs)
    const exec = this.settings().executor
    const limits = {
      dailyTokenLimit: exec.dailyTokenLimit ?? null,
      dailyCostUsdLimit: exec.dailyCostUsdLimit ?? null,
      perTicketTokenLimit: exec.perTicketTokenLimit ?? null,
    }
    const todayAll = this.readRow(day, 'all')
    const allTime = this.readRow('total', 'all')
    const byComponent = {
      coordinator: this.readRow(day, 'component:coordinator'),
      worker: this.readRow(day, 'component:worker'),
      subagent: this.readRow(day, 'component:subagent'),
    }
    const ticketRows = this.store.db.prepare(
      `SELECT scope, (input_tokens + cache_read_tokens + output_tokens + cache_write_tokens) AS tokens, cost_usd, calls, unknown_cost_calls
       FROM budget_usage WHERE day = 'total' AND scope LIKE 'ticket:%' ORDER BY tokens DESC, cost_usd DESC LIMIT 10`,
    ).all() as Array<{ scope: string; tokens: number; cost_usd: number; calls: number; unknown_cost_calls: number }>
    return {
      day,
      today: { ...todayAll, byComponent },
      allTime,
      costCoverage: { todayUnknownCalls: todayAll.unknownCostCalls ?? 0, allTimeUnknownCalls: allTime.unknownCostCalls ?? 0 },
      limits,
      exceeded: {
        dailyTokens: limits.dailyTokenLimit !== null && todayAll.tokens >= limits.dailyTokenLimit,
        dailyCost: limits.dailyCostUsdLimit !== null && todayAll.costUsd >= limits.dailyCostUsdLimit,
      },
      topTickets: ticketRows.map(row => ({
        ticketId: row.scope.slice('ticket:'.length),
        tokens: Number(row.tokens ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
        calls: Number(row.calls ?? 0),
        ...(row.unknown_cost_calls > 0 ? { unknownCostCalls: Number(row.unknown_cost_calls) } : {}),
      })),
    }
  }
}
