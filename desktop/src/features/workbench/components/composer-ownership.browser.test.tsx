import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { expect, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { ProjectTodoProvider } from "@codexly/workbench/views/project-todo-provider";
import { WorkbenchComposer, type WorkbenchComposerHandle, type WorkbenchComposerProps } from "./workbench-composer.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import { i18n } from "@codexly/workbench/i18n";
import { page } from "vitest/browser";
import "../../../shared/styles/globals.css";
import "@codexly/ui/core/workbench.css";
import { savedPromptsStore } from "@codexly/ui/core/saved-prompts-store";
import { SplitPaneContext } from "@codexly/ui/core/split-workspace";
import { TerminalContext } from "../../terminal/components/terminal-context.js";



const capabilities={ provider: "codex", feedback: { upload: false },
        goals: { clear: false, read: false, update: false }, skills: { list: true, use: true },
        tasks: { fork: false, list: true, read: true, start: true },
        turns: { compact: false, interrupt: true, review: false, start: true, steer: true } } as const;

function createComposerProps(
  composerRef: NonNullable<WorkbenchComposerProps["composerRef"]>,
  onCaptureSubmission: NonNullable<WorkbenchComposerProps["onCaptureSubmission"]>,
): WorkbenchComposerProps {
  return {
    capabilities: undefined, client: {} as WorkbenchComposerProps["client"], composerRef,
    fastModeAvailable: true, fastModeDefault: false, followUpBehavior: "queue",
    initialDraft: { content: [{ type: "text", text: "保留未发送草稿" }], attachments: [] },
    models: [{ id: "model", displayName: "Model", description: "", isDefault: true,
      defaultReasoningEffort: "high", supportedReasoningEfforts: [{ id: "high", description: "" }], inputModalities: ["text"] }],
    modelsError: null, modelsPending: false, onCaptureSubmission,
    onSettingsChange: vi.fn(), onFastModeChange: vi.fn(), onOpenProjectPath: vi.fn(),
    onProjectRootChange: vi.fn(), onTaskStarted: vi.fn(), projectId: "temporary",
    projectName: "项目", projectPath: "/work", projectPathOpenDisabled: false,
    projectToolsEnabled: false, projectRoots: [], selectedProjectRootId: "",
    settings: { model: "model", reasoningEffort: "high", approvalPolicy: "on-request", approvalsReviewer: "user", sandboxMode: "workspace-write" },
    skills: [], taskId: "task-a",
  };
}

test.each([640, 960].flatMap((width) => [false, true].flatMap((multiple) =>
  ["light", "dark"].map((theme) => ({ width, multiple, theme }))))
)("输入框阴影清晰可见且保持底栏间距（%o）", async ({ width, multiple, theme }) => {
  await page.viewport(width, 720);
  await i18n.changeLanguage("zh-CN");
  const previousScheme = document.documentElement.style.colorScheme;
  document.documentElement.style.colorScheme = theme;
  const footer = document.createElement("div");
  document.body.append(footer);
  const resizeLoop = vi.fn();
  const reportResizeLoop = (event: ErrorEvent) => {
    if (event.message.includes("ResizeObserver loop")) resizeLoop(event.message);
  };
  window.addEventListener("error", reportResizeLoop);
  const queryClient = new QueryClient();
  const props = createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn(async () => undefined));
  try {
    await using screen = await render(<QueryClientProvider client={queryClient}>
      <TooltipProvider><ProjectTodoProvider>
        <SplitPaneContext value={{ pane: { projectId: "temporary", taskId: "task-a" }, active: true,
          multiple, sidebarOpen: false, toggleSidebar: () => undefined }}>
          <TerminalContext value={{ projectId: "temporary", rootId: undefined, footer,
            toggle: () => undefined, captureFocus: () => undefined }}>
            <div className="document-workspace-chat">
              <WorkbenchComposer {...props} />
            </div>
          </TerminalContext>
        </SplitPaneContext>
      </ProjectTodoProvider></TooltipProvider>
    </QueryClientProvider>);
    if (multiple) await page.getByRole("button", { name: "展开输入框" }).click();
    await expect.element(screen.getByRole("textbox")).toBeInTheDocument();
    const editor = screen.getByRole("textbox").element() as HTMLElement;
    const form = editor.closest("form")!;
    // 展开时 WebKit 会主动聚焦编辑器；失焦后检查普通投影，不能把蓝色焦点环当作阴影。
    form.style.transition = "none";
    editor.blur();
    // 使用真实主题阴影和最近裁剪边界测量，避免只验证 Tailwind 类名。
    const boxShadow = getComputedStyle(form).boxShadow;
    const shadow = boxShadow.match(/(-?\d+(?:\.\d+)?)px/g)!.map(Number.parseFloat);
    // 控件的 2px 轻阴影无法形成输入区层次；需要可见的柔和模糊及双层阴影。
    const visibleLayers = [...boxShadow.matchAll(/rgba\([^)]*,\s*([\d.]+)\)\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px/g)]
      .filter((layer) => Number(layer[1]) >= 0.1);
    expect(visibleLayers.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...visibleLayers.map((layer) => Number(layer[4])))).toBeGreaterThanOrEqual(6);
    const requiredSpace = Math.max(...shadow.filter((_, index) => index % 4 === 1)
      .map((offset, index) => offset + shadow[index * 4 + 2]!));
    const clip = form.closest(".document-workspace-chat")!;
    expect(clip.getBoundingClientRect().bottom - form.getBoundingClientRect().bottom)
      .toBeGreaterThanOrEqual(requiredSpace);
    expect(clip.getBoundingClientRect().bottom - form.getBoundingClientRect().bottom).toBe(12);
    expect(footer.querySelector(".workbench-status-bar")!.getBoundingClientRect().height).toBe(36);
    if (width === 960) await page.screenshot({ path: `../../../../test-results/composer-shadow-${multiple ? "split" : "single"}-${theme}.png` });
    editor.focus();
    expect(getComputedStyle(form).borderTopColor).toBe(
      theme === "light" ? "rgb(0, 106, 255)" : "rgb(117, 172, 245)",
    );
    expect(getComputedStyle(form).boxShadow).toContain(
      theme === "light"
        ? "rgba(0, 106, 255, 0.2) 0px 0px 0px 3px inset"
        : "rgba(51, 156, 255, 0.25) 0px 0px 0px 3px inset",
    );
    editor.blur();
    const expandedHeight = clip.getBoundingClientRect().height;
    if (multiple) await page.getByRole("button", { name: "收起输入框" }).click();
    expect(clip.getBoundingClientRect().height).toBe(multiple ? 0 : expandedHeight);
    expect(resizeLoop).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("error", reportResizeLoop);
    document.documentElement.style.colorScheme = previousScheme;
    footer.remove();
    queryClient.clear();
  }
});

