# Core review and Meta Muse inspired UI — 2 December 2026

## Result and scope

This change reviews the combined open-PR stack, preserves the newer audit work, repairs reproduced failures, and reorganizes the actual React management panel. The user supplied the objective, the visual references and the design-skill references. The code, tests and review documents in this change were implemented by coding agents under that direction; this is not work claimed to have been personally implemented by the user.

The verified starting tree was `c16e93a51e76255ce3e341ea5dfb2255eb40b63e` on `fix/audit-hardening-20261201`. It contains both the seven open PR heads and the subsequent `bde340f` / `c16e93a` audit commits. A new branch preserves that history: `fix/core-review-muse-ui-20261202`. No existing PR branch was force-pushed, no PR was merged, and no production deployment or provider operation was performed.

The review covered core engine, ticket/assignment/intake/evaluation/reply transitions; transaction, receipt, side-effect and Session persistence boundaries; runtime/session/executor integration; GitHub/Feishu polling and webhooks; HTTP/SSE; budget accounting and settings permissions; and management UI routes, forms, data loading and retained drafts. It is a bounded engineering review, not proof that every execution path is defect-free.

## Open PR topology

Read PR metadata, discussion comments and inline review-thread state, and inspected the corresponding code in the combined checkout. The seven open PR heads were individually verified as ancestors of the starting tree with `git merge-base --is-ancestor`.

