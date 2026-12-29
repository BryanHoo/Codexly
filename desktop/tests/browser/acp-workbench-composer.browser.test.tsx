import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { warmAcpPreviews } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { createRef } from "react";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "@codexly/ui/core/notifications";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { WorkbenchComposer } from "../../../apps/web/src/features/workbench/components/workbench-composer.js";
import type {
  WorkbenchComposerProps,
  WorkbenchComposerHandle,
} from "../../../apps/web/src/features/workbench/components/workbench-composer-contracts.js";
import { ComposerDraftProvider } from "../../../apps/web/src/features/workbench/composer-draft-context.js";
import { ProjectTodoProvider } from "../../../apps/web/src/features/workbench/project-todo-context.js";
import { changeAppLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { createTaskStore } from "../../../apps/web/src/features/conversation/runtime/task-store.js";
import { createResponse } from "../../../apps/web/src/features/conversation/runtime/task-store.test-support.js";
import { selectTaskRuntimeMetadata } from "@codexly/frontend-core/task-view-selectors";
import type { AcpConfigOption, AcpSessionState, AgentEngine } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

vi.mock("../../../apps/web/src/features/access/access-context.js", async (original) => ({
  ...(await original()),
  useAccess: () => ({ status: { role: "owner" } }),
}));

async function renderComposer(
  fromCapability: boolean,
  continuation = false,
  historyRead?: Promise<AcpSessionState>,
  engine: AgentEngine = "codex",
  listQueuedSubmissions: () => Promise<{data:unknown[]}> = () => Promise.resolve({ data: [] }),
  checking = false,
) {
  await changeAppLanguage("zh-CN");
  const initial: AcpSessionState = {
    configOptions: [
      {
        id: "native-model",
        name: "原生模型",
        type: "select",
        category: "model",
        currentValue: "one",
        options: [
          { value: "one", name: "模型一" },
          { value: "two", name: "模型二" },
        ],
      },
      { id: "native-switch", name: "原生布尔", type: "boolean", currentValue: false },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [{ value: "high", name: "High" }],
      },
      ...(historyRead ? [{
        id: "approval_policy",
        name: "审批策略",
        type: "select" as const,
        category: "permission",
        currentValue: "ask",
        options: [
          { value: "ask", name: "逐次审批" },
          { value: "auto", name: "自动批准待审批操作" },
          { value: "never", name: "无需审批" },
        ],
      }] : []),
    ],
    availableCommands: [],
  };
  const store = createTaskStore({ projectId: "project-1", taskId: "task-1" });
  const response = historyRead
    ? createResponse({ engine: "acp-codefree-o" })
    : checking ? createResponse({ engine }) : createResponse({ acpSession: initial, engine });
  const { settings: _legacySettings, ...snapshot } = response.snapshot;
  store.getState().hydrate({ ...response, snapshot: { ...snapshot, runtime: "acp" } });
  const configChanges = new Map<string, string>();
  const config = vi.fn((_project: string, _task: string, id: string, value: string) => {
    configChanges.set(id, value);
    const options = initial.configOptions.map((option) => {
      const selected = configChanges.get(option.id);
      return option.type === "select" && selected !== undefined
        ? { ...option, currentValue: selected }
        : option;
    });
    return Promise.resolve(options);
  });
  const submit = vi.fn(() =>
    Promise.resolve({
      taskId: continuation ? "continuation-1" : "task-1",
      ...(continuation ? { createdTask: {
        id: "continuation-1", title: "接续测试", projectId: "project-1", engine: "acp-antigravity-acp",
        updatedAt: "2026-11-26T00:00:00.000Z",
      } } : {}),
      checkpoint: { sequence: 1, sessionId: "s" },
      turn: {
        id: "new-turn",
        status: "running",
        items: [],
        startedAt: null,
        completedAt: null,
        error: null,
      },
    }),
  );
  const profile = vi.fn(),
    legacySettings = vi.fn();
  const client = {
    getAcpSessionState: vi.fn(() => historyRead),
    setAcpSessionConfig: config,
    ...(continuation ? {
      previewAcpConfig: vi.fn(async (_project, _engine, request) => {
        if (_engine === "codex") {
          return {
            values: { "native-model": "two", reasoning_effort: "low" },
            configOptions: [
              { ...initial.configOptions[0], currentValue: "two" },
              {
                ...initial.configOptions[2], currentValue: "low",
                options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }],
              },
            ],
          };
        }
        const values = request.change ? { [request.change.configId]: request.change.value } : (request.values ?? {});
        return { values, configOptions: [{
          id: "target-model", name: "目标模型", type: "select", category: "model",
          currentValue: "gemini", options: [{ value: "gemini", name: "Gemini" }],
        }] };
      }),
      readTask: vi.fn(async () => ({ ...response, snapshot: { ...snapshot, id: "continuation-1", runtime: "acp" } })),
    } : {}),
    submitTask: submit,
    listQueuedSubmissions,
    getEngineProfile: profile,
    readProviderConnection: profile,
  };
  const ref = createRef<WorkbenchComposerHandle>();
  const props: WorkbenchComposerProps = {
    client: client as unknown as WorkbenchComposerProps["client"],
    composerRef: ref,
    capabilities: {
      ...(fromCapability ? { runtime: "acp" as const } : {}),
      provider: "codex",
      feedback: { upload: false },
      goals: { clear: false, read: false, update: false },
      skills: { list: false, use: false },
      tasks: { fork: false, list: true, read: true, start: true },
      turns: { compact: false, interrupt: true, review: false, start: true, steer: false },
    },
    fastModeAvailable: false,
    fastModeDefault: false,
    followUpBehavior: "queue",
    models: [],
    modelsPending: false,
    modelsError: null,
    initialDraft: { content: [{ type: "text", text: "未发送的草稿" }], attachments: [] },
    onSettingsChange: legacySettings,
    onFastModeChange: vi.fn(),
    onRequestNotificationPermission: vi.fn(),
    onOpenProjectPath: vi.fn(),
    onProjectRootChange: vi.fn(),
    onTaskStarted: vi.fn(),
    projectId: "project-1",
    projectPath: "/work",
    projectPathOpenDisabled: false,
    projectRoots: [],
    selectedProjectRootId: "",
    projectToolsEnabled: false,
    settings: undefined,
    skills: [],
    taskId: "task-1",
    footerVisible: false,
    runtime: {
      store,
      metadata: fromCapability ? undefined : selectTaskRuntimeMetadata(store.getState()),
      activeTurnId: undefined,
      connectionState: "connected",
      ...(checking ? { writeAccess: "checking" as const } : {}),
      error: null,
      hasOlderHistory: false,
      isLoadingOlderHistory: false,
      isPending: false,
      itemStructureRevision: 0,
      loadOlderHistory: () => Promise.resolve(),
      olderHistoryError: null,
      readSnapshot: () => undefined,
    },
  };
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const engines: AgentEngine[] = [];
  if (checking) engines.push(engine);
  if (historyRead) engines.push("acp-codefree-o");
  if (client.previewAcpConfig) engines.push("acp-antigravity-acp");
  if (engines.length)
    await warmAcpPreviews(query, engines, async (target) =>
      target === "acp-antigravity-acp" && client.previewAcpConfig
        ? client.previewAcpConfig("temporary", target, { values: {} })
        : { configOptions: initial.configOptions, values: { "native-model": "one" } },
    );
  const screen = await render(
    <QueryClientProvider client={query}>
      <TooltipProvider>
        <ProjectTodoProvider>
          <ComposerDraftProvider>
            <SelectedEnginesContext value={["codex", "acp-antigravity-acp"]}>
              <WorkbenchComposer {...props} />
            </SelectedEnginesContext>
          </ComposerDraftProvider>
        </ProjectTodoProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { screen, query, ref, props, store, config, submit, profile, legacySettings, initial };
}