test.each([390, 1280, 1920])("locks the whole composer while preserving the draft and rejecting imperative actions (%s)", async (width) => {
  await page.viewport(width, 720);
  await i18n.changeLanguage("zh-CN");
  const composerRef = createRef<WorkbenchComposerHandle>();
  const onCaptureSubmission = vi.fn(async () => undefined);
  const queryClient = new QueryClient();
  const props = createComposerProps(composerRef, onCaptureSubmission);
  const view = (writeAccess: string, taskId = "task-a") => <QueryClientProvider client={queryClient}>
    <TooltipProvider><ProjectTodoProvider><WorkbenchComposer {...props} taskId={taskId}
      runtime={{ connectionState: "connected", error: null, writeAccess } as TaskRuntimeView} />
    </ProjectTodoProvider></TooltipProvider>
  </QueryClientProvider>;
  await using screen = await render(view("checking"));
  await expect.element(screen.getByRole("textbox")).toBeInTheDocument();
  const coldEditor = screen.getByRole("textbox").element() as HTMLTextAreaElement;
  expect(coldEditor.disabled).toBe(false);
  await expect.element(screen.getByText("正在连接智能体")).toBeVisible();
  await screen.getByRole("textbox").fill("保留未发送草稿");
  await screen.rerender(view("unavailable"));
  expect(coldEditor.disabled).toBe(false);
  expect(document.querySelector("[data-composer-write-notice]")).toBeNull();
  await screen.rerender(view("writable"));
  expect(document.activeElement).toBe(coldEditor);
  expect(coldEditor.disabled).toBe(false);
  expect(document.querySelector("[data-composer-model] [role=status]")).toBeNull();
  const editor = coldEditor;
  expect(editor.value).toContain("保留未发送草稿");
  await screen.rerender(view("external"));

  expect(editor.disabled).toBe(true);
  expect(editor.closest("[inert]")).not.toBeNull();
  const form = editor.closest("form")!;
  const overlay = form.querySelector<HTMLElement>("[data-composer-write-notice]")!;
  expect(overlay).not.toBeNull();
  expect(overlay.textContent).toContain("此任务正在其他应用中编辑，暂时无法发送消息");
  expect(document.querySelector("[data-composer-write-announcement]")?.closest("[inert]")).toBeNull();
  const overlayRect = overlay.getBoundingClientRect();
  const formRect = form.getBoundingClientRect();
  // 遮罩严格限定在编辑框内，不能冲淡底栏或覆盖外部留白。
  expect(Math.abs(overlayRect.top - formRect.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(overlayRect.bottom - formRect.bottom)).toBeLessThanOrEqual(2);
  expect(Math.abs(overlayRect.left - formRect.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(overlayRect.right - formRect.right)).toBeLessThanOrEqual(2);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  for (const button of form.querySelectorAll("button")) expect(button.matches(":disabled")).toBe(true);
  // 锁定提交完成后立即失焦，不依赖各浏览器异步处理 disabled/inert。
  expect(document.activeElement).not.toBe(editor);
  editor.focus();
  expect(document.activeElement).not.toBe(editor);
  await expect(composerRef.current!.submitCurrent()).resolves.toBe(false);
  await expect(composerRef.current!.buildPlan()).resolves.toBe(false);
  expect(onCaptureSubmission).not.toHaveBeenCalled();
  expect(editor.value).toContain("保留未发送草稿");
  await screen.rerender(view("writable", "task-b"));
  expect(screen.getByRole("textbox").element().hasAttribute("disabled")).toBe(false);
  expect(document.querySelector("[data-composer-write-notice]")).toBeNull();
});

test("preserves immediate text selection after choosing a skill", async () => {
  await i18n.changeLanguage("zh-CN");
  const props = createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn(async () => undefined));
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
    <ProjectTodoProvider><WorkbenchComposer {...props}
      capabilities={capabilities}
      skills={[{ id: "security", name: "review-security", displayName: "Security review", description: "Review security", scope: "system" }]}
    /></ProjectTodoProvider>
  </TooltipProvider></QueryClientProvider>);
  await screen.getByRole("textbox").fill("/security");
  await expect.element(screen.getByRole("option", { name: /Security review/u })).toBeVisible();
  const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  input.setSelectionRange(0, input.value.length);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(input.value).toBe("$review-security");
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(input.value.length);
});

