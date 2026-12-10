---
name: ui-review
description: Review a frontend diff, component, page, or screenshot against https://ui.im0o.top bad cases — foundation baseline first, optional craft and component usage second, and anti-slop last. Use when auditing UI changes, checking for bad cases, or doing a pre-ship UI defect sweep.
---

Review a scoped UI against [UI Notes](https://ui.im0o.top/) bad cases in three passes: baseline defects first, optional craft and component choice second, and an anti-slop sweep last.

For whole-page visual structure inspection via skeleton and squint screenshots, use `ui-audit`. For broader task clarity and user-flow evaluation, use `make-ui-obvious`.

## Core discipline

- **Report before editing**: in a review, output ranked findings first and wait for the user to pick what to fix (unless they explicitly asked to fix directly).
- **Scale to change size**: run a fast single-pass check for small local tweaks; for full pages or multi-step flows, pair this bad-case sweep with `ui-audit` (whole-page visual structure) and `make-ui-obvious` (blind task walkthrough) rather than stretching one pass to cover everything.
- **Existing vs. new surface**: on existing products, improve without redesigning — anchor findings to the host's existing tokens, `DESIGN.md`, density, and conventions, and do not flag mere style preferences. On greenfield pages, also verify clear primary focal hierarchy and complete empty/loading/error states.
- **Evidence or it did not happen**: every finding cites its location, observed state vs expected target, and case slug. List anything you could not run or render under `Not verified`.

## 0. Scope and Scene Inventory

Confirm the target scope (`git diff`, files, components, routes, or screenshot/URL) and read the repo's existing tokens and primitives.

List only the UI scenes actually present in scope (e.g., truncation/overflow, forms/validation, button groups, menus/popovers/modals, scrolling/lists, theme switching, motion, multi-step flows).

**Done when**: scope, host conventions, and active UI scenes are listed.

## 1. Pass 1 — Foundation Bad Cases (Required)

Read `https://ui.im0o.top/llms.txt`, select `foundation` entries matching the inventoried scenes, and fetch only those `/cases/<id>.md` docs to verify exact bad-case symptoms and acceptance criteria.

Inspect code and, when available, measure in a real browser (use a deterministic scanner such as `npx pixelwise` or browser DevTools when present for contrast, spacing, and touch targets; check desktop + mobile, light + dark, keyboard Tab, and `0px` CLS). Rank confirmed hits **P0** (task blocker, clipping, keyboard trap) → **P1** (CLS, stacking bleed, form friction, misleading state) → **P2** (minor structural defect).

**Done when**: every matching `foundation` scene is checked and confirmed hits carry concrete evidence.

## 2. Pass 2 — Craft and Component Choice (Optional)

Run only after Pass 1 has no blocking defects, and keep these suggestions visually separate from Pass 1 bugs:

- **Craft**: pull matching `craft` entries for high-frequency touchpoints (typography balance, optical alignment, easing, scroll edges, touch targets); prefer fixes in shared primitives.
- **Component usage**: check `usage` entries when a control mismatches its job (e.g., Tooltip with interactive buttons, Switch vs Checkbox, Modal vs Drawer, Toast vs Notification); propose before rewriting.

**Done when**: optional improvements are proposed clearly or intentionally skipped.

## 3. Pass 3 — Final Anti-Slop Sweep (Required, Run Last)

Run after all edits or proposals are ready so it catches both pre-existing slop and anything newly introduced while fixing bugs.

Check the `anti-slop` entries on `https://ui.im0o.top/llms.txt` (button anchor-edge order, decorative left accent stripes, redundant borders/badges, model-voice copy and stray punctuation). Re-verify the final rendered result in a browser when available, and summarize what changed, what was verified, and what remains `Not verified`.

**Done when**: the final output passes the `anti-slop` sweep and verification boundaries are reported.
