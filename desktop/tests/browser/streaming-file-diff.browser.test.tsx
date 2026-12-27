import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GitDiffPages } from "@codexly/ui/core/git-diff-pages";
import { PatchDiffViewer as SharedPatchDiffViewer } from "@codexly/ui/agent/patch-diff-viewer";
import { getHighlighterIfLoaded } from "@pierre/diffs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { ConversationDisplaySwitch } from "@codexly/ui/core/conversation-display-preferences";
import { createTaskStore as createWebStore } from "../../../apps/web/src/features/conversation/runtime/task-store.js";
import { TaskStoreTimeline as WebTimeline } from "../../../apps/web/src/features/workbench/components/task-timeline-store.js";
import { conversationDisplayPreferences as webPreferences } from "../../../apps/web/src/features/settings/conversation-display-preferences.js";
import { createTaskStore as createDesktopStore } from "../../src/features/conversation/runtime/task-store.js";
import { TaskStoreTimeline as DesktopTimeline } from "../../src/features/workbench/components/task-timeline-store.js";
import { conversationDisplayPreferences as desktopPreferences } from "../../src/features/settings/conversation-display-preferences.js";
import { i18n } from "../../src/i18n/i18n.js";
import { FileDiffPanel as WebFileDiffPanel } from "../../../apps/web/src/features/diff/file-diff-panel.js";
import { FileDiffPanel as DesktopFileDiffPanel } from "../../src/features/diff/file-diff-panel.js";
import "../../src/shared/styles/globals.css";

