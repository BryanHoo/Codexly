---
name: make-ui-obvious
description: Baseline UI/UX working rules for designing, modifying, or reviewing interfaces, independent of visual style or page template. Use to confirm the task and project conventions, check information hierarchy, interaction scope, state feedback, container fit, and the actual rendered result.
---

# Make UI Obvious

The user should never have to stop and figure out what this is, what state it is in, or where to go next.

These rules do not decide what an interface looks like. The brief, the target users, the platform, accessibility requirements, the brand, and the product's existing conventions decide that. Cards, borders, gradients, shadows, hints, and animation are all chosen by purpose, never by default. These rules answer only one thing: whether the finished interface can be understood, trusted, and used.

Three questions decide whether a rule belongs here. A rule that answers none of them does not belong in this file. A rule earns its place only when violating it makes a real user task fail or a stated claim false, and there is a way to notice the violation.

Improving an interface means making it clearer, not smaller: keep the functions, hints, and expressiveness the task depends on.

- **Is it understandable?** Without extra explanation, the user can recognize the objects, the current state, and the next step.
- **Does it do what it says?** The actions the interface implies, the states it shows, and the receipts it gives all match what actually happens.
- **Does it fit?** The solution respects the project's conventions, the platform and input methods, the real container, and the target users.

Assume the reader is someone opening this interface for the first time, or returning after being interrupted. They read no documentation and know nothing about the implementation.

## Process

### 1. Understand the task

From the current interface, the requirements, and any accessible implementation, determine what the user is trying to accomplish, what counts as success, and which existing actions must be preserved. State the problem as something observable — "returning from the detail view loses the active filters" — not as "the experience is bad."

When a direction genuinely needs choosing, offer a small number of comparable candidates and decide after seeing them. If none is better than the current state, keep it or revert. Ask only about gaps that would change the design.

**Done when:** you can say what this change improves, how the user completes the task, and which known constraints shape the solution.

### 2. Learn the project and platform conventions

Before modifying anything, look at mature pages close to this task, the main action paths, the component implementations, and the design variables. Tell apart explicit standards, stable and effective habits, and scattered inconsistencies or existing problems. Effective conventions are the starting point; an existing problem does not become a standard just because it is already there.

Read the existing visual language as well — color, type, spacing, radii, surfaces — so the change looks like it belongs to this product. Improving on the existing style is not the same as replacing it; a redesign that discards the current direction is a different task, not a refinement.

Identify the platform and the primary input methods as well. Refresh, scrolling, menus, drag-and-drop, and shortcuts follow whatever is discoverable and effective in that environment. Handle cross-platform differences by actual input method, not by device labels.

For a new project, establish one consistent direction from the target users and the product positioning first.

A local change does not grow into a rewrite of things outside its scope.

**Done when:** you can name the conventions being reused, the problems being fixed, and why the change fits the project's direction.

### 3. Design and check

Work through the three rule groups below. For concrete failure patterns, read the one or two entries in [references/badcases.md](references/badcases.md) that match the current problem rather than the whole file; the cases are grouped by the same three questions. The gallery at [references/badcase-gallery.html](references/badcase-gallery.html) is a human-readable visual companion, not an execution dependency.

Match the depth of checking to the scope of the change. A local change checks the rules directly relevant to it, the affected paths, and the key regressions; a full design or review widens the coverage. You need not list every rule that does not apply, and a tool being available does not make an unrelated check mandatory.

When reviewing rather than modifying, tie each finding to a rule, the user task it breaks, and where you observed it in the render or the code.

**Done when:** the rules relevant to this change have been considered, and the depth of checking matches its scope.

### 4. Look at the real result, then hand it over

Where the environment allows, open the rendered result at the sizes it will ship at, and operate the main path, the way back, failure recovery, and keyboard focus using the primary input method. A successful build, a passed code review, or your own claim of completion is not a substitute. Many rules — visible focus, real capabilities, layout stability, motion — can only be judged against the rendered result, so repeat steps 3 and 4 while you can.

For changes that introduce or reshape a primary user flow (forms, multi-step tasks, or state-saving actions), run a **blind walkthrough** when an isolated browser-capable subagent is available: pass only the live URL, target viewport, test credentials, and safety boundaries — never source code, task briefs, expected click paths, or design rationales. Have the reviewer state in one sentence what the page is for, pick one primary task from visible cues, log each step (`saw → why acted → what happened`), and report at most 3 task-critical issues marked as **blocked**, **wrong turn**, or **hesitation** (separating observed facts, likely cause, and desired outcome; no aesthetic scoring or claims about real-user metrics). Skip this for minor visual tweaks or static surfaces; if isolated review is unavailable, operate the flow yourself and note that no blind walkthrough was run.

