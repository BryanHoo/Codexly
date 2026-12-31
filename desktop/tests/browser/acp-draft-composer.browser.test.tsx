import { createRef } from "react";
import { userEvent } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { WorkbenchComposer as WebComposer } from "../../../apps/web/src/features/workbench/components/workbench-composer.js";
import { WorkbenchComposer as NativeComposer } from "../../src/features/workbench/components/workbench-composer.js";
import { GoalSection as WebGoal } from "../../../apps/web/src/features/workbench/components/workbench-inspector-goal.js";
import { GoalSection as NativeGoal } from "../../src/features/workbench/components/workbench-inspector-goal.js";
import { ComposerDraftProvider as WebDraft } from "../../../apps/web/src/features/workbench/composer-draft-context.js";
import { ComposerDraftProvider as NativeDraft } from "../../src/features/workbench/composer-draft-context.js";
import { ProjectTodoProvider } from "../../../apps/web/src/features/workbench/project-todo-context.js";
import { ProjectDraftProvider } from "../../src/features/workbench/project-draft-context.js";
import { changeAppLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { i18n } from "../../src/i18n/i18n.js";
import type { WorkbenchComposerProps as WebProps } from "../../../apps/web/src/features/workbench/components/workbench-composer-contracts.js";
import type { WorkbenchComposerProps as NativeProps } from "../../src/features/workbench/components/workbench-composer-contracts.js";
import type { AcpConfigPreview } from "@codexly/protocol";
import { warmAcpPreviews } from "../../../packages/ui/src/core/acp-preview-cache.js";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

vi.mock("../../../apps/web/src/features/access/access-context.js", async (original) => ({
  ...(await original()),
  useAccess: () => ({ status: { role: "owner" } }),
}));

it.each(["web", "native"] as const)(
  "%s 新建草稿回执未知后可重新发送，已确认的发送可在快照读取失败时打开任务",
  async (platform) => {
    await changeAppLanguage("zh-CN");
    await i18n.changeLanguage("zh-CN");
    const projectId = `acp-new-${platform}`;
    sessionStorage.removeItem(`codexly:acp-draft:v1:${JSON.stringify([projectId, "draft"])}`);
    const pendingPreview = Promise.withResolvers<AcpConfigPreview>();
    const initial: AcpConfigPreview = {
      values: { raw: false },
      configOptions: [
        { id: "raw", name: "原始开关", type: "boolean", currentValue: false },
        {
          id: "collaboration_mode",
          name: "Collaboration mode",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
      availableCommands: [
        { name: "plan", description: "Turn plan mode on." },
        { name: "rename", description: "Rename the current session." },
        { name: "$ship", description: "Release checklist" },
        { name: "goal", description: "Set a goal", input: { hint: "objective" } },
        {
          name: "review-branch",
          description: "Review changes relative to a base branch.",
          input: { hint: "branch name" },
        },
      ],
    };
    // 启动快照只有模型配置，原生命令和项目技能由工作区预览单独公布。
    const commands = Promise.withResolvers<AcpConfigPreview>();
    const preview = vi.fn(() => commands.promise);
    const workspacePreview = {
      ...initial,
      availableCommands: [
        ...(initial.availableCommands ?? []),
        { name: "workspace-check", description: "检查当前项目" },
      ],
    };
    const turn = {
      id: "turn-new",
      status: "running",
      items: [],
      startedAt: null,
      completedAt: null,
      error: null,
    };
    const task = {
      id: "task-new",
      projectId,
      title: "新任务",
      pinned: false,
      updatedAt: "2026-11-10T00:00:00Z",
      engine: "codex",
    };
    const blockedLaunch = Promise.withResolvers<never>();
    const submit = vi
      .fn()
      .mockReturnValueOnce(blockedLaunch.promise)
      .mockResolvedValue(
        platform === "web"
          ? {
              turn,
              taskId: task.id,
              createdTask: task,
              checkpoint: { sessionId: "s", sequence: 0 },
            }
          : turn,
      );
    const handoff = {
      checkpoint: { sessionId: "s", sequence: 7 },
      snapshot: {
        ...task,
        runtime: "acp",
        status: "running",
        contextUsage: null,
        goal: null,
        plan: null,
        turns: [
          {
            ...turn,
            items: [{ id: "reply", role: "assistant", type: "message", text: "首屏接管前的输出" }],
          },
        ],
        pendingRequests: [],
        turnsNextCursor: null,
      },
    };
    const firstSnapshot = Promise.withResolvers<typeof handoff>();
    const read = vi.fn().mockReturnValueOnce(firstSnapshot.promise).mockResolvedValue(handoff);
    const created = vi.fn(async () => task);
    const legacy = vi.fn();
    const started = vi.fn();
    const taskCreated = vi.fn();
    const stop = vi.fn(() => Promise.resolve({}));
    const ref = createRef<{ submitCurrent(): Promise<boolean> }>();
    const client = {
      previewAcpConfig: preview,
      submitTask: submit,
      startConfiguredAcpPrompt: submit,
      stopAcpSubmission: stop,
      createAcpTask: created,
      readTask: read,
      getAcpTask: read,
      listAcpQueuedSubmissions: async () => ({ data: [] }),
      getEngineProfile: legacy,
      readProviderConnection: legacy,
      submitPrompt: legacy,
    };
    const props = {
      client,
      composerRef: ref,
      capabilities: {
        runtime: "acp",
        provider: "codex",
        feedback: { upload: false },
        goals: { clear: false, read: false, update: false },
        skills: { list: false, use: false },
        tasks: { fork: false, list: true, read: true, start: true },
        turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
      },
      models: [],
      modelsPending: false,
      modelsError: null,
      skills: [],
      fastModeAvailable: false,
      fastModeDefault: false,
      followUpBehavior: "queue",
      onSettingsChange: legacy,
      onFastModeChange: legacy,
      onRequestNotificationPermission: vi.fn(),
      onOpenProjectPath: vi.fn(),
      onProjectRootChange: vi.fn(),
      onTaskStarted: started,
      onTaskCreated: taskCreated,
      projectId,
      projectName: "项目",
      projectPath: "/work",
      projectPathOpenDisabled: false,
      projectRoots: [],
      selectedProjectRootId: "",
      projectToolsEnabled: false,
      footerVisible: false,
      initialDraft: { content: [{ type: "text", text: "首次输入" }], attachments: [] },
      settings: {
        model: "old",
        reasoningEffort: "high",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxMode: "workspace-write",
      },
    };
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const warming = warmAcpPreviews(query, ["codex"], () => pendingPreview.promise);
    const renderComposer = () => render(
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <SelectedEnginesContext value={["codex"]}>
            {platform === "web" ? (
              <ProjectTodoProvider>
                <WebDraft>
                  <WebComposer {...(props as unknown as WebProps)} />
                </WebDraft>
              </ProjectTodoProvider>
            ) : (
              <ProjectDraftProvider>
                <NativeDraft>
                  <NativeComposer {...(props as unknown as NativeProps)} />
                </NativeDraft>
              </ProjectDraftProvider>
            )}
          </SelectedEnginesContext>
        </TooltipProvider>
      </QueryClientProvider>,
    );
    let screen = await renderComposer();
    // 预览仍未返回时就提交正文，验证两端会立即请求真实会话并使用宿主默认值。
    let editor = screen.getByRole("textbox");
    await expect.element(editor, { timeout: 15_000 }).toBeVisible();
    expect(preview).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    await editor.fill("/workspace-c");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveValue("/workspace-c");
    expect(submit).not.toHaveBeenCalled();
    await expect.element(screen.getByText("正在加载命令")).toBeVisible();
    commands.resolve(workspacePreview);
    await expect.element(screen.getByRole("option", { name: /\/workspace-check/ })).toBeVisible();
    expect(preview).toHaveBeenCalledWith(
      projectId,
      "codex",
      { values: {}, workspacePath: "/work", includeCommands: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await editor.fill("/goal");
    await expect.element(screen.getByRole("option", { name: /\/goal/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveValue("/goal ");
    await userEvent.keyboard("first goal");
    const pending = ref.current?.submitCurrent();
    try {
      await expect.poll(() => submit.mock.calls.length).toBe(1);
      expect(taskCreated.mock.calls).toEqual(platform === "native" ? [[task]] : []);
      expect(started).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "停止", exact: true }).click();
      const call = submit.mock.calls[0];
      expect(stop).toHaveBeenCalledExactlyOnceWith(
        projectId,
        platform === "web" ? call?.[2]?.idempotencyKey : call?.[3],
      );
      await expect(pending).resolves.toBe(false);
      await expect.element(screen.getByRole("button", { name: "停止", exact: true })).not.toBeInTheDocument();
    } finally {
      blockedLaunch.reject(Object.assign(new Error("回执未知"), { code: "SUBMISSION_OUTCOME_UNKNOWN" }));
      await expect(pending).resolves.toBe(false);
    }
    expect(submit).toHaveBeenCalledTimes(1);
    const coldSubmission = submit.mock.calls[0];
    expect(platform === "web" ? coldSubmission?.[1]?.input : coldSubmission?.[2]).toMatchObject({
      text: "/goal first goal",
    });
    const coldConfig =
      platform === "web" ? coldSubmission?.[1]?.initialConfig : coldSubmission?.[4];
    expect(coldConfig).toBe(platform === "web" ? null : undefined);
    await expect.element(editor).toHaveValue("/goal first goal");
    pendingPreview.resolve({ configOptions: initial.configOptions, values: initial.values });
    await warming;
    await expect.element(editor).toHaveValue("/goal first goal");
    await expect
      .element(screen.getByRole("button", { name: "原始开关", exact: true }))
      .toHaveTextContent("关闭");
    await editor.fill("/");
    await expect
      .element(screen.getByRole("option", { name: /\/plan|\/rename/ }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "协作模式", exact: true }))
      .toBeVisible();
    await editor.fill("/ship");
    await expect.element(screen.getByRole("option", { name: /\$ship/ })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveValue("$ship ");
    await editor.fill("/review-b");
    const review = screen.getByRole("option", { name: /\/review-branch/ });
    await expect.element(review).toBeVisible();
    await expect.element(review).toHaveTextContent("基准分支名");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toHaveValue("/review-branch ");
    await editor.fill("首次输入");
    await screen.getByRole("button", { name: "原始开关", exact: true }).click();
    await screen.getByRole("menuitemradio", { name: "开启", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "原始开关", exact: true }))
      .toHaveTextContent("开启");
    await expect.element(editor).toHaveValue("首次输入");
    await editor.click();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => read.mock.calls.length).toBe(1);
    // 快照仍在途时，切换聊天也不会留下一个已完成却还能重试的草稿身份。
    const draftKey = `codexly:acp-draft:v1:${JSON.stringify([projectId, "draft", "codex", "/work"])}`;
    expect(sessionStorage.getItem(draftKey)).toBeNull();
    firstSnapshot.reject(new Error("快照暂时不可用"));
    await expect.poll(() => started.mock.calls.length).toBe(1);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenCalledOnce();
    expect(started.mock.calls[0]?.[6]).toBeUndefined();
    await expect.element(editor).toHaveValue("");
    expect(read).toHaveBeenCalledOnce();
    const firstKey =
      platform === "web" ? submit.mock.calls[0]?.[2]?.idempotencyKey : submit.mock.calls[0]?.[3];
    const nextKey =
      platform === "web" ? submit.mock.calls[1]?.[2]?.idempotencyKey : submit.mock.calls[1]?.[3];
    expect(typeof firstKey).toBe("string");
    expect(typeof nextKey).toBe("string");
    expect(nextKey).not.toBe(firstKey);
    const input = {
      type: "prompt",
      text: "首次输入",
      attachments: [],
      skills: [],
    };
    const expected =
      platform === "web"
        ? [
            projectId,
            {
              type: "acp-prompt",
              engine: "codex",
              workspacePath: "/work",
              initialConfig: null,
              configOverrides: { raw: true },
              input,
            },
            { idempotencyKey: nextKey },
          ]
        : [projectId, "task-new", input, nextKey, undefined, undefined, undefined, { raw: true }];
    expect(submit.mock.calls[1]).toEqual(expected);
    const creationArgs = [projectId, "codex", { idempotencyKey: firstKey, workspacePath: "/work" }];
    expect(created.mock.calls).toEqual(
      platform === "native"
        ? [creationArgs, [projectId, "codex", { idempotencyKey: nextKey, workspacePath: "/work" }]]
        : [],
    );
    expect(started.mock.calls[0]?.slice(0, 5)).toEqual([
      task,
      expect.objectContaining({ id: "turn-new" }),
      input,
      undefined,
      [],
    ]);
    // 下一份正文必须使用新的首发身份，不能转交刚刚已经完成的请求。
    await screen.unmount();
    screen = await renderComposer();
    editor = screen.getByRole("textbox");
    await editor.fill("/goal 检查 #目标");
    await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => started.mock.calls.length).toBe(2);
    const nextSubmission = submit.mock.calls[2];
    expect(platform === "web" ? nextSubmission?.[1]?.input : nextSubmission?.[2])
      .toMatchObject({ text: "/goal 检查 #目标" });
    const newRecoveryKey =
      platform === "web" ? nextSubmission?.[1]?.recoveryKey : nextSubmission?.[5];
    const newKey = platform === "web" ? nextSubmission?.[2]?.idempotencyKey : nextSubmission?.[3];
    expect(newRecoveryKey).toBeUndefined();
    expect(typeof newKey).toBe("string");
    expect(newKey).not.toBe(nextKey);
    expect(created.mock.calls[2]).toEqual(
      platform === "native"
        ? [projectId, "codex", { idempotencyKey: newKey, workspacePath: "/work" }]
        : undefined,
    );
    expect(started.mock.calls[1]?.[5]).toEqual(
      platform === "web" ? { sessionId: "s", sequence: 0 } : handoff.checkpoint,
    );
    expect(started.mock.calls[1]?.[6]).toEqual(handoff);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(projectId, "task-new");
    expect(legacy).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(1);
    await screen.unmount();
    query.clear();
  },
);

it.each([WebGoal, NativeGoal])("右栏目标使用会话声明的暂停、恢复和清除操作", async (GoalSection) => {
  await changeAppLanguage("zh-CN");
  await i18n.changeLanguage("zh-CN");
  const goal = {
    objective: "整理 ACP 命令",
    status: "active" as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tokensUsed: 12,
    tokenBudget: 100,
    timeUsedSeconds: 3,
  };
  const onStatusChange = vi.fn(async (_status: string) => {});
  const onClear = vi.fn(async () => {});
  const view = (status: "active" | "paused") => (
    <TooltipProvider>
      <GoalSection goal={{ ...goal, status }} actions={["pause", "resume", "clear"]} onStatusChange={onStatusChange} onClear={onClear} />
    </TooltipProvider>
  );
  const panel = await render(view("active"));
  await expect.element(panel.getByText(goal.objective)).toBeVisible();
  expect(panel.container.textContent).not.toContain("tokens");
  await expect.element(panel.getByText(/^(?:[4-9]|\d{2}) 秒$/u)).toBeVisible();
  await panel.getByRole("button", { name: "暂停目标" }).click();
  expect(onStatusChange).toHaveBeenLastCalledWith("paused");
  await panel.rerender(view("paused"));
  await expect.element(panel.getByText("已暂停", { exact: true })).toBeVisible();
  await expect.element(panel.getByText("3 秒", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "恢复目标" }).click();
  expect(onStatusChange).toHaveBeenLastCalledWith("active");
  await panel.getByRole("button", { name: "清除目标" }).click();
  expect(onClear).toHaveBeenCalledOnce();
});
