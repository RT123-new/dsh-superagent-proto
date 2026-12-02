# UI design QA — 2 December 2026

**final result: passed**

The actual application passed the scoped browser visual and interaction acceptance below after fixing the defects found in the first renders. This is acceptance of the requested Meta Muse layout adaptation in a local, fixture-backed Chromium preview. It does not establish production provider behavior, installed-host compatibility across every browser, or improved human task completion time.

## Source visual truth and intended adaptation

- `IMG_6173.png`: initial Meta Muse Settings screen, including usage and grouped rows.
- `IMG_6174.png`: the scrolled Settings continuation.
- `IMG_6079(3).jpeg`: the four design-skill repositories, not a target app screen.

The two target screenshots are 1206 × 2622 pixels. Full-view comparison normalized the first to **402 × 874 CSS pixels** at 3× source density and paired it with an actual **402 × 874** browser capture at device scale factor 1. The source and implementation were inspected together in a full-view montage and a focused usage/grouped-row montage. The continuation informed Admin's grouped rows. The initially selected continuation image was corrected to the initial Settings image before making the usage-card comparison.

The user requested relevant options adapted to Superagent, including an Admin section. Retained features are the clear section heading, neutral surfaces, rounded groups, outline icons, inset separators, full-row targets, trailing chevrons, and restrained blue actions. The app retains its existing search, navigation, connection state, and host integration. Its explanatory hints make rows taller than the reference. Its usage card reports real recorded token/call data rather than a subscription plan. Unrelated wallet, device, referral, and host-only features are not invented. This is not pixel-identical reproduction of another product.

## Browser, build, and capture method

The supported cloud preview route repeatedly rendered `Site Unavailable`; issue `ec2cb433-2b76-4a67-bfe8-73b83f4e6ae9` records that failure. The user then explicitly authorized local Playwright. Local **Chromium 131.0.6778.0** ran the actual React component bundle on an isolated loopback server. Nonlocal requests were blocked; none were attempted by the passing interaction cases. No public deployment or provider operation was used as a workaround.

- Implementation: `src/client/app.tsx`, its real components, and `src/client/client.css`.
- Build: `node scripts/ui-preview/build.mjs <checkout> <output-directory>`.
- Data: disposable API-shape fixtures from the existing preview harness; machine Deployment fields are read-only in this harness.
- Reviewed starting baseline: `c16e93a51e76255ce3e341ea5dfb2255eb40b63e`.
- Final preview HTML SHA-256: `604f057ea1295ea8529e1a5fa225550a6f09a68435a7bd8a6af1e6a4d2f77a91`.
- Immutable client file blob IDs, individual screenshot hashes/dimensions, case details, and interaction evidence are recorded in [browser-evidence.json](reports/core-review-2026-12-02/browser-evidence.json).

Unmodified viewport captures show the actual initial or scrolled state. Complete panel captures stitch screenshots from the existing nested scrollport without changing CSS, layout, font size, or viewport width. The preview-only theme/language strip is excluded from those full-panel stitches. Its presence is retained in viewport captures and explicitly accounted for in mobile category visibility. The reference montage is a QA comparison, not a screenshot of the application.

## Tested visual matrix

| Surface | CSS viewport | Theme / language | Result |
|---|---|---|---|
| Overview | 1440 × 1000; 390 × 844 | Dark / English | Passed |
| Settings | 1440 × 1000 | Dark and light / English | Passed |
| Admin | 1440 × 1000; 402 × 874 | Dark / English | Passed |
| Settings, reference-aligned | 402 × 874 | Dark / English | Passed |
| Settings, mobile | 390 × 844 | Light / English; dark / Chinese | Passed |
| Settings, tablet | 768 × 1024 | Dark / English | Passed |
| Settings, narrow | 320 × 780 | Dark / English | Passed |
| Models & execution details | 390 × 844 | Dark / English | Passed |

All **12 final layout cases** had no document/container horizontal overflow, no collapsed heading, and no page or console errors. The checked primary navigation and grouped-row targets were at least **49.39 px wide and 44 px high**. Reduced-motion preference was enabled for captures and the scoped styles disable motion. The five-case density check measured the usage action at 44 px high. At 402 × 874, the first Settings category title is fully visible at y814–840, including the 84 px preview strip; the entire row extends below the initial viewport.