test.each(["keyboard", "pointer"])("inserts a saved prompt at the cursor and keeps surrounding text (%s)", async (method) => {
  await i18n.changeLanguage("zh-CN");
  const saved = savedPromptsStore.save({ name: "测试插入", content: "检查实现。\n补充测试。" });
  const submitted = vi.fn(async () => undefined);
  const props = createComposerProps(createRef<WorkbenchComposerHandle>(), submitted);
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
    <div style={{ paddingTop: 300 }}><ProjectTodoProvider><WorkbenchComposer {...props} /></ProjectTodoProvider></div>
  </TooltipProvider></QueryClientProvider>);
  try {
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    await screen.getByRole("textbox").fill(`前文 #测试插入 后文`);
    input.setSelectionRange(8, 8);
    // 光标移动后继续输入，触发当前光标处的匹配，保留光标后的已有文本。
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, `前文 #测试插 后文`);
    input.setSelectionRange(7, 7);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const option = screen.getByRole("option", { name: /测试插入/u });
    await expect.element(option).toBeVisible();
    if (method === "pointer") await option.click();
    else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    expect(input.value).toBe("前文 检查实现。\n补充测试。 后文");
    expect(input.selectionStart).toBe(14);
    expect(input.selectionEnd).toBe(14);
    expect(document.activeElement).toBe(input);
    expect(submitted).not.toHaveBeenCalled();
    input.setSelectionRange(0, input.value.length);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(input.selectionStart).toBe(0);
  } finally { savedPromptsStore.remove(saved.id); }
});