it("检查期间可以使用缓存模型并发送消息", async () => {
  const { screen, ref, submit, query } = await renderComposer(true, false, undefined, "codex", undefined, true);
  await expect.element(screen.getByText("模型一", { exact: true })).toBeVisible();
  await screen.getByRole("textbox").fill("发出消息");
  await expect(ref.current!.submitCurrent()).resolves.toBe(true);
  expect(submit).toHaveBeenCalledOnce();
  await screen.unmount();
  query.clear();
});

it.each([true, false])("Codex 历史任务只更新独立配置后仍可选择模型和推理强度，冷启动 %s", async (cold) => {
  const { screen, store, initial, query, ref, submit } =
    await renderComposer(true, true, undefined, "codex", undefined, cold);
  store.getState().applyEvents([{
    version: 2, provider: "codex", projectId: "project-1", taskId: "task-1",
    sessionId: "session-1", sequence: 100, timestamp: "2026-11-26T00:00:00.000Z",
    type: "acp.session.updated", payload: { state: {
      ...initial,
      configOptions: [{ id: "native-switch", name: "原生布尔", type: "boolean", currentValue: true }],
    } },
  }]);
  await expect.element(screen.getByRole("button", { name: "原生布尔" })).toHaveTextContent("开启");
  await expect.element(screen.getByRole("button", { name: "推理强度" })).toBeVisible();
  await screen.getByRole("button", { name: "模型一", exact: true }).click();
  await screen.getByRole("option", { name: /模型二/ }).click();
  await screen.getByRole("button", { name: "推理强度", exact: true }).click();
  await screen.getByRole("menuitemradio", { name: "medium", exact: true }).click();
  await screen.getByRole("textbox").fill("继续");
  await expect(ref.current!.submitCurrent()).resolves.toBe(true);
  expect(submit.mock.calls[0]?.[1]).toMatchObject({
    configOverrides: { "native-model": "two", reasoning_effort: "medium" },
  });
  await screen.unmount();
  query.clear();
});

