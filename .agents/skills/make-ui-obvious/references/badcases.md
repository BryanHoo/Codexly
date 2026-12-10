# Make UI Obvious: Failure Patterns and Fixes

These are synthetic examples for checking whether an interface actually helps the user complete a task. Judge the user, the container, and the current task before applying any entry. The controls in these examples express structure only; they do not prescribe a component library, palette, or visual style.

For a visual before/after comparison, open [the interactive gallery](badcase-gallery.html) in a browser. The gallery holds a small set of worked examples; this file is the complete index.

Each entry follows the same shape: the failure, the fix, the exceptions that must be preserved, and how to verify the result. Read only the entries relevant to the current problem.

## Understandable

### Nested borders that do not clarify the grouping

**Failure.** A filter panel has an outline, each condition group has another outline, and every condition row has yet another. One group of related conditions produces several rings of borders and stacked padding. Labels and values get squeezed while the actual inputs stop standing out.

**Fix.** Separate condition groups with titles and spacing, and let each condition show its label and control directly. Keep borders only where they mark an input, a selection, an independent action, or a scroll region.

**Exceptions.** Inputs, drop targets, focus, and error states need visible feedback. Borders also help when adjacent regions genuinely carry different tasks.

**Verify.** Inspect each container layer: every border explains what it separates, and borders repeating the same level are merged. Removing an outer frame leaves control scope, grouping, and keyboard focus clear. Check a narrow container for readable labels and values.

### Cards inside cards turning a light setting into heavy editing

**Failure.** A settings drawer opens onto a settings card, which holds a property card, which opens a dropdown card. The user only wants to choose a display mode but must understand several regions that each look independently closable.

**Fix.** Let one light setting happen in one clear region. Direct choices sit in rows; a few secondary options can go one menu level deeper. Genuinely complex configuration uses a full editing area with a clear way back or done.

**Exceptions.** Independent objects, comparable options, and selectable items can stay cards. Menu levels can express real categorization. Complex tasks can use drawers; the container must match the weight of the task.

**Verify.** The user can say what is being edited, where the change applies, and how to finish or exit. No card exists only to wrap existing content. Closing a menu leaves edit context and unsaved input handling explicit.

### Excessive hints compensating for unclear controls

**Failure.** The top of the page teaches the user to select an item, the selection area explains how to click, and the save button adds "click to save." These hints occupy the main line of sight while the format rules that actually affect input are buried among them.

**Fix.** Make names, placement, selection state, and button actions understandable first. Delete hints that restate control behavior; keep information that changes input, judgment, or outcome. Move longer background explanation behind on-demand disclosure.

**Exceptions.** First-time unfamiliar concepts, critical formats, business definitions, risk warnings, permission notes, and failure recovery may still need text. Fewer hints must not mean hiding these.

**Verify.** Every persistent hint answers a question tied to the current task. After removing repeated teaching, the user still finds the entry point, knows the input requirements, and understands the result. Necessary definitions and error feedback appear where needed.

### Identical warning states on every result

**Failure.** Every item in a collection carries the same loud "needs attention" badge. Clear results, conflicting results, and results missing input all look alike, so the user must re-check everything from scratch.

**Fix.** Use states to direct attention. Highlight items that genuinely need a decision or a fix, with the reason and the available action. Keep usable results quiet while allowing their evidence to be inspected.

**Exceptions.** Some high-risk tasks genuinely require reviewing every item. Auto-adoption, ordering, and confirmation rules are decided by the task, never silently by visual style.

**Verify.** From the collection overview alone, the user knows what to handle first. Each state maps to a distinct handling need, expressed in text or icon, not color alone.

### Too many buttons with states and actions looking alike

**Failure.** Every row ends with an equally loud row of buttons, several entering the same flow. Read-only labels are shaped like buttons, and some entries do nothing when clicked.

**Fix.** Present the most used actions for the current state, and separate actions from read-only information. Merge duplicate entries and move low-frequency actions to a discoverable secondary place. Give unavailable actions appropriate feedback; never dress an unimplemented entry as usable.

**Exceptions.** Editing tools, bulk-action bars, and professional workbenches may need many parallel actions. Button count alone decides nothing; discoverability and task efficiency matter equally.

**Verify.** Every entry's label predicts its behavior. Adjacent actions have no meaningless duplication; the primary action is discoverable, keyboard-operable, and produces a clear result.

### Internal implementation terms becoming the user's vocabulary

**Failure.** The interface shows storage fields, internal processing stages, or migration notes. An error reports only an internal state, leaving the user unsure what happened to their content or how to continue.

**Fix.** Describe objects and actions in the target user's concepts. Error messages state the impact first, then offer workable recovery steps. Diagnostic detail belongs behind a suitable details entry.

**Exceptions.** Developer tools, diagnostic panels, and expert technical tasks can show precise identifiers. Translating vocabulary must preserve the exact meaning the target user needs.

**Verify.** Someone uninvolved in the implementation understands the key names. On failure, the user can tell whether completed work is preserved and what to do next.

### Unavailable items interrupting an execution-time choice

