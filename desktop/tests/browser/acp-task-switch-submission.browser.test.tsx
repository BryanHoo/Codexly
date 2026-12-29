import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { createRef, type ComponentProps, type ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { Toaster } from "@codexly/ui/core/toaster";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { WorkbenchComposer as WebComposer, type WorkbenchComposerProps as WebProps } from "../../../apps/web/src/features/workbench/components/workbench-composer.js";
import { WorkbenchComposer as DesktopComposer, type WorkbenchComposerProps as DesktopProps } from "../../src/features/workbench/components/workbench-composer.js";
import { TaskLink as DesktopTaskLink } from "../../src/features/workbench/components/project-sidebar-task-row.js";
import { TaskLink as WebTaskLink } from "../../../apps/web/src/features/workbench/components/project-sidebar-task-row.js";
import { ComposerDraftProvider as WebDraft } from "../../../apps/web/src/features/workbench/composer-draft-context.js";
import { ComposerDraftProvider as DesktopDraft } from "../../src/features/workbench/composer-draft-context.js";
import { ProjectTodoProvider } from "../../../apps/web/src/features/workbench/project-todo-context.js";
import { ProjectDraftProvider } from "../../src/features/workbench/project-draft-context.js";
import { changeAppLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { i18n } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";

vi.mock("../../../apps/web/src/features/access/access-context.js", async (original) => ({
  ...(await original()),
  useAccess: () => ({ status: { role: "owner" } }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createLink: (Component: ComponentType<ComponentProps<"a"> & { taskActive: boolean }>) =>
    ({ params: _params, to: _to, ...props }: ComponentProps<"a"> & {
      params?: unknown; to?: string; taskActive: boolean;
    }) => <Component href="#" {...props} />,
}));

it.each([
  { platform: "desktop", destination: "existing" },
  { platform: "web", destination: "existing" },
  { platform: "desktop", destination: "new" },
  { platform: "web", destination: "new" },
] as const)(
  "$platform 切换到 $destination 聊天后旧任务发送失败，可回到旧任务重试",
  async ({ platform, destination }) => {
    await changeAppLanguage("zh-CN");
    await i18n.changeLanguage("zh-CN");
    const projectId = `switch-${platform}-${destination}`;
    const newChat = destination === "new";
    const old = { id: "old", projectId, pinned: false, title: "旧任务", updatedAt: "2026-12-03T00:00:00Z" };
    const next = { ...old, id: "next", title: "新任务", engine: "acp-fixture" as const };
    const query = new QueryClient();
    const ref = createRef<{ submitCurrent(): Promise<boolean> }>();
    const response = Promise.withResolvers<never>();
    const nextResponse = Promise.withResolvers<void>();
    const uploaded = { id: "same-attachment", name: "说明.txt", mediaType: "text/plain", kind: "file", size: 5 };
    const upload = vi.fn(async (_project: string, _input: unknown, _options: { idempotencyKey: string }) => {
      return { attachment: uploaded };
    });
    const turn = { id: "turn", status: "running", items: [], error: null, startedAt: null, completedAt: null };
    const send = vi.fn(async (taskId: string, _key: string) => {
      if (taskId === old.id && send.mock.calls.length === 1) return response.promise;
      if (taskId === next.id) await nextResponse.promise;
      return turn;
    });
    const client = {
      startConfiguredAcpPrompt: (_project: string, task: string, _input: unknown, key: string) => send(task, key),
      submitTask: async (_project: string, { taskId }: { taskId?: string }, { idempotencyKey }: { idempotencyKey: string }) => ({
        taskId: taskId ?? next.id,
        turn: await send(taskId ?? next.id, idempotencyKey),
        checkpoint: { sessionId: "s", sequence: 0 },
        ...(taskId === undefined ? { createdTask: next } : {}),
      }),
      uploadAttachment: upload,
      createAcpTask: vi.fn(async () => next),
      getAcpTask: async () => { throw new Error("交接快照暂不可用"); },
      readTask: async () => { throw new Error("交接快照暂不可用"); },
      getAcpSessionState: async () => ({ configOptions: [], availableCommands: [] }),
      setAcpSessionConfig: vi.fn(),
      listAcpQueuedSubmissions: async () => ({ data: [] }),
      listQueuedSubmissions: async () => ({ data: [] }),
    };
    const props = {
      client, composerRef: ref, followUpBehavior: "queue", projectToolsEnabled: false,
      projectId, projectName: "项目", projectPath: "/work", projectPathOpenDisabled: false,
      projectRoots: [], selectedProjectRootId: "", models: [], modelsPending: false, modelsError: null,
      skills: [], fastModeAvailable: false, fastModeDefault: false, footerVisible: false,
      onSettingsChange: vi.fn(), onFastModeChange: vi.fn(), onOpenProjectPath: vi.fn(),
      onProjectRootChange: vi.fn(), onTaskStarted: vi.fn(), onRequestNotificationPermission: vi.fn(),
      capabilities: {
        runtime: "acp", provider: "codex", feedback: { upload: false },
        goals: { clear: false, read: false, update: false }, skills: { list: false, use: false },
        tasks: { fork: false, list: true, read: true, start: true },
        turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
      },
    };
    const TaskLink = platform === "desktop" ? DesktopTaskLink : WebTaskLink;
    const view = (taskId: string | undefined, remount = true) => (
      <QueryClientProvider client={query}>
        <Toaster />
        <TooltipProvider>
        <SelectedEnginesContext value={["codex", "acp-fixture"]}>
          {[old, next].map((task) => (
            <TaskLink key={task.id} task={task} active={task.id === taskId} attention={null}
              isActionPending={false} isAwaitingApproval={false} isRunning={false}
              onArchive={vi.fn()} onDelete={vi.fn()} onRename={vi.fn()} onPin={vi.fn()} />
          ))}
          {platform === "desktop" ? (
            <ProjectDraftProvider><DesktopDraft><DesktopComposer key={remount ? taskId ?? "draft" : "reused"} {...({ ...props, initialEngine: "acp-fixture", taskId } as unknown as DesktopProps)} /></DesktopDraft></ProjectDraftProvider>
          ) : (
            <ProjectTodoProvider><WebDraft><WebComposer key={remount ? taskId ?? "draft" : "reused"} {...({ ...props, initialEngine: "acp-fixture", taskId } as unknown as WebProps)} /></WebDraft></ProjectTodoProvider>
          )}
        </SelectedEnginesContext>
        </TooltipProvider>
      </QueryClientProvider>
    );
    await using screen = await render(view(old.id, newChat));
    const editor = screen.getByRole("textbox");
    const sendButton = screen.getByRole("button", { name: "提交", exact: true });
    const attachFile = () => {
      const picker = document.querySelector<HTMLInputElement>('[data-prompt-input-picker="file"]')!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["hello"], uploaded.name, { type: uploaded.mediaType }));
      Object.defineProperty(picker, "files", { configurable: true, value: transfer.files });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    };
    await editor.fill("相同的正文");
    if (!newChat) attachFile();
    await expect.element(sendButton).toBeEnabled();
    const first = ref.current?.submitCurrent();
    await expect.poll(() => send.mock.calls.length).toBe(1);

    await screen.rerender(view(newChat ? undefined : next.id, newChat));
    await editor.fill("相同的正文");
    if (!newChat) attachFile();
    await expect.element(sendButton).toBeEnabled();
    const second = ref.current?.submitCurrent();
    await expect.poll(() => send.mock.calls.length).toBe(2);
    expect(send.mock.calls[0]?.[1]).not.toBe(send.mock.calls[1]?.[1]);
    // 同时覆盖仍停留在新聊天和回到旧任务后才收到失败两种时序。
    if (!newChat) {
      await screen.rerender(view(old.id, false));
    }
    await expect.element(sendButton).toBeDisabled();
    response.reject(new Error("旧任务发送失败"));
    await expect(first).resolves.toBe(false);
    const oldLink = screen.getByRole("link", { name: /旧任务/ });
    const errorIcon = oldLink.getByRole("status", { name: "消息发送失败" });
    expect(errorIcon.element().querySelector("svg.sidebar-status-failed")).not.toBeNull();
    expect(errorIcon.element().textContent).toBe("");
    await expect.element(screen.getByRole("link", { name: /新任务.*消息发送失败/ })).not.toBeInTheDocument();
    const notification = page.getByRole("dialog").getByText("旧任务发送失败", { exact: true });
    await expect.element(notification, { timeout: 2000 }).toBeVisible();
    expect(notification.elements()).toHaveLength(1);
    await expect.element(editor).toHaveValue(newChat ? "" : "相同的正文");
    expect(editor.element().closest("form")?.textContent).not.toContain("旧任务发送失败");
    if (newChat) await screen.rerender(view(old.id));
    nextResponse.resolve();
    await expect(second).resolves.toBe(true);
    await expect.element(editor).toHaveValue("相同的正文");
    expect(editor.element().closest("form")?.textContent).not.toContain("旧任务发送失败");
    expect(notification.elements()).toHaveLength(1);
    await expect(ref.current?.submitCurrent()).resolves.toBe(true);
    expect(send.mock.calls[2]?.[0]).toBe(send.mock.calls[0]?.[0]);
    expect(send.mock.calls[2]?.[1]).not.toBe(send.mock.calls[0]?.[1]);
    // 新的消息提交继续复用草稿已上传的附件。
    expect(upload.mock.calls[2]?.[2].idempotencyKey).toBe(upload.mock.calls[0]?.[2].idempotencyKey);
    await expect.element(errorIcon).not.toBeInTheDocument();
    await screen.unmount();
    query.clear();
  },
  // Both sends and the return navigation cross the WebKit automation bridge.
  30_000,
);
