---
name: ui-init
description: Initialize verifiable UI guidelines and minimal design tokens for a new frontend project using https://ui.im0o.top. Use when starting a new web app, creating DESIGN.md or tokens.css, or locking layout, color, typography, and motion scales before building pages.
---

Establish a concise, checkable UI spec and minimal token set before building pages.

## 1. Design Read

Inspect the repo first (stack, existing styling or component library, target screens). Write a one-sentence brief covering page type, audience, visual density, motion restraint, and theme mode (single or light/dark). Ask at most one branching question if a key direction is ambiguous.

**Done when**: the design brief and single base styling/component strategy are settled.

## 2. Minimal Semantic Tokens and Scales

Define only the tokens the project immediately needs across five groups:

- **Surface & Color**: semantic tokens (`bg`, `surface`, `surface-elevated`, hover/active), a tinted neutral ramp, three text contrast tiers (body >= 4.5:1, large text and UI controls >= 3:1), one primary accent (60-30-10 discipline), and semantic status colors.
- **Typography**: at most two font families (UI sans + mono for code/numbers), 3–4 scale stops with inverse line-height, tight display tracking, loose uppercase label tracking, `tabular-nums` for dynamic or aligned numbers, and `clamp()` only where fluid scaling prevents abrupt jumps.
- **Spacing, Grid & Geometry**: 4/8px spacing scale, ~3x spacing between groups vs within groups, container max-width and 3–4 content-driven breakpoints, concentric nested radius (`r_in = r_out - padding`), and a single icon library with consistent stroke weight and grid.
- **Elevation & Layering**: 3–4 surface/shadow elevation steps (in dark mode, elevate with lighter surfaces + subtle top highlight rather than heavy dark shadows) and a fixed z-index scale (`base`, `sticky`, `dropdown`, `modal`, `toast`).
- **Motion & Accessibility Baseline**: purpose-based durations (open 200–250ms, close ~150ms), standard easing curve, `prefers-reduced-motion` fallback, semantic HTML landmarks, and a keyboard skip link.

**Done when**: the token file (`tokens.css` or theme config) covers all five groups with concrete numeric values.

## 3. Curate Rules from UI Notes

Read `https://ui.im0o.top/llms.txt` and follow its reading instructions to pull the relevant tracks and cases:

- Adopt `foundation` and `anti-slop` as baseline rules; drop items irrelevant to this product and note why.
- Pick 5–10 `craft` defaults that match the product's tone, plus `usage` rules for recurring controls.
- List at most 2–3 `inspiration` case IDs as optional references.

Write the spec into `DESIGN.md` (or the repo's existing design doc) using numeric thresholds and observable pass/fail checks.

**Done when**: every rule in the spec can be checked directly in code or a browser.

## 4. Validate on the First Screen

Apply the tokens and spec to the first real screen or component you build. When a browser is available, verify light/dark themes (if enabled), desktop and narrow (~390px) viewports, and keyboard Tab focus, then adjust any token or rule that creates friction.

**Done when**: `DESIGN.md` and the token file reflect real usage adjustments (or explicitly list what could not be verified in a browser).