**Failure.** The user wants to pick a runnable option, but the menu interleaves disabled items with normal ones, and the states are hard to tell apart.

**Fix.** Group available and unavailable items clearly for the current task, moving unavailable ones later as needed. Keep the reason and the recovery path. Preserve predictable ordering within groups.

**Exceptions.** Management pages may prioritize disabled items. Where an existing fixed order has value, use grouping or filtering instead of mechanically reordering.

**Verify.** Search, all-unavailable, state changes, and keyboard navigation all keep the current item trackable. Management mode may use a different order.

### Chrome, repeated summaries, and metadata crowding out the content

**Failure.** A title block, statistics, repeated navigation, and several empty panels fill the first screen. The summary region repeats child content in full, and the selected object is visible only in a small area below.

**Fix.** Give space to current content and actions first. Summaries express the whole; details show the specific object. Merge regions with no independent purpose or disclose them on demand. Navigation the host already provides is not duplicated inside.

**Exceptions.** Information that helps locate, compare, track, recover, or understand permissions is worth keeping. The value of versions, statistics, and sources is judged per task.

**Verify.** Every persistent block explains how it helps the current action or judgment. Opening a detail shows the selected object and its primary actions directly, without whole parent-child passages repeating.

## Does what it says

### Conclusions without evidence or progress

**Failure.** An async task shows only an unchanging spinner while running. On completion it shows a conclusion and a confidence badge with no context; opening the reference material restarts from the top, forcing the user to hunt for the basis again.

**Fix.** While waiting, show understandable activity and whatever progress is genuinely known. When a result needs review, connect the conclusion to the relevant fragment, location, or viewable context, and let the user continue, correct, or retry.

**Exceptions.** A system cannot always know its progress; never invent a percentage to fill a bar. Permission or container limits may restrict previews; state the available way to inspect instead.

**Verify.** During the wait, the user can tell the task is still running, and failure is distinct from recoverable states. Results needing review lead directly to their evidence. The interface never implies locating, cancel, or recovery abilities it does not have.

### Success receipts contradicting the object's state

**Failure.** The user disables an optional capability, and the page first shows "disabled successfully," then pops "ready to use." The receipt and the real state disagree.

**Fix.** Produce feedback per object and per action, distinguishing pending from done. Remove duplicate callbacks and unrelated generic success text. Only the location responsible for an action emits its feedback.

**Exceptions.** When the final result is unknown, express waiting or unknown. A queue may borrow the look of a message, but must not imply delivery.

**Verify.** Enable, disable, failure, repeated triggers, and late responses all produce text consistent with the actual result. No single action yields contradictory receipts.

### Consecutive feedback overwriting itself

**Failure.** Two independent actions finish in sequence, and the second receipt occupies the first's place. The user can no longer tell what happened to the first action.

**Fix.** Follow the project's feedback mechanism and choose stacking, queuing, merging, or a persistent record per task. Stage updates of one task may reuse a single message.

**Exceptions.** Repeated content can be deduplicated or summarized. Not every success needs a new notification; toasts are not required to stack universally.

**Verify.** Two independent successes interleaved with a failure stay distinguishable and handleable, and the interface is not flooded by unbounded notifications.

### Static containers pretending to be clickable

**Failure.** An entire search-and-filter shell lifts with a shadow on hover, but only the buttons inside actually respond. The hover implies an operable whole that does not exist.

**Fix.** Put state feedback on the elements that genuinely respond. Express static groupings with titles, spacing, and dividers instead of hover elevation.

**Exceptions.** A row that is genuinely clickable may have row-level hover. Hover for reading position or chart correlation is also valid when its purpose is clear.

**Verify.** Hover over the row, the empty areas, and the child buttons: the styled scope matches the actual hit scope. Keyboard focus stays visible.

### Display quietly changing the meaning of input

**Failure.** A user sends a note containing markup, and the bubble renders it as a heading; HTML tags vanish; the copied text differs from what the user expects. The display has silently altered the input.

**Fix.** Define display and copy rules per message role and content trust level. Controlled rich text and sandboxed previews each have explicit boundaries.

**Exceptions.** An explicit rich-text editing context may render user formatting. Display and copy must match the product's stated contract; execution safety is verified in the implementation, not assumed from a screenshot.

**Verify.** A set of plain text, Markdown, HTML, and code samples all behave according to the product contract. Security conclusions rest on implementation checks.

### Chrome getting selected or dragged as an image

**Failure.** Select-all paints the navigation, placeholders, and decorative icons blue; dragging the logo produces a native image ghost. The interface shell responds to operations meant for content.

**Fix.** Define selection and drag behavior per region. Suppress accidental operations on the shell while keeping text, fields, and genuine drag objects usable. Disable unintended native dragging on non-content icons and decorative images.

**Exceptions.** Asset libraries, sortable lists, and editing canvases may actively use drag-and-drop. Text with copy value, such as link names, is judged per task.

**Verify.** Select-all, copy, image drag, and intentional drag-and-drop each behave predictably. Never fix this by disabling selection globally.

## Fits