const time = "2026-11-05T00:00:00Z";
const diff = "diff --git /repo/profile.js /repo/profile.js\n--- /repo/profile.js\n+++ /repo/profile.js\n@@ -19 +19 @@\n-oldValue\n+newValue\n@@ -91 +91 @@\n-oldTail\n+newTail";
const change = { path: "/Users/bryanhu/Develop/person/FeedFuse/src/features/reader/components/src/profile.js", kind: "update" as const, diff, stats: { additions: 1, removals: 1 } };
const file = { id: "file", type: "file_change" as const, status: "running" as const, changes: [change] };
function response(status: "running" | "completed" | "interrupted" | "failed" = "running", changes = file.changes) {
  const completed = status !== "running";
  return { checkpoint: { sessionId: "session", sequence: 0 }, snapshot: {
    id: "task", projectId: "project", title: "Task", pinned: false, status: completed ? "completed" as const : "running" as const,
    updatedAt: time, pendingRequests: [], turnsNextCursor: null, contextUsage: null, goal: null, plan: null,
    settings: { approvalPolicy: "on-request" as const, approvalsReviewer: "user" as const, model: "model", reasoningEffort: "high" as const, sandboxMode: "workspace-write" as const },
    turns: [{ id: "turn", status, startedAt: time, completedAt: completed ? time : null, error: null,
      items: [{ id: "user", type: "message" as const, role: "user" as const, text: "修改文件" }, { id: "acp:tool:edit", type: "tool" as const, name: "Editing files", status: "completed" as const }, { ...file, changes, status: completed ? "completed" as const : "running" as const }] },
      ...(status === "interrupted" || status === "failed" ? [{ id: "next", status: "completed" as const, startedAt: time, completedAt: time, error: null,
        items: [{ id: "followup", type: "message" as const, role: "user" as const, text: "继续" }] }] : [])],
  } };
}
const actions = { onOpenFileDiff: vi.fn(), onOpenSourceFile: vi.fn(), onReviewFileChanges: vi.fn(), onResolvePendingRequest: async () => undefined };
const platforms = [
  { name: "web", preferences: webPreferences, create(initial = response()) { const store = createWebStore({ projectId: "project", taskId: "task" }, initial); return { store, element: <WebTimeline connected store={store} {...actions} /> }; } },
  { name: "desktop", preferences: desktopPreferences, create(initial = response()) { const store = createDesktopStore({ projectId: "project", taskId: "task" }, initial); return { store, element: <DesktopTimeline connected store={store} {...actions} /> }; } },
];
afterEach(() => { delete document.documentElement.dataset.theme; webPreferences.set("independentFileDiffs", false); desktopPreferences.set("independentFileDiffs", false); });
it("完整差异预览保留默认的分隔行密度", async () => {
  await using screen = await render(<SharedPatchDiffViewer path="profile.js" patch={diff} preloadLanguage />);
  const root = () => document.querySelector('.file-diff-renderer')?.shadowRoot;
  await expect.poll(() => root()?.querySelectorAll('[data-separator="line-info-basic"]').length ?? 0, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
  expect(root()!.querySelector('[data-separator="line-info-basic"]')!.getBoundingClientRect().height).toBe(32);
  expect(parseFloat(getComputedStyle(root()!.querySelector('[data-code]')!).paddingTop)).toBeGreaterThan(0);
  await screen.unmount();
});
it("最后一份差异关闭一分钟后回收共享高亮器，重新打开仍能显示补丁", async () => {
  const preview = <SharedPatchDiffViewer path="profile.js" patch={diff} preloadLanguage />;
  const content = () => document.querySelector(".file-diff-renderer")?.shadowRoot?.textContent ?? "";
  await using screen = await render(<>{preview}<SharedPatchDiffViewer path="profile.js" patch={diff} /></>);
  await expect.poll(content, { timeout: 10000 }).toContain("newValue");
  const highlighter = getHighlighterIfLoaded();
  expect(highlighter).toBeDefined();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
  try {
    await screen.rerender(<>{preview}</>);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getHighlighterIfLoaded()).toBe(highlighter);
    await screen.rerender(<></>);
    await vi.advanceTimersByTimeAsync(30_000);
    await screen.rerender(<>{preview}</>);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getHighlighterIfLoaded()).toBe(highlighter);
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getHighlighterIfLoaded()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  await using reopened = await render(preview);
  await expect.poll(content, { timeout: 10000 }).toContain("newValue");
  await reopened.unmount();
});
it("分页切换到暂存区和返回时，标题标明当前补丁来源", async () => {
  const client = new QueryClient();
  const read = async (cursor: string) => cursor === "0"
    ? { diff: "+worktree", staged: false, nextCursor: "staged/0" }
    : { diff: "+index", staged: true };
  try {
    await using screen = await render(<QueryClientProvider client={client}>
      <GitDiffPages path="large.ts" language="zh-CN" read={read} />
    </QueryClientProvider>);
    await screen.getByRole("button", { name: "分页查看完整差异" }).click();
    const heading = page.getByRole("heading");
    await expect.element(heading).toHaveTextContent("未暂存 · large.ts");
    await page.getByRole("button", { name: "下一页" }).click();
    await expect.element(heading).toHaveTextContent(/^已暂存 · large.ts$/);
    await expect.element(page.getByText("+index")).toBeVisible();
    await page.getByRole("button", { name: "上一页" }).click();
    await expect.element(heading).toHaveTextContent("未暂存 · large.ts");
  } finally {
    client.clear();
  }
});

it("连续切换大型差异复用高亮线程，关闭后空闲五秒释放", async () => {
  const large = (text: string) => "--- /dev/null\n+++ b/profile.js\n@@ -0,0 +1,201 @@\n" + ("+const " + text + " = 1;\n").repeat(201);
  const stopped = vi.spyOn(Worker.prototype, "terminate");
  const current = () => document.querySelector(".file-diff-renderer")?.shadowRoot;
  try {
    await using screen = await render(<SharedPatchDiffViewer path="profile.js" patch={large("first")} />);
    await expect.poll(() => current()?.querySelector("pre [style*='--diffs-token']")?.textContent, { timeout: 10000 }).toBe("const");
    await screen.rerender(<></>);
    await screen.rerender(<SharedPatchDiffViewer path="profile.js" patch={large("second")} />);
    await expect.poll(() => current()?.querySelector("pre")?.textContent).toContain("second");
    expect(stopped).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    stopped.mockRestore();
  }
});