it("刷新后只在明确确认继续编辑时回填排队消息", async () => {
  const read = async () => ({ data: [{
    id: "q", clientUserMessageId: "m", status: "editing", text: "排队正文", attachments: [], skills: [],
  }] });
  const { screen, query } = await renderComposer(true, false, undefined, "codex", read);
  const editor = screen.getByRole("textbox");
  const resume = screen.getByRole("button", { name: "继续编辑" });
  await resume.click();
  await expect.element(page.getByRole("dialog")).toHaveTextContent("覆盖当前输入框");
  await userEvent.keyboard("{Escape}");
  await expect.element(editor).toHaveValue("未发送的草稿");
  await resume.click();
  await page.getByRole("button", { name: "是", exact: true }).click();
  await expect.element(editor).toHaveValue("排队正文");
  await expect.element(screen.getByText("编辑中", { exact: true })).toBeVisible();
  await screen.unmount();
  query.clear();
});

it("后台队列读取失败时静默处理，仍可正常发送", async ({ onTestFinished }) => {
  const errorToast = vi.spyOn(toast, "error");
  onTestFinished(() => { errorToast.mockRestore(); });
  const read = vi.fn(async () => ({ data: [] }))
    .mockRejectedValueOnce(new Error("ACP_HOST_REQUEST_FAILED"));
  const { screen, query, submit } = await renderComposer(true, false, undefined, "codex", read);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  await screen.getByRole("textbox").fill("继续");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(submit).toHaveBeenCalled());
  expect(errorToast).not.toHaveBeenCalledWith(expect.stringContaining("智能体未能完成请求"));
  expect(screen.getByText("暂时无法同步排队消息").query()).toBeNull();
  await screen.unmount();
  query.clear();
});

it.each([
  { engine: "acp-antigravity-acp", name: "plan", query: "计划", hint: "任务说明（可选）" },
  { engine: "acp-codefree-o", name: "review", query: "审查", hint: "提交、分支或 PR（可选）", input: { hint: "$ARGUMENTS" } },
] as const)("$engine 实时公告命令后可用中文搜索并通过 Enter 原样提交参数", async (command) => {
  const { engine, name, query: search, hint } = command;
  const announced = { name, description: name, ...("input" in command ? { input: command.input } : {}) };
  const { screen, query, store, initial, submit } = await renderComposer(
    false, false, undefined, engine,
  );
  const editor = screen.getByRole("textbox");
  await expect.element(editor).toBeVisible();
  store.getState().applyEvents([{
    version: 2, provider: engine, projectId: "project-1", taskId: "task-1",
    sessionId: "session-1", sequence: 100, timestamp: "2026-11-26T00:00:00.000Z",
    type: "acp.session.updated",
    payload: { state: { ...initial, availableCommands: [announced] } },
  }]);
  await editor.fill(`/${search}`);
  const item = screen.getByRole("option", { name: new RegExp(`/${name}`) });
  await expect.element(item).toHaveTextContent(hint);
  await userEvent.keyboard("{Enter}");
  const commandText = `/${name} `;
  await expect.element(editor).toHaveValue(commandText);
  await userEvent.keyboard("feature/docs #验收");
  await expect.element(item).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(submit.mock.calls[0]?.[1]).toMatchObject({
    input: { text: `${commandText}feature/docs #验收` },
  }));
  await screen.unmount();
  query.clear();
});