test("bounds the saved prompt menu and matches entries outside its initial subset", async () => {
  await i18n.changeLanguage("zh-CN");
  const prompts = Array.from({ length: 30 }, (_, index) => savedPromptsStore.save({ name: `有界测试 ${index}`, content: "测试内容" }));
  const props = createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn(async () => undefined));
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
    <div style={{ paddingTop: 420 }}><ProjectTodoProvider><WorkbenchComposer {...props} /></ProjectTodoProvider></div>
  </TooltipProvider></QueryClientProvider>);
  try {
    await screen.getByRole("textbox").fill("#");
    await expect.poll(() => screen.getByRole("option").all().length).toBe(12);
    const options = screen.getByRole("option").all();
    options.forEach((option, index) => expect(option.element().id.endsWith(`-item-${index}`)).toBe(true));
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true }));
    await expect.element(options[1]!).toHaveAttribute("data-active", "true");
    await screen.getByRole("textbox").fill("#有界测试 29");
    await expect.element(screen.getByRole("option", { name: /有界测试 29/u })).toBeVisible();
    expect(screen.getByRole("option").all()).toHaveLength(1);
    await screen.getByRole("textbox").fill("/");
    await expect.poll(() => screen.getByRole("option", { name: /有界测试/u }).all().length).toBe(0);
  } finally { for (const prompt of prompts) savedPromptsStore.remove(prompt.id); }
});


test("切换项目后使用各自提示词，临时会话恢复全局版本", async () => {
  await i18n.changeLanguage("zh-CN");
  const prompts = [
    savedPromptsStore.save({ name: "范围检查", content: "全局内容" }),
    savedPromptsStore.save({ name: "范围检查", content: "A 内容", projectId: "scope-a" }),
    savedPromptsStore.save({ name: "范围检查", content: "B 内容", projectId: "scope-b" }),
  ];
  const props = createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn(async () => undefined));
  const client = new QueryClient();
  const view = (projectId: string) => <QueryClientProvider client={client}><TooltipProvider>
    <div style={{ paddingTop: 420 }}><ProjectTodoProvider><WorkbenchComposer {...props} projectId={projectId} /></ProjectTodoProvider></div>
  </TooltipProvider></QueryClientProvider>;
  await using screen = await render(view("scope-a"));
  try {
    for (const [projectId, name, content] of [["scope-a", "范围检查", "A 内容"], ["scope-b", "范围检查", "B 内容"], ["temporary", "范围检查", "全局内容"]]) {
      await screen.rerender(view(projectId!));
      await screen.getByRole("textbox").fill("前文 #范围检查");
      await expect.element(screen.getByRole("option", { name: new RegExp(name!, "u") })).toBeVisible();
      expect(screen.getByRole("option").all()).toHaveLength(1);
      await screen.getByRole("option", { name: new RegExp(name!, "u") }).click();
      await expect.element(screen.getByRole("textbox")).toHaveValue(`前文 ${content}`);
    }
  } finally { for (const prompt of prompts) savedPromptsStore.remove(prompt.id); }
});