for (const platform of platforms) describe(`${platform.name} 文件差异`, () => {
  it("项目审阅独立显示工作区和暂存区，即使改动互相抵消", async () => {
    const patch = (before: string, after: string) =>
      `diff --git a/view.ts b/view.ts\n--- a/view.ts\n+++ b/view.ts\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
    const reviewed = { ...change, path: "view.ts", diff: patch("index", "original"), stagedDiff: patch("original", "index") };
    const Panel = platform.name === "web" ? WebFileDiffPanel : DesktopFileDiffPanel;
    await using screen = await render(<TooltipProvider><Panel change={reviewed} /></TooltipProvider>);
    const content = () => Array.from(document.querySelectorAll(".file-diff-renderer"), (node) => node.shadowRoot?.querySelector("pre")?.textContent);
    await expect.poll(content, { timeout: 10000 }).toEqual([expect.stringMatching(/index.*original/s), expect.stringMatching(/original.*index/s)]);
    expect(Array.from(document.querySelectorAll("h3"), (node) => node.textContent))
      .toEqual([expect.stringMatching(/^(未暂存|Unstaged)$/), expect.stringMatching(/^(已暂存|Staged)$/)]);
    await screen.unmount();
  });

  it("行内只渲染前 200 行，打开完整文件差异仍包含尾部", async () => {
    platform.preferences.set("independentFileDiffs", true);
    const additions = Array.from({ length: 250 }, (_, i) => "+const value" + String(i) + " = 1;").join("\n");
    const large = { ...change, diff: `--- /dev/null\n+++ b/profile.js\n@@ -0,0 +1,250 @@\n${additions}\n` };
    const { element } = platform.create(response("running", [large]));
    await using screen = await render(<TooltipProvider><div style={{ height: 600 }}>{element}</div></TooltipProvider>);
    const text = () => document.querySelector(".file-diff-renderer")?.shadowRoot?.querySelector("pre")?.textContent ?? "";
    await expect.poll(text, { timeout: 10000 }).toContain("value199");
    expect(text()).not.toContain("value249");
    document.querySelector<HTMLButtonElement>(".agent-file-diff-open")!.click();
    expect(actions.onOpenFileDiff).toHaveBeenCalledWith(expect.objectContaining({ diff: large.diff }));
    const Panel = platform.name === "web" ? WebFileDiffPanel : DesktopFileDiffPanel;
    await screen.rerender(<TooltipProvider><Panel change={large} /></TooltipProvider>);
    await expect.poll(text, { timeout: 10000 }).toContain("value249");
    // 先显示完整正文，后台高亮完成后仍能看到最后一行。
    await expect.poll(() => document.querySelector(".file-diff-renderer")?.shadowRoot
      ?.querySelector("pre [style*='--diffs-token']")?.textContent, { timeout: 10000 }).toBe("const");
    expect(text()).toContain("value249");
    await screen.unmount();
  });

  it("空操作隐藏文件卡片，随后完整补丁正常预览且空标签有提示", async () => {
    await i18n.changeLanguage("zh-CN");
    platform.preferences.set("independentFileDiffs", true);
    const { store, element } = platform.create();
    // 复现真实 Codex 空更新：Web 保留空串，桌面规范化后只有文件头。
    const emptyChange = { ...change, diff: platform.name === "web" ? "" : "--- a/profile.js\n+++ b/profile.js\n", stats: { additions: 0, removals: 0 } };
    const base = { version: 2 as const, provider: "codex", sessionId: "session", taskId: "task", turnId: "turn", timestamp: time };
    store.getState().applyEvents([{ ...base, sequence: 1, type: "item.completed", itemId: "file", payload: { item: { ...file, status: "completed", changes: [emptyChange] } } }]);
    // 工作台提供固定的可滚动视口，阅读留白不能参与视口自身的高度计算。
    await using screen = await render(<TooltipProvider><div style={{ height: 600 }}>{element}</div></TooltipProvider>);
    await expect.element(screen.getByText("修改文件", { exact: true })).toBeVisible();
    expect(document.querySelector('[data-file-diff-card]')).toBeNull();
    expect(document.querySelector('.file-diff-renderer')).toBeNull();
    store.getState().applyEvents([{ ...base, sequence: 2, type: "item.completed", itemId: "file", payload: { item: { ...file, status: "completed" } } }]);
    await expect.poll(() => document.querySelector("[data-file-diff-card]")).not.toBeNull();
    await expect.poll(() => document.querySelector('.file-diff-renderer')?.shadowRoot?.textContent ?? '', { timeout: 10000 }).toContain('newValue');
    await screen.unmount();
    // 卡片的“打开文件差异”复用此面板；核对标签页不会留下空白或再报解析失败。
    const panel = platform.name === "web" ? <WebFileDiffPanel change={emptyChange} /> : <DesktopFileDiffPanel change={emptyChange} />;
    await using preview = await render(<TooltipProvider><div style={{ height: 600 }}>{panel}</div></TooltipProvider>);
    await expect.element(preview.getByText("本次操作没有文本差异", { exact: true })).toBeVisible();
    expect(document.querySelector('.file-diff-renderer')).toBeNull();
    await preview.unmount();
  });

  it("向下滚动到尾部后，继续跟随批量到达的文件差异", async () => {
    platform.preferences.set("independentFileDiffs", true);
    const { store, element } = platform.create();
    await using screen = await render(<TooltipProvider><div style={{ height: 360 }}>{element}</div></TooltipProvider>);
    const viewport = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!;
    const bottomGap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    const ready = () => document.querySelector('.file-diff-renderer')?.shadowRoot?.textContent ?? '';
    await expect.poll(ready, { timeout: 10000 }).toContain('newValue');
    await expect.poll(bottomGap).toBeLessThan(2);
    // 已贴底时的向下惯性滚动没有 scroll 事件，下一批卡片仍应留在跟随状态。
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 150, bubbles: true }));
    const changes = Array.from({ length: 12 }, (_, index) => ({
      path: `/repo/created-${index}.js`,
      kind: "create" as const,
      stats: { additions: 1, removals: 0 },
      diff: `--- /repo/created-${index}.js\n+++ /repo/created-${index}.js\n@@ -1,0 +1,1 @@\n\n+const preview${index} = true;`,
    }));
    store.getState().applyEvents([{
      version: 2, provider: "codex", sessionId: "session", taskId: "task", turnId: "turn",
      timestamp: time, sequence: 1, type: "file_change.updated", itemId: "file",
      payload: { changes, originalByteLength: 2048, truncated: false },
    }]);
    await expect.poll(() => document.querySelectorAll("[data-file-diff-card]")).toHaveLength(12);
    await expect.poll(bottomGap).toBeLessThan(2);
    await expect.poll(
      () => document.querySelector('[data-file-diff-card]:last-child .file-diff-renderer')?.shadowRoot?.textContent ?? '',
      { timeout: 10000 },
    ).toContain("preview11");
    expect(bottomGap()).toBeLessThan(2);
    // 同一个回合也可能连续改很多文件，首屏应只加载靠近视口的差异正文。
    const previews = () => document.querySelectorAll("[data-file-diff-card] .file-diff-renderer");
    await expect.poll(() => previews().length).toBeLessThan(changes.length);
    await expect.poll(() => document.querySelector("[data-file-diff-card]:first-child .file-diff-renderer")).toBeNull();
    await expect.poll(() => viewport.hasAttribute("data-autoscrolling")).toBe(false);
    // 拖动滚动条时，当前文件上方的占位会换成较短的真实补丁。
    const scrollTo = (top: number) => {
      viewport.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      viewport.scrollTop = top;
    };
    const middle = document.querySelectorAll<HTMLElement>("[data-file-diff-card]")[5]!;
    scrollTo(viewport.scrollTop + middle.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
    await expect.poll(() => middle.querySelector(".file-diff-renderer")?.shadowRoot?.textContent ?? "").toContain("preview5");
    await expect.poll(() => Math.abs(middle.getBoundingClientRect().top - viewport.getBoundingClientRect().top)).toBeLessThan(2);
    scrollTo(0);
    await expect.poll(ready, { timeout: 10000 }).toContain("preview0");
    await expect.poll(() => document.querySelector("[data-file-diff-card]:last-child .file-diff-renderer")).toBeNull();
    expect(viewport.scrollTop).toBeLessThan(2);
    scrollTo(viewport.scrollHeight);
    await expect.poll(() => document.querySelector('[data-file-diff-card]:last-child .file-diff-renderer')?.shadowRoot?.textContent ?? "").toContain("preview11");
    await expect.poll(bottomGap).toBeLessThan(2);
    await screen.unmount();
  });

  it.each(["completed", "interrupted", "failed"] as const)("历史回合 %s 默认收起，展开过程后恢复差异", async (status) => {
    await i18n.changeLanguage("zh-CN");
    platform.preferences.set("independentFileDiffs", true);
    const { element } = platform.create(response(status));
    await using screen = await render(<TooltipProvider><div style={{ height: 600 }}>{element}</div></TooltipProvider>);
    expect(document.querySelector('[data-file-diff-card]')).toBeNull();
    await screen.getByRole('button', { name: '展开执行过程', exact: true }).click();
    await expect.poll(() => document.querySelector('[data-file-diff-card]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("Editing files");
    await expect.poll(() => document.querySelector('.file-diff-renderer')?.shadowRoot?.textContent ?? '', { timeout: 10000 }).toContain('newValue');
    await screen.getByRole('button', { name: '收起执行过程', exact: true }).click();
    await expect.poll(() => document.querySelector('[data-file-diff-card]')).toBeNull();
    expect(document.body.textContent?.includes("继续")).toBe(status !== "completed");
    await screen.unmount();
  });
  it.each([{ width: 360, theme: "light" }, { width: 1280, theme: "light" }, { width: 360, theme: "dark" }, { width: 1280, theme: "dark" }])("$width px $theme 开关即时生效、差异独立、流式更新且完成后折叠到过程", async ({ width, theme }) => {
    platform.preferences.set("independentFileDiffs", false);
    document.documentElement.dataset.theme = theme;
    await i18n.changeLanguage("zh-CN");
    await page.viewport(width, 900);
    const { store, element } = platform.create();
    await using screen = await render(<TooltipProvider><ConversationDisplaySwitch store={platform.preferences} preference="independentFileDiffs" label="独立显示文件差异" /><div style={{ width: "100%", height: 600 }}>{element}</div></TooltipProvider>);
    expect(document.querySelector('[data-file-diff-card]')).toBeNull();
    await screen.getByRole("switch", { name: "独立显示文件差异" }).click();
    const card = () => document.querySelector<HTMLElement>('[data-file-diff-card]');
    await expect.poll(() => card()?.textContent).toContain("profile.js");
    expect(document.body.textContent).not.toContain("Editing files");
    expect(card()?.closest('[data-operation-group]')).toBeNull();
    // 读取最终 CSS，防止使用未定义的语义类导致圆角和边框退化成浏览器默认值。
    const cardStyle = getComputedStyle(card()!);
    expect(parseFloat(cardStyle.borderTopLeftRadius)).toBeGreaterThanOrEqual(6);
    expect(cardStyle.borderTopColor).not.toBe(cardStyle.color);
    expect(card()!.querySelector('[data-file-diff-name]')?.textContent).toBe('profile.js');
    await expect.poll(() => card()?.querySelector('.file-diff-renderer')?.shadowRoot?.textContent ?? '', { timeout: 10000 }).toContain('newValue');
    expect(getComputedStyle(card()!.querySelector('.file-diff-renderer')!).colorScheme).toBe(theme);
    // 多段补丁的首个与中间未修改行都采用紧凑行高，且正文顶端没有额外留白。
    const shadow = card()!.querySelector('.file-diff-renderer')!.shadowRoot!;
    const separators = [...shadow.querySelectorAll<HTMLElement>('[data-separator="line-info-basic"]')];
    expect(separators.length).toBeGreaterThanOrEqual(2);
    for (const separator of separators) expect(separator.getBoundingClientRect().height).toBeLessThanOrEqual(20);
    const code = shadow.querySelector<HTMLElement>('[data-code]')!;
    expect(getComputedStyle(code).paddingTop).toBe('0px');
    if (width === 360) await page.screenshot({ path: `../../test-results/diff-hunk-${platform.name}-${theme}.png` });
    expect(separators[0]!.getBoundingClientRect().top - card()!.querySelector('[data-file-diff-content]')!.getBoundingClientRect().top).toBeLessThanOrEqual(1);

    const base = { version: 2 as const, provider: "codex", sessionId: "session", taskId: "task", turnId: "turn", timestamp: time };
    const changes = [
      { ...change, diff: "@@\n-oldValue\n+previewValue\n" },
      { ...change, path: "second.js", diff: "@@ export function second()\n-before\n+secondPreview\n*** End of File\n" },
    ];
    // Codex 推送的是整条文件操作当前的预览，单个事件可以带来多个独立卡片。
    store.getState().applyEvents([{ ...base, sequence: 1, type: "file_change.updated", itemId: "file", payload: { changes, originalByteLength: 100, truncated: false } }]);
    await expect.poll(() => document.querySelectorAll('[data-file-diff-card]').length).toBe(2);
    const previewContents = () => [...document.querySelectorAll('[data-file-diff-card] .file-diff-renderer')].map(renderer => renderer.shadowRoot?.textContent).join("\n");
    await expect.poll(previewContents, { timeout: 10000 }).toContain("previewValue");
    await expect.poll(previewContents, { timeout: 10000 }).toContain("secondPreview");

    const largeDiff = "@@ -1 +1,151 @@\n-oldValue\n+latestValue\n" + Array.from({ length: 150 }, (_, i) => `+const value${i} = ${i};`).join("\n");
    // 真实单条文件事件只更新卡片正文；随后回合完成仍保留同一个文件模块。
    store.getState().applyEvents([{ ...base, sequence: 2, type: "item.completed", itemId: "file", payload: { item: { ...file, status: "completed", changes: [{ ...change, diff: largeDiff, stats: { additions: 151, removals: 1 } }] } } }]);
    await expect.poll(() => card()?.querySelector('.file-diff-renderer')?.shadowRoot?.textContent ?? '', { timeout: 10000 }).toContain('latestValue');
    const content = () => card()?.querySelector<HTMLElement>('[data-file-diff-content]');
    await expect.poll(() => content()?.scrollHeight ?? 0).toBeGreaterThan(320);
    expect(content()!.getBoundingClientRect().height).toBeLessThanOrEqual(160);
    expect(card()!.getBoundingClientRect().height).toBeLessThan(230);
    content()!.scrollTop = 200;
    expect(content()!.scrollTop).toBeGreaterThan(0);
    store.getState().applyEvents([{ ...base, sequence: 3, type: "turn.completed", payload: { turn: { id: "turn", status: "completed", startedAt: time, completedAt: time, error: null, items: [] } } }]);
    await expect.poll(card).toBeNull();
    await screen.getByRole('button', { name: '展开执行过程', exact: true }).click();
    await expect.poll(() => card()?.textContent).toContain('已应用');
    expect(document.querySelectorAll('[data-file-diff-card]')).toHaveLength(1);
    await page.screenshot({ path: `../../test-results/diff-polish-${platform.name}-${theme}-${width}.png` });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const trigger = screen.getByRole('button', { name: /src\/profile.js/u });
    await trigger.click();
    expect(card()?.querySelector('[data-file-diff-content]')).toBeNull();
    await trigger.click();
    await expect.poll(() => card()?.querySelector('[data-file-diff-content]')).not.toBeNull();
    await screen.getByRole('button', { name: '打开文件差异', exact: true }).click();
    expect(actions.onOpenFileDiff).toHaveBeenCalled();
    await screen.getByRole("switch", { name: "独立显示文件差异" }).click();
    await expect.poll(card).toBeNull();
    await expect.element(screen.getByText('已编辑 1 个文件', { exact: true })).toBeVisible();
    await screen.unmount();
  });
});