it("CodeFree O 冷打开历史时读取会话模型，模型与审批策略均在发送前保存", async () => {
  const history = Promise.withResolvers<AcpSessionState>();
  const { screen, query, ref, config, submit, initial } = await renderComposer(
    false, false, history.promise,
  );
  await expect.element(screen.getByRole("button", { name: "模型一", exact: true })).not.toBeInTheDocument();
  const configOptions = initial.configOptions.map((option): AcpConfigOption =>
    option.type === "select" && option.id === "native-model"
      ? { ...option, currentValue: "two" }
      : option,
  );
  history.resolve({ ...initial, configOptions });
  await screen.getByRole("button", { name: "模型二", exact: true }).click();
  await screen.getByRole("option", { name: /模型一/ }).click();
  await expect.element(screen.getByRole("button", { name: "模型一", exact: true })).toBeVisible();
  expect(config).toHaveBeenCalledWith("project-1", "task-1", "native-model", "one", expect.anything());
  const approval = screen.getByRole("button", { name: "审批策略", exact: true });
  await approval.click();
  await screen.getByRole("menuitemradio", { name: "自动批准待审批操作" }).click();
  await expect.element(approval).toHaveTextContent("自动批准待审批操作");
  expect(config).toHaveBeenCalledWith("project-1", "task-1", "approval_policy", "auto", expect.anything());
  await expect(ref.current?.submitCurrent()).resolves.toBe(true);
  expect(submit.mock.calls[0]?.[1]).not.toHaveProperty("configOverrides");
  await expect.element(screen.getByRole("button", { name: "模型一", exact: true })).toBeVisible();
  await expect.element(approval).toHaveTextContent("自动批准待审批操作");
  await screen.unmount();
  query.clear();
});