// 大窗口里的窄分栏必须独立适配，不能依赖移动端视口断点。
test("keeps a long model name and actions inside a narrow desktop composer", async () => {
  await page.viewport(1440, 900);
  await i18n.changeLanguage("zh-CN");
  const initial = createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn(async () => undefined));
  const props = { ...initial, models: initial.models.map((model) => ({ ...model,
    displayName: "A very long coding model name for a narrow split pane" })) };
  const queryClient = new QueryClient();
  const view = (width: number) => <QueryClientProvider client={queryClient}>
    <TooltipProvider><ProjectTodoProvider>
      <div style={{ width, paddingTop: 320 }}><WorkbenchComposer {...props}
        runtime={{ connectionState: "connected", error: null, writeAccess: "writable" } as TaskRuntimeView} />
      </div>
    </ProjectTodoProvider></TooltipProvider>
  </QueryClientProvider>;
  await using screen = await render(view(360));
  const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
  const toolbar = input.closest("form")!.querySelector<HTMLElement>(".composer-toolbar")!;
  for (const width of [280, 360, 480, 640, 960]) {
    await screen.rerender(view(width));
    await vi.waitFor(() => {
      expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth + 1);
      const bounds = toolbar.getBoundingClientRect();
      for (const button of toolbar.querySelectorAll("button")) {
        if (!button.getClientRects().length || getComputedStyle(button).visibility === "hidden") continue;
        const box = button.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(bounds.left);
        expect(box.right).toBeLessThanOrEqual(bounds.right + 1);
      }
    });
    await expect.element(screen.getByRole("button", { name: /^选择模型：/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "选择思考量：high", exact: true })).toBeVisible();
    expect(input.value).toBe("保留未发送草稿");
  }
  await expect.element(screen.getByRole("button", { name: "选择思考量：high", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "更多配置" })).not.toBeInTheDocument();
  // 收起配置只改变可见性；拉宽后字段和键盘导航必须恢复原有顺序。
  const orderedControls = [...toolbar.querySelectorAll("button")]
    .filter((button) => button.getClientRects().length > 0 && getComputedStyle(button).visibility !== "hidden")
    .map((button) => {
      const name = button.getAttribute("aria-label") ?? "";
      return button.hasAttribute("data-fast-mode") ? "快速模式" : name.startsWith("选择模型：") ? "模型" : name.startsWith("选择思考量：") ? "思考量" : name;
    }).filter((name) => ["批准模式", "沙盒模式", "快速模式", "模型", "思考量"].includes(name));
  expect(orderedControls).toEqual(["批准模式", "沙盒模式", "快速模式", "模型", "思考量"]);
  await screen.rerender(view(360));
  await screen.getByRole("button", { name: "更多配置" }).click();
  const config = screen.getByRole("dialog", { name: "输入配置" });
  await expect.element(config.getByRole("button", { name: "批准模式", exact: true })).toBeVisible();
  await expect.element(config.getByRole("button", { name: "沙盒模式", exact: true })).toBeVisible();
});

test("可在另一端继续编辑排队消息，提交时使用读到的修订号", async () => {
  await i18n.changeLanguage("zh-CN");
  const edited = {
    id: "resume-key", text: "其他设备已保存", revision: 8,
    attachments: [], skills: [], status: "editing", clientUserMessageId: "from-web",
  };
  const update = vi.fn().mockResolvedValue({ queue: { data: [] } });
  const client = {
    listQueuedSubmissions: async () => ({ data: [edited] }),
    updateQueuedSubmission: update,
  } as unknown as WorkbenchComposerProps["client"];
  const { onCaptureSubmission: _capture, ...props } =
    createComposerProps(createRef<WorkbenchComposerHandle>(), vi.fn());
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider><ProjectTodoProvider>
        <WorkbenchComposer {...props} capabilities={capabilities} client={client} initialDraft={{content:[], attachments:[]}}
          projectToolsEnabled projectPathOpenAvailable={false} />
      </ProjectTodoProvider></TooltipProvider>
    </QueryClientProvider>
  );
  await expect.element(screen.getByText(edited.text, {exact:true})).toBeVisible();
  await screen.getByRole("button", { name: "继续编辑" }).click();
  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveValue(edited.text);
  await expect.element(screen.getByRole("button",{name:i18n.t("composer.openProjectFolder",{ns:"workbench"})})).not.toBeInTheDocument();
  const save=screen.getByRole("button", {name:i18n.t("composer.queueMessage",{ns:"workbench"}), exact:true});
  await editor.clear();
  await expect.element(save).toBeDisabled();
  await editor.fill("在这里继续");
  await save.click();
  await vi.waitFor(() => expect(update).toHaveBeenCalledWith(
    props.projectId, props.taskId, edited.id, expect.objectContaining({text:"在这里继续"}), "queued",
    expect.objectContaining({expectedRevision:8, idempotencyKey:expect.any(String)}),
  ));
  await expect.element(editor).toHaveValue("");
});
