# UI Notes Skill Guide

Choose the narrowest skill that fits the current job. Each skill owns one layer so rules and review angles stay separate.

## Routing table

| Need | Skill | Scope |
| --- | --- | --- |
| Look up a single UI rule, CSS pitfall, or interaction pattern | `ui-notes` | On-demand lookup via `https://ui.im0o.top/llms.txt` |
| Lock minimal tokens and checkable UI rules before building pages | `ui-init` | New project or greenfield redesign setup |
| Check a diff, component, or page against UI Notes bad cases and anti-slop rules | `ui-review` | High-frequency defect matching with concrete evidence |
| Inspect a whole rendered page's spacing, alignment, chrome, and visual hierarchy | `ui-audit` | Real-browser skeleton x-ray + squint blur screenshot audit |
| Design or evaluate task clarity, honest state feedback, and container fit | `make-ui-obvious` | Style-independent UX and usability baseline |

## Typical sequence

1. **Start a project** → `ui-init` to settle the brief, tokens, and `DESIGN.md`.
2. **Build and refine** → `make-ui-obvious` for task clarity and honest states; `ui-notes` for concrete component and CSS details.
3. **Check a change** → `ui-review` to catch foundation bad cases and anti-slop regressions before shipping.
4. **Step back and inspect whole pages** → `ui-audit` to strip color and copy with skeleton and squint filters, then verify structure from screenshots.

## Boundary notes

- Keep `ui-review` focused on verifiable bad cases and anti-slop rules; route broader task-flow or cognitive-friction questions to `make-ui-obvious`.
- Run `ui-audit` only when you can render and screenshot the page in a browser; it checks static visual structure and does not replace contrast measurement, keyboard Tab testing, or motion checks.
