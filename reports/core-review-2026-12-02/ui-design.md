# UI redesign and UX review — 2 December 2026

## Implemented outcome

The actual React panel now has five primary destinations: **Overview, Work, Inbox, Settings, and Admin**. Settings opens a stable home with recorded daily usage and large grouped navigation rows; the full repository identity is retained in its footer. Advanced diagnostics, decision history, prompts, deployment, backups, and cleanup are reached through Admin. Existing source/evaluation/settings routes still work and select the correct parent destination; the original form controls, saves, confirmations, revision handling, search, and session links remain in place.

Admin is an information-architecture grouping. This change does not introduce a distinct admin identity, role, authentication flow, or authorization boundary. Existing backend access controls continue to apply.

The supplied `IMG_6173.png` and `IMG_6174.png` were inspected as the selected visual reference. Their useful pattern is a clear heading above inset rounded groups, large full-row targets, outline icons, subtle dividers, trailing chevrons, and a restrained blue action color. The implementation adapts that pattern to both a narrow mobile panel and the wider DSH desktop host. It does not reproduce a phone status bar or invent subscription, wallet, device, referral, notification, or credential-store features.

## Design evidence and applicability

All four repositories shown in the user's attachment were obtainable. Actual instruction files were read, not inferred from repository descriptions. These source paths were retrieved from the official repositories on 2 December 2026. File blob identifiers below record the content reviewed; the linked `main` paths may evolve upstream.

