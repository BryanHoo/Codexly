---
name: ui-notes
description: Lookup UI/UX engineering rules, component choices, and interaction references from https://ui.im0o.top/llms.txt, or route to the right UI workflow skill. Use when building or fixing a UI detail, looking up a design term, or choosing between ui-init, ui-review, ui-audit, and make-ui-obvious.
---

Entry point and skill router for [UI Notes](https://ui.im0o.top/).

## Quick lookup

Start at `https://ui.im0o.top/llms.txt` and follow its reading instructions to fetch only the `/cases/<id>.md` or `/tracks/<track>.md` entries relevant to the current task.

## Workflow routing

When the task is larger than a single lookup — setting up tokens for a new project, reviewing a diff against bad cases, running a whole-page visual filter audit, or evaluating UX clarity and user flows — read [`references/skill-guide.md`](references/skill-guide.md) to pick the right skill and execution order.

## Landing changes

Adapt what you read to the host repo's own tokens and components. Verify visual changes in a real browser when available; if rendering is unavailable, state what was not verified.