Where you cannot render or operate it, say so plainly instead of claiming you did. Then hand the result to the user for acceptance: final judgment of whether the interface works belongs to them, not to you.

**Done when:** the delivery note says what changed, what you actually checked, what you could not check, and what the user should verify for themselves.

## Understandable

**Let information relationships decide the layout.** When the task is comparing the same attribute across items, the key attributes must be easy to find, align, and compare without forcing the user to memorize values while switching between objects. A table is one suitable pattern, not the only one: aligned lists, a dedicated comparison view, or summary-and-detail can work, as long as the compared objects and the way back are preserved. When browsing independent objects, each must be recognizable on its own. Build hierarchy with titles, alignment, spacing, weight, and necessary dividers — organize the information first, then choose containers and decoration. Every persistent region earns its place by helping recognition, comparison, action, or judgment.

**Choose controls that fit the data and the action.** Identify what the data or task actually is before picking a control, and let the control's shape match the shape of the decision: a comparison, a choice among options, or an action each call for a different control. With a component library, find the control designed for this purpose; without one, reason about what fits rather than defaulting to buttons for everything.

**Make text serve the current decision.** Describe objects and actions in the target user's vocabulary; button labels predict their result. Helper text does not repeat what the control already says. Units, input constraints, business definitions, risks, and recovery information stay where they are needed. Information required for the task must never be available only on hover.

**Keep states distinguishable.** Selected, unselected, disabled, pending, success, and failure must be tellable apart, and never by color alone. Similar elements stay consistent across all states: icon visual weight, focus styling, scrollbars, and data placement included.

**Keep priorities clear.** The main content and the key actions carry the visual weight. Reveal detailed configuration only when it is needed, so the ordinary path stays simple.

## Does what it says

**Implied scope equals real scope.** Mark out what is clickable, selectable, expandable, and draggable before designing hover, pressed, and focus feedback. Static groupings use typography for hierarchy, never hover or shadows that pretend to be interactive. Keyboard focus is always visible.

**Receipts state only what happened.** For each object, reconcile the triggered action, the pending state, the final result, and the feedback text. Queued, submitted, processing, and completed stay distinguishable. When the cause is unknown, stay neutral rather than guessing. For irreversible actions, make the impact and the scope of confirmation clear.

**Concurrent feedback does not swallow itself.** Follow the project's feedback mechanism and choose stacking, queuing, merging, or a reviewable record per task. Stage updates of one task may update the original message. Important errors and recoverable actions keep enough opportunity to be handled.

**Display does not change the meaning of input.** When displaying user input or external content, define the raw input, the rendered form, the copied output, and any executable preview separately. Escape, sanitize, or sandbox untrusted content as needed; safety conclusions come from verifying the implementation, never from screenshots or claims.

**Promised capabilities actually exist.** Retry, undo, cancel, and recovery controls must work. Async operations show only stages and progress that are really known; an unknown percentage stays unknown. Generated candidates, sample data, and demos never imply a guarantee of fact. When a result needs verification, connect the conclusion to its evidence, location, or context so the user can check it and act on it.

## Fits

**Arrange priorities for the real container.** Sidebars and embedded regions are designed for their own width. Narrow containers can turn side-by-side regions into sequential views, or summary and detail; keep the current location and the way back. Check sizing in both directions: whether short content wastes space, and whether long content stays recognizable.

**Keep flows continuous and recoverable.** The same kind of action uses the same entry point and control logic. Moving from list to detail, or from selection to configuration and back, preserves valuable selections, filters, scroll positions, and unsubmitted input. The user can find the next step, the way back, and the way out.

**Keep layout and focus stable.** Test typical long content, empty states, errors, expansion, and switching for occlusion, layout jumps, and scroll ownership. Professional canvases and long tables may scroll locally, but focus and primary actions stay reachable. After navigation, on first open, on repeated toggling, and on rapid switching, positions and anchors do not drift without cause.

**Use motion to explain change.** Motion explains state, space, or object relationships, and never delays the user's next action; controls of the same role follow consistent motion rules. Respect reduced-motion preferences, and keep content and state complete with animation off. Primary actions are never blocked by decorative playback.

**Accessibility requirements.** Use real semantic controls; associate labels with form fields; give icon-only buttons accessible names; keep text contrast at or above 4.5:1 for body text and 3:1 for large text, and keep the non-text visual information needed to identify controls and states at or above 3:1 — this does not extend to decorative borders or inactive components; make every function operable by keyboard; make state changes perceivable to assistive technology. Run the accessibility checks that are relevant to this change when the environment offers them. When you cannot verify an item, state the scope of what was checked.