it.each([false, true])("实际输入框按任务元数据或运行时能力接入 ACP：%s", async (fromCapability) => {
  const { screen, query, ref, store, submit, profile, legacySettings, initial, config } =
    await renderComposer(fromCapability);
  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveValue("未发送的草稿");
  // 仅更新任务 store，模拟 Agent 在输入框挂载后推送清单；属性中的快照保持原值。
  const updateCommands = (sequence: number, availableCommands: AcpSessionState["availableCommands"]) =>
    store.getState().applyEvents([{
      version: 2, provider: "codex", projectId: "project-1", taskId: "task-1",
      sessionId: "session-1", sequence, timestamp: "2026-11-26T00:00:00.000Z",
      type: "acp.session.updated", payload: { state: { ...initial, availableCommands } },
    }]);
  await editor.fill("/");
  const help = "选择一个基准分支，审查当前工作区相对于该分支的所有改动和潜在影响";
  updateCommands(100, [
    { name: "review-base", description: help, input: { hint: "基准分支名" } },
  ]);
  const review = screen.getByRole("option", { name: /\/review-base/ });
  await expect.element(review).toBeVisible();
  for (const width of [360, 1440]) {
    await page.viewport(width, 900);
    const name = screen.getByText("/review-base", { exact: true }).element();
    const hint = screen.getByText("基准分支名", { exact: true }).element();
    const description = screen.getByText(help, { exact: true }).element();
    expect(hint.getBoundingClientRect().top).toBeLessThan(name.getBoundingClientRect().bottom);
    expect(description.getBoundingClientRect().height).toBeLessThanOrEqual(
      Number.parseFloat(getComputedStyle(description).lineHeight) + 1,
    );
  }
  await expect
    .element(screen.getByText("最多显示 12 项，继续输入可精准匹配"))
    .not.toBeInTheDocument();
  updateCommands(101, []);
  await expect.element(review).not.toBeInTheDocument();
  await editor.fill("未发送的草稿");
  const node = editor.element();
  const reasoning = screen.getByRole("button", { name: "推理强度", exact: true });
  await expect.element(reasoning).toBeVisible();
  expect(document.querySelector("[data-composer-trailing]")?.contains(reasoning.element())).toBe(
    true,
  );
  expect(reasoning.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    document.querySelector("[data-composer-actions]")!.getBoundingClientRect().left,
  );
  expect(
    screen
      .getByRole("button", { name: "添加图片或文件", exact: true })
      .element()
      .querySelector(".lucide-plus"),
  ).not.toBeNull();
  await expect
    .element(screen.getByRole("button", { name: "原生布尔", exact: true }))
    .toHaveTextContent("关闭");
  await screen.getByRole("button", { name: "模型一", exact: true }).click();
  await expect.element(screen.getByRole("tab", { name: "收藏", exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("tab", { name: "fixture", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("option", { name: /模型二/ }).click();
  expect(config).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("button", { name: "模型二", exact: true })).toBeVisible();
  expect(editor.element()).toBe(node);
  await expect.element(editor).toHaveValue("未发送的草稿");
  await expect(ref.current?.submitCurrent()).resolves.toBe(true);
  expect(submit).toHaveBeenCalledWith(
    "project-1",
    {
      type: "acp-prompt",
      taskId: "task-1",
      configOverrides: { "native-model": "two" },
      input: { type: "prompt", text: "未发送的草稿", attachments: [], skills: [] },
    },
    { idempotencyKey: expect.any(String) },
  );
  expect(profile).not.toHaveBeenCalled();
  expect(legacySettings).not.toHaveBeenCalled();
  await screen.unmount();
  query.clear();
});


it("已有任务切换模型后可重试读取思考选项，发送时一并提交所选档位", async () => {
  const { screen, query, ref, props, config, submit } = await renderComposer(false, true);
  vi.mocked(props.client.previewAcpConfig!).mockRejectedValueOnce(new Error("offline"));
  await screen.getByRole("button", { name: "模型一", exact: true }).click();
  await screen.getByRole("option", { name: /模型二/ }).click();
  await screen.getByRole("button", { name: "重试加载选项" }).click();
  const reasoning = screen.getByRole("button", { name: "推理强度" });
  await expect.element(reasoning).toHaveTextContent("low");
  await reasoning.click();
  await screen.getByRole("menuitemradio", { name: "medium", exact: true }).click();
  await expect.element(reasoning).toHaveTextContent("medium");
  expect(config).not.toHaveBeenCalled();
  await expect(ref.current?.submitCurrent()).resolves.toBe(true);
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    "project-1",
    expect.objectContaining({ configOverrides: { "native-model": "two", reasoning_effort: "medium" } }),
    expect.anything(),
  );
  await screen.unmount();
  query.clear();
});

it("跨 Agent 发送需确认，取消保留草稿，确认打开新任务", async () => {
  const { screen, query, ref, props, config, submit } = await renderComposer(false, true);
  const editor = screen.getByRole("textbox");
  await screen.getByRole("button", { name: "模型一", exact: true }).click();
  await screen.getByRole("tab", { name: "antigravity", exact: true }).click();
  await screen.getByRole("option", { name: /Gemini/ }).click();
  await expect.element(screen.getByRole("button", { name: "接续到 antigravity", exact: true })).toBeVisible();
  const rejected = ref.current?.submitCurrent();
  await expect.element(screen.getByRole("alertdialog")).toBeVisible();
  expect(submit).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "取消", exact: true }).click();
  await expect(rejected).resolves.toBe(false);
  await expect.element(editor).toHaveValue("未发送的草稿");
  const confirmed = ref.current?.submitCurrent();
  await screen.getByRole("button", { name: "创建并发送", exact: true }).click();
  await expect(confirmed).resolves.toBe(true);
  expect(submit).toHaveBeenCalledExactlyOnceWith("project-1", expect.objectContaining({
    type: "acp-prompt", engine: "acp-antigravity-acp", continuationSourceTaskId: "task-1",
    initialConfig: null, configOverrides: { "target-model": "gemini" },
    input: { type: "prompt", text: "未发送的草稿", attachments: [], skills: [] },
  }), { idempotencyKey: expect.any(String) });
  expect(config).not.toHaveBeenCalled();
  expect(props.onTaskStarted).toHaveBeenCalledWith(expect.objectContaining({ id: "continuation-1" }),
    expect.anything(), expect.anything(), undefined, [], expect.anything(), expect.anything());
  await screen.unmount();
  query.clear();
});