Seven actual rendered text surfaces were sampled in each of the light and dark themes: heading, subtitle, row title, row hint, usage total, usage action, and footer. The minimum sampled foreground/background contrast was **5.15:1**. This limited check is not a whole-product accessibility certification. Icon shape, chevron alignment, group rounding, separator insets, readable bilingual wrapping, and theme consistency were also visually inspected.

## Findings and closure history

| Finding | Evidence before repair | Repair and final observation |
|---|---|---|
| P2: collapsed heading descriptions | Actual desktop/mobile renders showed one-word columns. In this Chromium/font environment the glyph-relative width cap computed to zero. | Replace three affected glyph-relative caps with rem bounds and give the heading paragraph an explicit width. Twelve focused geometry checks and the final matrix pass. Desktop description is 608 px; the 402 px mobile description is 355 px and two lines. |
| P2: search dismissal lost focus | Close and Escape from the popup's Close button removed the control and left BODY focused. | Explicit dismissal restores the query input. Result navigation and outside-click behavior retain their own paths. Both new regressions and five targeted browser checks pass. |
| P2: mobile Settings categories started too late | Duplicate repository identity and a tall usage readout pushed the first category beyond the initial screen. | Move the full repository name to the footer, combine token/call metadata, reduce card spacing. First category title is now visible on the reference-aligned initial viewport; no information or action is fabricated or dropped. |
| Earlier source-review bugs | Deployment drafts disappeared; zero cleanup days became fourteen. | Draft regression tests pass. Browser cleanup preview/confirmation/request preserves zero and cancellation causes no destructive request. Editable machine Deployment persistence remains covered by component tests because this harness is read-only there. |

No P0, P1, or P2 issue remains open in the tested visual/interaction scope. Style uniqueness and used-class failures found during code integration were also fixed under the original rules. An obsolete metrics location assertion was replaced with actual rendered Admin states, retaining failure/disabled distinction.

## Interaction and data-state evidence

The consolidated browser record contains **69 meaningful passing checks**: 64 unaffected checks on the preceding client build plus five targeted search checks after the final search/density rebuild. It retains both build fingerprints. These are assertions, not 69 independent experiments or additional unit tests.

Observed behaviors include all five sections, every grouped destination and return path, roving arrow/Home/End navigation, execution drafts across navigation/reload, discard, revision-bearing saves, retained edits after an injected save failure, retry, modal focus containment and restoration, and zero-day cleanup preview/cancel/confirmed requests. The native search field's Escape behavior required a harness correction; that mistaken assertion is recorded separately from product defects.

Two additional final browser data-state cases per theme verify real 60% limit text/meter, unpriced usage without a false zero-cost claim, a visible USD admission pause explanation, unavailable usage without fabricated zeros, and successful Retry recovery. No page or console errors occurred. A stale harness assertion for the old longer token label was corrected after the intentional density copy change; the displayed count was already correct.

Final `pnpm check` after the browser fixes and deterministic SSE test synchronization passed **167 files, 1,995 tests, two optional skips**, TypeScript, and the production build. The dedicated strict Stage D gate passed 11 fixture tests separately. Do not add overlapping gate counts together.

## Capture inventory and remaining boundary

Capture directory: `/workspace/scratch/9913c4f7fb64/ui-review/final/`. It contains 31 layout captures, four data-state captures, and two source/implementation comparison montages. Representative deliverables are:

- `desktop-settings-dark-full.png`
- `mobile-settings-dark-full.png`
- `mobile-admin-dark-full.png`
- `desktop-settings-light-full.png`
- `desktop-overview-dark-full.png`

The comparison inputs are `reference-full-comparison.png` and `reference-focus-comparison.png`. Full hashes and pixel dimensions are in the committed evidence manifest. The user received the representative standalone screenshots; source attachments were not copied into the repository.

No live-model efficacy, installed DSH-host recovery, mobile operating-system integration, multi-browser support matrix, or usability-time improvement is claimed. The next valuable experiment is the controlled installed-host recovery test defined in the main review, rather than additional visual variations.
