# UI design QA — 2 December 2026

**final result: blocked**

The redesigned application source is implemented. The final local gate passed TypeScript, all 167 test files (1,993 tests passed, two optional profiles skipped), and the production build. Visual acceptance remains blocked because the supported cloud browser cannot reach the actual-component local preview. A local Playwright fallback has been requested from the user under the Product Design browser-choice rule; it has not been run without that permission.

## Source visual truth

- User attachment `/workspace/scratch/9913c4f7fb64/upload/IMG_6174.png`: Meta Muse grouped Settings reference.
- User attachment `/workspace/scratch/9913c4f7fb64/upload/IMG_6173.png`: continuation of the grouped Settings reference.
- User attachment `/workspace/scratch/9913c4f7fb64/upload/IMG_6079(3).jpeg`: four referenced design-skill repositories, not a target app screen.

The user requested the reference's layout and relevant options adapted to the existing Superagent product, including an Admin section. The phone's OS status bar, unrelated wallet/devices/referral options and other host-only controls are outside the application target. This is an intentional product adaptation, not a claim of pixel-identical reproduction of a different app.

## Implementation and capture state

- Actual implementation: `src/client/app.tsx` and its production components/styles.
- Reproducible harness: `scripts/ui-preview/build.mjs`; disposable API-shape fixtures, no provider calls.
- Starting baseline: immutable `c16e93a51e76255ce3e341ea5dfb2255eb40b63e`.
- Baseline HTML: `/workspace/scratch/9913c4f7fb64/ui-review/baseline/superagent-workspace.html`.
- Current HTML: `/workspace/scratch/9913c4f7fb64/ui-review/current/superagent-workspace.html`.
- Intended web viewports: 1440 × 1000 desktop and 390 × 844 mobile; source-aligned mobile comparison should use 402 × 874 CSS pixels for the 1206 × 2622 source at 3× density.
- Intended states: Settings home / Admin home / detail forms, dark and light themes, English and Chinese, initial and scrolled content, keyboard focus, drafts and unavailable/unknown usage.
- Browser-rendered implementation screenshot: **unavailable**.
- Full-view comparison evidence: **not captured**.
- Focused row/usage/navigation comparison evidence: **not captured**; required before acceptance.
- Density normalization: planned 3× source downsample; no fidelity judgment has been made using unmatched images.

## Observed blocker

The documented local preview service starts successfully, and the actual React bundle builds. The cloud browser repeatedly renders `Site Unavailable` for the documented preview address, including after restarting the preview service. Browser issue report `ec2cb433-2b76-4a67-bfe8-73b83f4e6ae9` records the connection failure. This is an infrastructure blocker, not evidence that the app renders correctly or incorrectly. No network access restriction was bypassed and no public deployment was created as a workaround.

## Required fidelity surfaces

| Surface | Implemented direction | Visual acceptance |
|---|---|---|
| Fonts and typography | Existing host/system stack; large section heading; clearer labels and secondary hints | Unverified wrapping, weight and rendering |
| Spacing and layout | Rounded groups, full-row targets, separators, compact five-section navigation, responsive rules | Unverified overflow, proportions and touch/keyboard visibility |
| Colors and tokens | Reference-led dark neutrals and blue action colors; host-compatible light theme | Contrast arithmetic and source review do not replace rendered validation |
| Image/icon assets | Existing licensed application icons; reused shield for Admin; no new raster assets required | Unverified visual consistency at target sizes |
| Copy and content | Real existing capabilities, explicit unpriced usage, technical diagnostics in Admin | Functional/localization checks exist; visible density still needs capture |

## Findings and comparison history

- **Blocking evidence gap:** No rendered source/implementation comparison is available. No claim that the UI matches the source, is visually polished or passes visual QA is made.
- The combined code gate found duplicate stylesheet selectors and an obsolete class during integration. Both were corrected under the unchanged style rules, and the full gate passed; code-test failures and their corrections are not counted as visual-QA iterations.
- Independent source review found silent loss of Deployment drafts and zero-day cleanup becoming fourteen days. Both have targeted code/test fixes; browser confirmation remains pending.

## Primary interaction evidence

DOM-based React tests exercise grouped destinations in both languages, legacy deep links, roving tab keyboard behavior and panel labels, retained settings/deployment drafts, save/discard behavior, real budget meter values, retry states, unknown-cost labels, Admin metrics states, and cleanup confirmation/request values. They use simulated API data and do not provide browser-rendered evidence.

Browser console errors: **not checked**, because the application never loaded in the cloud browser. The infrastructure error must not be reported as a clean application console.

## Completion checklist

1. Obtain the requested local-browser permission or restore the cloud preview route.
2. Capture the actual application at the intended dimensions and states, with the same fixture/theme/language for the before/after pair.
3. Place normalized source and implementation captures in the same comparison input; inspect the full screen plus row/usage/navigation details.
4. Check navigation, keyboard focus, editable drafts, save/retry states and console errors in the browser; fix any P0/P1/P2 issue and recapture.
5. Record screenshot paths, pixels/CSS sizes, comparison history and final outcome here. Only then change the result to `passed`.
