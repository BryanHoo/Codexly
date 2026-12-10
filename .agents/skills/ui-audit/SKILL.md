---
name: ui-audit
description: Audit a whole rendered page's visual structure in a real browser by applying skeleton x-ray and squint blur filters, capturing screenshots, and inspecting spacing, alignment, nested chrome, and focal hierarchy. Use when stepping back to evaluate an entire screen or checking why a page feels cluttered or flat.
---

Inspect a whole rendered page by stripping color and copy with two temporary browser filters — **skeleton x-ray** and **squint blur** — then comparing screenshots against the original render.

## When to use

Use this skill when a real browser tool (Playwright, DevTools, or headless Chromium) is available and you want to evaluate whole-page visual structure. If you cannot render and capture screenshots, state that clearly and stop instead of guessing from code.

## 1. Capture the Three-Shot Baseline

Open the target URL at the real viewport size (check desktop first; repeat at ~390px mobile or light/dark theme when relevant) and capture three screenshots in order:

1. **Original** — untouched render for ground truth.
2. **Skeleton x-ray** — injects grayscale + uniform gray blocks over text and media so only geometry, spacing, borders, and elevated controls remain.
3. **Squint blur** — injects `filter: blur(5px)` so fine detail disappears and only focal weight, color clumps, and breathing room remain.

Use this temporary helper in the page context and always run cleanup (`applyUiAuditFilter("off")`) immediately after capturing:

```js
function applyUiAuditFilter(mode) {
  const id = "__ui_audit_skill_style__";
  document.getElementById(id)?.remove();
  if (mode === "off") return "off";
  const s = document.createElement("style");
  s.id = id;
  s.textContent =
    mode === "skeleton"
      ? `
        body > * { filter: grayscale(1) !important; }
        :is(h1,h2,h3,h4,p,a,li,label,button,input,textarea,select,img,svg,video) {
          color: transparent !important;
          background: color-mix(in srgb, CanvasText 15%, Canvas) !important;
          border-radius: 5px !important;
          box-shadow: none !important;
        }
        :is(img,svg,video) { opacity: 0.28 !important; }
        :is(button[type="submit"], .btn-primary, [data-primary]) {
          background: color-mix(in srgb, CanvasText 72%, Canvas) !important;
        }
      `
      : `body > * { filter: blur(5px) !important; }`;
  document.head.appendChild(s);
  return mode;
}
```

**Done when**: all three screenshots are captured and `applyUiAuditFilter("off")` has removed the injected `<style>`.

## 2. Inspect Each Shot for Its Own Signals

For a whole-page build or major redesign, prefer dispatching an **isolated blind review** when a vision-capable subagent is available: hand over only the three screenshots, viewport size, and product constraints — never source code, implementation rationales, or prior scores. Skip isolated dispatch for minor tweaks; if no isolated reviewer is available, inspect the shots yourself and note `not independently blind-reviewed` under `Not verified`.

Compare the filtered shots side by side with the original shot so intentional charts, avatars, or photography are never misread as clutter:

- **3-Second First-Impression Gate (Check First)**:
  - Look at Squint Blur and Skeleton X-Ray first and state in one sentence what the primary focal subject is and where the main action lives.
  - If the focal subject or primary action cannot be named within 3 seconds, or body copy is unreadable at 100% scale on the original render, flag it immediately as a **P0** finding ahead of spacing or polish notes.
- **From Skeleton X-Ray**:
  - **Density & proximity**: check whether blocks pack into a uniform brick wall, whether container padding exceeds child gap, and whether gaps between groups are clearly wider than gaps within a group.
  - **Alignment axes**: check topbar alignment between sidebar and main content, left edges of section headers vs icons/items, and row baselines across adjacent cards.
  - **Nested chrome**: spot cards inside cards, redundant row dividers, and decorative left accent bars that remain loud even with copy stripped.
- **From Squint Blur**:
  - **Focal budget**: identify where the eye lands first. A clear screen holds 1–2 focal anchors (primary action or key metric) instead of either shouting everywhere (multiple bright banners, rainbow charts, competing primary buttons) or washing out into flat gray.
  - **Visual balance**: check whether heavy dark/bright clumps pull the screen off balance or bury the main workspace.

**Done when**: every suspected structural issue in a filtered shot has been cross-checked against the original screenshot.

## 3. Report Ranked Structural Findings

Output findings before editing product code (unless asked to fix directly). Put any P0 first-impression or readability blockers first, then cap remaining structural findings to the top 3–5 issues that most affect breathing room and hierarchy so minor tweaks do not drown out root causes. For each confirmed finding, state:

- **Severity** (`P0` unreadable/broken hierarchy → `P1` clear misalignment, competing focal points, or heavy nesting → `P2` minor density polish)
- **Where** (region/component + which shot exposed it: skeleton, squint, or both)
- **What to simplify** (prefer deleting redundant chrome, merging wrappers, or tuning spacing/contrast using existing tokens)
- **Related UI Notes slug** when applicable (e.g., `visual-density-skeleton-test`, `padding-gap-proximity`, `nested-cards-hairline`, `button-hierarchy`, `left-accent-bar-slop`)

Explicitly note under **Not verified** that filter screenshots check static visual structure only — they do not verify WCAG contrast ratios, keyboard Tab order, focus traps, or runtime motion.

**Done when**: ranked findings, concrete evidence from the three shots, and verification boundaries are delivered.