| Repository | Actual source read | Retrieved file blob |
| --- | --- | --- |
| `nextlevelbuilder/ui-ux-pro-max-skill` | [.claude/skills/ui-ux-pro-max/SKILL.md](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/SKILL.md) | `64366d50b96911a3d9f29d898371fa4b29d28c3e` |
| `nextlevelbuilder/ui-ux-pro-max-skill` | [.claude/skills/ui-ux-pro-max/references/quick-reference.md](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/references/quick-reference.md) | `1f275503013b8ff829506c7de2dcea033667d83a` |
| `nextlevelbuilder/ui-ux-pro-max-skill` | [.claude/skills/ui-ux-pro-max/references/pro-rules.md](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/references/pro-rules.md) | `b2ce233287e37ec9ca13476c4014b922e9d5a0e9` |
| `Nutlope/hallmark` | [skills/hallmark/SKILL.md](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/SKILL.md) | `d27771723e827baa5e2b34d01492783a42df9174` |
| `Nutlope/hallmark` | [skills/hallmark/references/redesign.md](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/references/redesign.md) | `17f73ad18744e24173b3748fcfa0ca412202889f` |
| `Nutlope/hallmark` | [skills/hallmark/references/flow.md](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/references/flow.md) | `8912ffb3c136e7c432ba98eccec902d4acbf06e7` |
| `Nutlope/hallmark` | [skills/hallmark/references/craft.md](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/references/craft.md) | `8f7d1101b33845302b5a3b9015752166df1c54a2` |
| `Nutlope/hallmark` | [skills/hallmark/references/patterns.md](https://github.com/Nutlope/hallmark/blob/main/skills/hallmark/references/patterns.md) | `c3dc3fb982b93699a9a2066200466194e0977a1b` |
| `elayadesign/ai-design-skills` | [skills/landing-page-design/SKILL.md](https://github.com/elayadesign/ai-design-skills/blob/main/skills/landing-page-design/SKILL.md) | `519a6f2cd6c942c2fb36a906b8ef7d11f78ba6d1` |
| `vercel-labs/ui` | [packages/core/skills/ui-sdk/SKILL.md](https://github.com/vercel-labs/ui/blob/main/packages/core/skills/ui-sdk/SKILL.md) | `3d5e98e2af147ea13ed44b2e364e2729f0f8b958` |
| `vercel-labs/ui` | [packages/core/skills/ui-sdk/references/build-interface.md](https://github.com/vercel-labs/ui/blob/main/packages/core/skills/ui-sdk/references/build-interface.md) | `387108aa5de3438954cf17e26b4d8e96a9810799` |
| `vercel-labs/ui` | [packages/core/skills/ui-sdk/references/testing.md](https://github.com/vercel-labs/ui/blob/main/packages/core/skills/ui-sdk/references/testing.md) | `e395106834a8cbedaedeed52e47b0f8cb26fc827` |
| `vercel-labs/ui` | [packages/core/skills/ui-sdk/references/agent-ready.md](https://github.com/vercel-labs/ui/blob/main/packages/core/skills/ui-sdk/references/agent-ready.md) | `4a67d4b272ce6ce96683b42136ef762d5678619c` |

### How the guidance was applied

- **UI UX Pro Max:** predictable navigation, readable hierarchy, visible focus, adequate touch targets, accessible controls, responsive layouts, and reduced-motion support. The implementation uses the existing React/TypeScript/CSS stack. The upstream database search and CLI tooling were not installed or run, and no score from those tools is claimed.
- **Hallmark:** redesign the functioning product rather than substituting a detached mock; preserve data flow and handlers; use a quiet application layout, consistent spacing, limited accents, and explicit data states. Marketing hero, landing-page density, and reveal-animation guidance do not belong in this management panel. No `sloplint` result is claimed.
- **Elaya landing-page-design:** its reusable token, visual hierarchy, restraint, and state guidance informed the styling. The actual available skill is landing-page oriented, so its marketing sections, conversion claims, and landing-page composition were deliberately not applied to the application.
- **Vercel UI SDK skill:** the repository documents a beta behavior library, rather than a replacement visual theme. Its keyboard, focus, accessible naming, behavior-preservation, and testing guidance informed the redesign. This app already has usable primitives, so no unrelated runtime dependency was added and no claim is made that it was migrated to `@ui-sdk` components.

The selected screenshots take precedence over conflicting aesthetic defaults in those skill repositories.

## Information architecture

| User destination | Available content | Route compatibility |
| --- | --- | --- |
| Overview | Questions needing a person, blocked work, current executor capacity, and incoming-work summary | Existing overview route retained; detailed metrics moved to Admin |
| Work | Active, idle, and ended Tickets; pause/resume; retry/rearm and Ticket details | Existing `execution` routes and identifiers retained |
| Inbox | Received messages, subscribed Threads, and history | Existing `trigger` routes and identifiers retained |
| Settings home | Repository identity, recorded usage, Connections, Permissions & rules, Models & execution, Admin & maintenance | New `settings` home; legacy source-focus queries still open source settings |
| Settings detail | Actual source settings, evaluation/policy controls, executor models/capacity/budgets | Original `source`, `eval`, and `execution` settings groups retained |
| Admin home | Connection diagnostics, decision log, performance/usage, prompts/skills, deployment/maintenance | Original source/eval pages and prompts/deployment routes remain valid and select Admin |

A top-level Settings click consistently returns to Settings home. In-progress drafts remain recoverable when a user explicitly returns to their settings group. Contextual Settings actions still open the relevant detail directly. The existing terminology glossary remains available even though the primary navigation uses clearer everyday labels.

## Implementation choices

- `src/client/hubs.tsx` provides the grouped homes, row navigation, live usage summary, back-to-home actions, and diagnostic metrics destination.
- `src/client/app.tsx`, `route.ts`, and `settings.tsx` organize the new sections without renaming existing deep links or replacing server endpoints.
- `client.css` provides neutral host-driven light/dark surfaces, a 24 px group radius, large section headings, inset dividers, restrained blue actions, and a responsive five-item navigation. Container queries adapt to the available plugin pane rather than assuming the whole browser viewport.
- Existing icon artwork is reused. The new Admin mapping reuses the existing shield path; no newly invented SVG illustration or icon package is introduced.
- Main interactive controls have a minimum 44 px target in the new styling; settings rows are larger. Focus remains visible, a skip-to-content link is available, and the existing roving tab navigation and modal focus behavior remain intact. Reduced-motion preferences disable transitions and animations in the scoped panel styles.
- Appearance and language follow the host's actual preferences. Both English and Chinese copy were added for new destinations and states; no separate nonfunctional appearance control was added.

## Concrete bugs fixed during this review

### Unknown price was presented as an ordinary zero-cost total

The budget and Ticket UI now reads `unknownCostCalls` and the budget's optional `costCoverage` counters. A zero known subtotal with unpriced calls is displayed as **Cost unavailable**. A positive known subtotal is labelled **Known cost**, with the number of unpriced calls. The Settings home also warns that total spend is incomplete. A configured USD limit with unknown current-day pricing displays the server's corresponding admission-pause explanation.

Budget copy now describes the implemented admission behavior: new work is paused after recorded usage reaches a limit. It does not promise an exact per-call spending ceiling; in-flight work can exceed the recorded threshold. Token usage remains a real measured count, and the meter only appears when an actual daily token limit exists. If usage is over the limit, the text preserves the true percentage while the finite meter track is capped at 100%.

### Deployment edits disappeared when leaving the page

Unlike the other settings groups, Deployment's `useDraft` lacked a persistence key. Unsaved machine limits could be lost when moving to another section or remounting the panel. Deployment now uses a workspace/master-scoped key and the existing three-way draft/revision mechanism. Read-only clients show the authoritative machine values while retained edits remain recoverable when editing becomes available. The Plugin Manager view remounts the draft on workspace identity changes.

### A zero-day workspace cleanup silently became fourteen days

The cleanup input allowed zero, but `Number(value) || 14` changed it to the default. Confirmation text and request construction now share the same parsed value and preserve an explicit zero. Blank or non-finite text still uses the default. The real destructive action remains behind its existing confirmation.

### Usage and diagnostic errors lacked an obvious retry

The new summary exposes loading, available, stale/error, and retry states without replacing missing readings with zero. Execution budget details and the Admin metrics destination expose a retry after a failed read. Instrumentation being disabled is distinguished from an unavailable request.

## Validation record

The hypothesis behind the redesign is that ordinary work is easier to find when daily tasks and relevant settings are kept in a compact primary navigation, with diagnostic detail one level deeper. The screenshots support the user's desired layout, but they are not evidence of improved task completion time. No user-study or performance improvement is claimed.

Completed checks:

- **153 tests passed across 14 client/regression files** after the grouped navigation, unknown-price presentation, and Deployment draft fix. This includes search, glossary, deep links, all existing source/eval/execution/settings/prompts/deployment behaviors, and bilingual dictionaries.
- **15 tests passed across the two maintenance/Deployment suites** after the final explicit-zero cleanup fix. These assert preview request, zero-day confirmation wording, absence of mutation before confirmation, and confirmed request in both English and Chinese.
- The final style and metrics-state correction passed **18 tests across three files**, including the unchanged CSS uniqueness/used-class gates, the real Runtime/HTTP metrics contract, and rendered Admin state tests. Duplicate CSS selectors were consolidated into their final declarations; a source-text assertion tied to the old overview location was replaced by real rendered behavior.
- The initial and subsequent TypeScript checks passed. The final repository-wide gate passed; its precise result is recorded in the overall review report.
- `tests/ui-redesign.spec.tsx` adds thirteen focused cases (including locale parameterization): real grouped destinations; legacy route preservation; keyboard navigation and associated panel semantics; actual/over-limit usage; failed usage retry; unknown budget and Ticket costs; Admin diagnostic retry, and distinct instrumentation-off versus snapshot-failed states in both languages.
- Existing navigation tests were updated to follow the visible Settings/Admin homes. Assertions for persistence, saving, pause/retry, and confirmation behavior were retained. A new Deployment regression proves navigation and remount recovery, no implicit save, and explicit discard.

Final browser follow-up:

- After explicit user authorization for local Playwright, the actual component preview passed 12 final layout cases, light/dark usage error and unknown-price states, and the documented interaction checks. The minimum of seven sampled text surfaces per theme was 5.15:1. Source and implementation were inspected in both full-view and focused comparison inputs. See the project-root `design-qa.md` and [browser-evidence.json](browser-evidence.json) for exact scope, fingerprints, capture dimensions, and remaining limits.
- Browser QA found and fixed a zero-width glyph-relative heading cap and Search dismissal losing focus. The final mobile summary is more compact, with the duplicate repository identity moved to the footer. These repairs passed 31 focused client tests and were included in the final repository gate of 1,995 passing tests and two optional skips.
- CSS implements responsive layouts, minimum targets, focus treatments, and reduced motion, but unit tests do not prove that every host theme or pane size renders correctly.
- No claim is made that the visual changes improve completion speed or reduce errors. A small task-based evaluation is the next useful experiment: find usage limits, configure a source, inspect a failed task, and locate backups, comparing task completion and navigation errors with the prior panel.

Acceptance criteria for browser review are: usable at approximately 390 px and desktop pane widths; no unexpected horizontal page overflow; readable light/dark states; all five nav destinations and grouped rows reachable by keyboard; drafts survive navigation; detailed actions retain their confirmations; and both locales remain legible. A screenshot-led resemblance alone would not satisfy those criteria.
