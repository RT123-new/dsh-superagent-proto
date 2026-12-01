/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, runningAssignment, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import type { Probe } from '../../infra/metrics-probe.ts'
import { readWorkspaceSlice, MAX_SLICE_LINES } from '../../executor/file-slice.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import { ResumeSnapshotInputSchema, ResumeSnapshotSchema, validatedResumeSnapshot } from '../resume-snapshot.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic' | 'settings'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  readonly probe?: Probe
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
  /** Active assignment ID bound to `ticketId`'s current worker turn in `DshExecutor`, when wired. */
  boundAssignment?(ticketId: string): string | undefined
}

/** Verifies the ticket is live, has a running assignment, and matches the turn's bound assignment ID when tracked. */
function activeAssignment(host: ExecutorToolsHost, ticketId: string): { ticket: Ticket; assignmentId: string } {
  const current = host.store.tickets.get(ticketId)
  if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
  const assignmentId = runningAssignment(current)?.id
  if (!assignmentId) throw new Error('No assignment is running; this action was not recorded')
  const bound = host.boundAssignment?.(ticketId)
  if (bound !== undefined && bound !== assignmentId) throw new Error('Assignment replaced; this turn is no longer active')
  return { ticket: current, assignmentId }
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_file_slice',
      description: 'Read only a small range of a source file inside this ticket workspace. Search with grep/glob first; follow next_line when present. A byte-limited page may have next_line; an individually oversized line or scan-limit error needs a narrower search.',
      schema: z.object({
        path: z.string().min(1).max(1024).describe('Relative file path inside the ticket workspace (never an absolute path).'),
        start_line: z.number().int().min(1).default(1),
        max_lines: z.number().int().min(1).max(MAX_SLICE_LINES).default(160),
      }).strict(),
      execute: async (args, signal) => {
        signal?.throwIfAborted()
        const { ticket: current, assignmentId } = activeAssignment(host, ticketId)
        const directory = current.execution?.directory
        const slice = await readWorkspaceSlice(directory, args.path, args.start_line, args.max_lines, signal)
        // The asynchronous read may have overlapped cancellation or replacement.
        signal?.throwIfAborted()
        const latest = activeAssignment(host, ticketId)
        if (latest.assignmentId !== assignmentId || latest.ticket.execution?.directory !== directory) {
          throw new Error('Assignment replaced or ticket ended; file slice discarded')
        }
        host.probe?.count('worker_slice_reads')
        host.probe?.count('worker_slice_bytes', slice.returned_bytes)
        return slice
      },
    }),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async (args, signal) => {
        signal?.throwIfAborted()
        activeAssignment(host, ticketId)
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async (args, signal) => {
        signal?.throwIfAborted()
        activeAssignment(host, ticketId)
        host.engine.markUnrelated(ticketId, args.thread, args.reason)
        return { removed: true, thread: args.thread }
      },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async (args, signal) => host.store.atomic(() => {
        signal?.throwIfAborted()
        activeAssignment(host, ticketId)
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async (args, signal) => {
        signal?.throwIfAborted()
        activeAssignment(host, ticketId)
        return { trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }
      },
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        resume_snapshot: z.unknown().optional().describe('Experimental only: object with currentState, nextAction, openQuestion (strings); completedWork, testsPerformed, remainingWork, evidenceRefs (string arrays); optional gitHeadAtCapture. Invalid hints are ignored.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        signal?.throwIfAborted()
        // The PR lookup awaits: a report started by one assignment must not land on the one that replaced it meanwhile.
        const { assignmentId } = activeAssignment(host, ticketId)
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          signal?.throwIfAborted()
          const { ticket: now, assignmentId: currentAssignmentId } = activeAssignment(host, ticketId)
          if (currentAssignmentId !== assignmentId) throw new Error('Assignment replaced or ticket ended; this report was not recorded')
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const snapshotEnabled = host.store.settings().executor.resumeSnapshotsEnabled
          const snapshot = snapshotEnabled && args.resume_snapshot !== undefined
            ? ResumeSnapshotInputSchema.safeParse(args.resume_snapshot) : undefined
          const previousSnapshot = snapshot?.success ? validatedResumeSnapshot(now) : undefined
          const snapshotFits = !!snapshot?.success && ResumeSnapshotSchema.safeParse({
            ...snapshot.data, schemaVersion: 1, ticketId, assignmentId: assignmentId,
            capturedAt: new Date().toISOString(), revision: (previousSnapshot?.revision ?? 0) + 1,
          }).success
          if (snapshotFits && now.resumeSnapshot && !previousSnapshot) {
            // Do not let corrupt metadata poison revisions or preserve an invalid
            // note through duplicate detection. Reread after claimPull's binding;
            // the replacement and the report still commit or roll back together.
            const repaired = host.store.tickets.get(ticketId)!
            delete repaired.resumeSnapshot
            host.store.tickets.save(repaired)
          }
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}),
            ...(snapshot?.success && snapshotFits ? { resumeSnapshot: snapshot.data } : {}), assignmentId }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(snapshot && !snapshotFits ? { snapshot_ignored: 'invalid' } : {}),
            ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