### Desktop columns crammed into a narrow container

**Failure.** Navigation, collection list, preview, and detail all shrink into a sidebar. Each column shows only fragments, primary buttons are pushed away, and ordinary operations require horizontal scrolling.

**Fix.** Reorganize the task for the available width. A narrow container prioritizes current primary content; list and detail can switch back and forth. Keep the selection, filters, and scroll position, and provide a clear way back. Tasks needing more space can move to a suitable view.

**Exceptions.** Comparing objects, dense data, or professional canvases may need parallel regions and local horizontal scrolling. Whether to keep columns depends on the task and the space.

**Verify.** At the real host width, complete select, edit, back, and the primary action. No ordinary task requires hunting for an occluded button; context survives the layout switch.

### Desktop tasks depending on touch gestures

**Failure.** Refreshing a desktop collection is hidden inside a pull-down gesture, leaving mouse users without a stable entry point.

**Fix.** Provide a refresh entry and loading feedback that match host conventions. Keep the gesture where touch scenarios genuinely exist.

**Exceptions.** Touch-enabled desktops and hybrid devices can offer touch interaction; never exclude it by the "PC" label alone.

**Verify.** Refresh completes on the target device using its primary input method. The gesture is one entry among the applicable ones, not the only one.

### Competing motion that blocks interaction

**Failure.** Title, description, icons, and list items appear slowly in sequence while several elements float in loops. After switching an option, the user must wait for decorative animation before continuing.

**Fix.** Use motion to explain state, space, and object relationships. A group of content appears together; ordinary switches stay brisk. Process demos follow a clear order and avoid multiple focal points competing at once.

**Exceptions.** Brand expression, storytelling, and creative work can use stronger motion, matched to the scene and respecting reduced-motion preferences.

**Verify.** Primary actions are never blocked by decorative playback. With motion stopped or disabled, content, hierarchy, and state stay complete. Continuously moving regions have a real purpose.

### Jumping targets and unpredictable scroll ownership

**Failure.** Switching options changes label lengths and shifts the whole form sideways; an error appearing pushes the primary button elsewhere. The page, the list, and the description area each capture the wheel, so the user loses control of browsing position.

**Fix.** Arrange stable spatial relationships for labels, feedback, and content changes. Keep one clear primary scroll region; any necessary local scroll has a recognizable scope. Expand and collapse may change size, but object and action continuity is preserved.

**Exceptions.** Long collections, editing canvases, and fixed toolbars may need independent scrolling. Adapting height to content is valuable; not all sizes must be fixed.

**Verify.** Switching between long and short labels, errors, empty states, and expansion, the user still tracks the same object. Wheel, touch, and keyboard scrolling act on the expected region, and reflow never drops focus.

### Compound inputs with double borders and manual resizing

**Failure.** A shell wraps a heavily bordered textarea, multi-line input requires dragging a corner handle, and the submit button overlaps the text. The input area expresses its boundary twice and pushes sizing work onto the user.

**Fix.** Form one recognizable input region. Text grows within a sensible cap, then switches to clear internal scrolling, with space reserved for actions.

**Exceptions.** Independent fields keep their own semantics. Professional editors may keep manual resizing; auto-grow does not generalize to every textarea.

**Verify.** Check empty, one line, many lines, very long content, minimum window, errors, and keyboard focus. Actions stay reachable and never cover text.

### Icon-only buttons with no accessible name

**Failure.** A row of icon-only buttons (close, settings, delete) has no text and no accessible name. A sighted user recognizes the glyphs, but a screen reader announces only "button," and the user cannot tell what any of them does.

**Fix.** Give every icon-only button an accessible name that matches its action, using `aria-label` or visually hidden text. Keep the visible tooltip and the accessible name consistent.

**Exceptions.** A button whose icon is purely decorative next to a text label takes its name from the label; the icon itself is hidden from assistive technology.

**Verify.** Tab to each button and check what a screen reader announces. Every control has a name that predicts its result; no control is announced as a bare "button."

### Focus lost when a dialog or menu closes

**Failure.** A user opens a dialog, closes it, and the focus drops to the top of the document or disappears entirely. Keyboard and screen-reader users lose their place and must navigate back through the whole page.

**Fix.** On close, return focus to the control that opened the dialog, or to the next logical element if that control is gone. Handle focus while open according to the interaction pattern: a modal dialog traps focus inside itself until closed, while a non-modal dialog or a menu lets focus move in and out without trapping it. Do not apply modal focus-locking to every popup.

**Exceptions.** A dialog that navigates to a new view moves focus to that view's heading instead of back to the trigger. Destructive confirmations may move focus to the affected object.

**Verify.** Open and close the dialog with the keyboard only. Focus lands somewhere predictable every time, never lost or reset to the document start. While a modal dialog is open, focus cannot escape to the page behind it; while a menu or non-modal dialog is open, focus can leave it normally.

## Using these patterns

Apply only the entries relevant to the current problem, and check afterward whether the original task became easier. Cards, gradients, borders, animation, and explanation all have legitimate uses; whether to keep them depends on whether they help the user understand and act.