| PR | Head branch / reviewed head | Base | Disposition |
|---|---|---|---|
| [#1](https://github.com/RT123-new/dsh-superagent-proto/pull/1) | `programme/reliability` / `f5be68c` | `main` | Incorporated in reviewed tree; open, not draft |
| [#2](https://github.com/RT123-new/dsh-superagent-proto/pull/2) | `feature/evidence-backed-resume-snapshots` / `78cb9cb` | `main` | Incorporated; draft experiment remains opt-in |
| [#3](https://github.com/RT123-new/dsh-superagent-proto/pull/3) | `fix/worker-evidence-closure-20261105` / `e27c1fa` | `programme/reliability` | Incorporated; draft |
| [#4](https://github.com/RT123-new/dsh-superagent-proto/pull/4) | `fix/deep-review-hardening-20261124` / `0f289f0` | #3 head branch | Incorporated; draft |
| [#5](https://github.com/RT123-new/dsh-superagent-proto/pull/5) | `fix/resume-snapshot-audit-20261124` / `110fba4` | #2 head branch | Incorporated; draft |
| [#6](https://github.com/RT123-new/dsh-superagent-proto/pull/6) | `fix/third-pass-integration-20261124` / `f68f117` | #4 head branch | Incorporates the recovery branch too; draft |
| [#7](https://github.com/RT123-new/dsh-superagent-proto/pull/7) | `fix/gemini-workspace-ui-20261124` / `d025fa0` | #6 head branch | Incorporated; redesigned here; draft |

There were no inline review threads or submitted reviews returned for these PRs at inspection. An older automated review comment on #1 reported a service usage-limit failure; that is not a successful independent code review. Empty status results for `c16e93a` were not interpreted as passing CI. Existing PRs were left open because review and repair do not authorize discarding or merging the user's branches.

## Reproduced failures and corrections

Detailed failure-first evidence and scope limits are in [core-persistence.md](core-persistence.md) and [runtime-review.md](runtime-review.md).

| Area | What failed | Resulting behavior |
|---|---|---|
| External replies | Provider success followed by a failed SQLite receipt write was retried as an ordinary error. A second persistence failure could cause an immediate duplicate invocation. | Uncertain delivery is parked, and local reconciliation is retried without repeating the provider operation. Acknowledged operator recovery remains available. |
| Session delivery | An emitted event was treated as durable before the JSONL persistence barrier. After a failed flush and restart, the ledger could suppress a message absent from restored history. | Commit dedupe claims only after the Session write flush; retain failed batches and reject late writes from replaced Session objects. |
| Accounting durability | A failed transaction discarded buffered incurred usage. | Retain all deltas until their atomic write succeeds; report unavailable accounting during failure. |
| Token totals | Separately reported reasoning was added to output totals despite the established metrics contract. | Aggregate disjoint billed categories consistently; preserve reasoning separately for diagnostics. |
| Accounting coverage | Disabling optional metrics also disabled budget accounting; pricing errors prevented token observations; managed children missed their ticket totals. | Observe usage independently of metrics, preserve unknown prices and use the host-resolved ticket identity. |
| Unknown prices | Unpriced calls contributed zero dollars and were indistinguishable from verified free usage. | Persist unknown-price counts and display incomplete coverage. A daily USD gate refuses new admission when the day's spend cannot be verified. Token-only gates continue to use reported tokens. |
| Operator limits | `orchestrator_settings_save` could raise, clear or omit the agent's own configured budgets. | Only management-panel saves can change those limits. Equivalent absent/null unlimited values remain compatible; unrelated allowed tool settings still work. |
| Settings history | Limit and experimental-recovery changes produced no visible change entries. | Record all three limit transitions and recovery enable/disable changes, with localized unlimited values. |
| Webhook enablement | A signed GitHub event mutated work while its source was disabled. A first repair also exposed a mismatch between default-enabled registry resolution and webhook callbacks. | Both sources use the resolved registry configuration; absent valid defaults and explicit disabling behave consistently. |
| CI evidence | One workflow's success could overwrite aggregate CI evidence or erase another workflow's failure, including on an old commit. | Emit a scoped event with its commit and conclusion, explicitly leaving current-head aggregate status unverified. Polling owns aggregate state. |
| Webhook retry | Failed dedup reads/writes poisoned in-memory state; events arriving before repository setup were acknowledged and lost. | Cache only successfully persisted dedup state, and return a retryable setup failure without acknowledging an unprocessed delivery. |
| Live events | SSE ignored backpressure, leaked subscriptions on failure/shutdown, and could move a replay cursor backwards. | Close slow or failed streams through one cleanup path, settle handlers, close streams during disposal and replay before the current cursor. |
| Deployment edits | Navigating away silently discarded unsaved machine-limit edits. | Preserve the workspace-scoped draft across hub navigation/remount; only an explicit discard removes it. Read-only views still show authoritative machine values. |
| Workspace cleanup input | An explicitly allowed zero-day cutoff became fourteen days through a truthiness default. | Preserve zero consistently in the confirmation and request; blank or invalid input still uses the default. |
| Browser layout and focus | Rendered heading descriptions collapsed into one-word columns; dismissing Search left keyboard focus on BODY. | Use explicit/rem-based text bounds and restore focus on explicit Search dismissal. Source-aligned mobile density is also improved without removing real error/usage states. |

The settings-control tests first produced **4 failures and 1 passing control**. The failing cases exercised the real model tool and revision history, rather than matching implementation text. After repair, the focused settings/views/tools run passed **54 tests**. Existing tests were updated only where behavior intentionally moved in the UI or where the prior assertion encoded the demonstrated bug; thresholds were not relaxed.

## Interface decisions

The supplied Meta Muse images define the layout direction: a clear Settings heading, rounded grouped surfaces, outline icons, full-row targets, separators, chevrons and restrained blue actions. The actual application keeps its host integration and useful operational controls.

| Main section | Purpose |
|---|---|
| Overview | Work needing attention, current capacity and recent activity |
| Work | Tickets, execution state, recovery and operational actions |
| Inbox | Incoming source conversations and their work associations |
| Settings | Usage summary; Connections; Permissions; Execution and limits |
| Admin | Source diagnostics; decision history; metrics; prompts; deployment and maintenance |

Admin is an information-architecture section, not a new role-based security boundary. Existing server authorization still applies. Legacy detail routes remain parseable; top-level Settings opens a predictable grouped home. Drafts retain their existing persistence and revision-conflict behavior across section changes. English and Chinese copy, host light/dark appearance, keyboard navigation, focus treatment, reduced motion and mobile layout remain part of the implementation.

Irrelevant wallet, referral, devices, app-lock and avatar entries were not added. Host-owned appearance and other host preferences are explained instead of presenting controls the plugin cannot implement. The design references were read as guidance, not installed as runtime dependencies. [ui-design.md](ui-design.md) records the source repositories and decisions; the project-root `design-qa.md` records the separate visual acceptance result.

## Evaluation ledger

| Evaluation | Status / evidence |
|---|---|
| Starting `c16e93a` baseline | Typecheck/build passed; **162 files, 1,945 tests passed, 2 skipped**. Later failure-first regressions show why this was not a completeness guarantee. |
| New persistence, webhook, Session and settings regressions | Failed on their relevant pre-fix source and passed after targeted repairs; detailed overlapping counts are in the sub-reviews. Do not sum them as unique tests. |
| Independent cross-review | Caught and corrected default Source enablement in the first webhook patch; reviewed receipt, settings and UI integration boundaries. |
| First combined integration gate | Typecheck passed; **1,987 tests passed, 3 failed, 2 skipped**. Failures identified two stylesheet conventions (an unused class and duplicate selectors) and a source-text assertion tied to metrics' previous screen. Repaired without weakening the style gate; replaced the obsolete assertion with rendered Admin behavior in both languages. |
| Combined local gate before browser QA | `pnpm check`: **167 files, 1,993 tests passed, 2 skipped**; TypeScript and production build passed; exit 0. The two optional `REVIEW_MATRIX` profiles remain skipped as on the baseline. Test duration 23.29 seconds on Node 24.22.3 / pnpm 11.25.0; not a production-performance measurement. |
| Dedicated Stage D gate | `DSH_STAGE_D=1 pnpm exec vitest run --config scripts/stage-d/vitest.config.ts`: **2 files, 11 tests passed** with the strict dedicated-gate settings. These fixture experiments do not establish live-model efficacy. |
| First GitHub CI run | Strict Stage D passed; the full gate reported **1,992 passed, one failed, two skipped**. The workspace-cleanup fixture relied on an externally configured Git author identity, absent on the clean runner. Its temporary Git commands now supply a synthetic author/committer identity through the existing isolated environment helper. The affected backend suite then passed **11 tests** with all inherited author/committer variables removed and global/system Git configuration disabled. No global Git setting or acceptance threshold was changed. |
| Second GitHub CI run | Full tests/build and strict Stage D passed, but the committed range against main failed whitespace checks in 105 inherited files. Normalized only reported whitespace in a separate commit; unchanged substantive content was verified with ignore-whitespace comparison. No CI gate exemption was added. |
| Final browser-fix full gate, first attempt | Typecheck passed; 1,994 tests passed, one failed, two skipped. A real HTTP SSE test assumed server-side cleanup completed within a fixed 30 ms sleep after client abort. It passed alone. The repair awaits actual handler completion, retaining the exact zero-subscriber assertion and normal timeout; both related suites then passed 24 tests. |
| Final combined local gate after all fixes | `pnpm check`: **167 files, 1,995 tests passed, 2 skipped**; TypeScript and production build passed, exit 0. Two added cases exercise both Search dismissal focus paths. Duration 25.25 seconds is a test-run observation, not a product performance claim. |
| Browser visual and interaction checks | **Passed in the authorized local Chromium preview**: 12 final layout cases, 69 meaningful interaction checks across the documented builds, and light/dark usage failure/unknown/retry checks. No page or console errors; minimum sampled text contrast 5.15:1. Initial wrapping, density and focus defects were fixed and recaptured. See project-root `design-qa.md` and [browser-evidence.json](browser-evidence.json). |
| Whitespace/conflict check | `git diff --check origin/main` passed after inherited normalization. The exact committed range is checked again when publishing. Dependency pins, lockfile and CI acceptance thresholds are unchanged. Final GitHub run/commit evidence is linked in PR #8. |
| Live installed-host/provider validation | Not performed; no production, paid model or external send experiment. |

### What remains unproven

- Admission checks over observed usage do not reserve in-flight maximum cost, cancel already running calls, or establish a hard spending ceiling. Missing token telemetry is not reconstructed.
- Historical unknown prices cannot be derived from old cost sums. Migration preserves known totals and marks old coverage unverified; a configured USD gate may stay closed until the next UTC day or an operator changes the configuration.
- The repaired Session ledger protects newly committed entries. It cannot retroactively validate claims an older version wrote before a failed Session flush.
- Provider acceptance with an uncertain local outcome is not universal exactly-once delivery. Explicit rearm can still duplicate a message that was already accepted.
- Host invocation identity is not sufficient to prove the originating old turn of every tool call first seen after assignment replacement. Existing await-spanning guards are retained; complete stale-turn provenance is not claimed.
- Shell/workspace guards are not an OS process sandbox. This change does not claim a new security isolation boundary.
- Resume snapshots remain off by default and have not demonstrated live-model benefit. Existing controlled experiment requirements remain unchanged.
- Unit/integration fixtures and actual-component previews do not prove production provider connectivity, full DSH installation behavior, long-running memory use or improved human task completion.

### Next most valuable experiment

The combined local gate and visual acceptance are complete. After the published-commit CI is green, run one isolated installed-host recovery experiment with a deterministic local provider: accept exactly one reply, inject a local persistence failure, restart, and inspect the provider receipt, Session history, blocked outcome and recorded usage. Fix its input, expected result and observation deadline before running it. Success requires no automatic second provider invocation, preserved recoverable input/usage and a visible operator recovery path; any opposite result falsifies that integration claim despite green fixture tests. Keep new capability work on hold until that result is closed.
