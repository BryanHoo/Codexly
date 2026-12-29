import { createRef } from "react";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { WorkbenchComposer } from "../../src/features/workbench/components/workbench-composer.js";
import type {
  WorkbenchComposerProps,
  WorkbenchComposerHandle,
} from "../../src/features/workbench/components/workbench-composer-contracts.js";
import { ComposerDraftProvider } from "../../src/features/workbench/composer-draft-context.js";
import { ProjectDraftProvider } from "../../src/features/workbench/project-draft-context.js";
import { i18n } from "../../src/i18n/i18n.js";
import { createTaskStore } from "../../src/features/conversation/runtime/task-store.js";
import { createResponse } from "../../../apps/web/src/features/conversation/runtime/task-store.test-support.js";
import { selectTaskRuntimeMetadata } from "@codexly/frontend-core/task-view-selectors";
import type { AcpSessionState } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

it.each([false, true])("实际输入框按任务元数据或运行时能力接入 ACP：%s", async (fromCapability) => {
  await i18n.changeLanguage("zh-CN");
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
    ],
    availableCommands: [],
  };
  const store = createTaskStore({ projectId: "project-1", taskId: "task-1" });
  const engine = fromCapability ? "codex" : "acp-antigravity-acp";
  const response = createResponse({ acpSession: initial, engine });
  const { settings: _legacySettings, ...snapshot } = response.snapshot;
  store.getState().hydrate({ ...response, snapshot: { ...snapshot, runtime: "acp" } });
  const config = vi.fn();
  const submit = vi.fn((..._args: unknown[]) =>
    Promise.resolve({
      id: "new-turn",
      status: "running",
      items: [],
      startedAt: null,
      completedAt: null,
      error: null,
    }),
  );
  const profile = vi.fn(),
    legacySettings = vi.fn();
  const cancel = vi.fn(async () => null),
    add = vi.fn(async () => ({
      queuedSubmission: {
        id: "q",
        status: "queued",
        text: "排队消息",
        skills: [],
        attachments: [],
        clientUserMessageId: "m",
      },
    })),
    legacy = vi.fn();
  const client = {
    interruptAcpTurn: cancel,
    addAcpQueuedSubmission: add,
    interruptTurn: legacy,
    addQueuedSubmission: legacy,
    steerTurn: legacy,
    submitPrompt: legacy,
    getAcpSessionState: vi.fn(),
    setAcpSessionConfig: config,
    startConfiguredAcpPrompt: submit,
    listAcpQueuedSubmissions: () => Promise.resolve({ data: [] }),
    getEngineProfile: profile,
    readProviderConnection: profile,
  };
  const ref = createRef<WorkbenchComposerHandle>();
  const props: WorkbenchComposerProps = {
    client: client as unknown as WorkbenchComposerProps["client"],
    composerRef: ref,
    capabilities: {
      ...(fromCapability ? { runtime: "acp" as const } : {}),
      provider: engine,
      feedback: { upload: false },
      goals: { clear: false, read: false, update: false },
      skills: { list: false, use: false },
      tasks: { fork: false, list: true, read: true, start: true },
      turns: { compact: false, interrupt: true, review: false, start: true, steer: true },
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
    onOpenProjectPath: vi.fn(),
    onProjectRootChange: vi.fn(),
    onTaskStarted: vi.fn(),
    projectId: "project-1",
    projectName: "项目",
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
      writeAccess: "writable",
      store,
      metadata: fromCapability ? undefined : selectTaskRuntimeMetadata(store.getState()),
      activeTurnId: undefined,
      connectionState: "connected",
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
  await using screen = await render(
    <QueryClientProvider client={query}>
      <TooltipProvider>
        <ProjectDraftProvider>
          <ComposerDraftProvider>
            <WorkbenchComposer {...props} />
          </ComposerDraftProvider>
        </ProjectDraftProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const editor = screen.getByRole("textbox");
  await expect.element(editor).toHaveValue("未发送的草稿");
  // 仅更新任务 store，模拟 Agent 在输入框挂载后推送清单；属性中的快照保持原值。
  const updateCommands = (sequence: number, availableCommands: AcpSessionState["availableCommands"]) =>
    store.getState().applyEvents([{
      version: 2, provider: engine, projectId: "project-1", taskId: "task-1",
      sessionId: "session-1", sequence, timestamp: "2026-11-26T00:00:00.000Z",
      type: "acp.session.updated", payload: { state: { ...initial, availableCommands } },
    }]);
  await editor.fill("/");
  updateCommands(100, [{ name: "plan", description: "Agent 计划" }]);
  const plan = screen.getByRole("option", { name: /\/plan/ });
  await expect.element(plan).toBeVisible();
  await expect.element(plan).toHaveTextContent(fromCapability ? "开启计划模式" : "任务说明（可选）");
  updateCommands(101, []);
  await expect.element(plan).not.toBeInTheDocument();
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
  submit.mockRejectedValueOnce(Object.assign(new Error("回执未知"), { code: "SUBMISSION_OUTCOME_UNKNOWN" }));
  await expect(ref.current?.submitCurrent()).resolves.toBe(false);
  await expect.element(editor).toHaveValue("未发送的草稿");
  await expect(ref.current?.submitCurrent()).resolves.toBe(true);
  const firstKey = submit.mock.calls[0]?.at(3);
  const nextKey = submit.mock.calls[1]?.at(3);
  expect(nextKey).toEqual(expect.any(String));
  expect(nextKey).not.toBe(firstKey);
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]?.with(3, nextKey));
  expect(submit).toHaveBeenCalledWith(
    "project-1",
    "task-1",
    { type: "prompt", text: "未发送的草稿", attachments: [], skills: [] },
    expect.any(String),
    undefined, undefined, undefined, { "native-model": "two" },
  );
  await screen.getByRole("button", { name: "停止", exact: true }).click();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("project-1", "task-1", "new-turn"));
  await editor.fill("排队消息");
  await expect(ref.current?.submitCurrent()).resolves.toBe(true);
  expect(add).toHaveBeenCalledWith(
    "project-1",
    "task-1",
    { type: "prompt", text: "排队消息", skills: [], attachments: [] },
    expect.any(String),
    { idempotencyKey: expect.any(String) },
  );
  expect(legacy).not.toHaveBeenCalled();
  expect(profile).not.toHaveBeenCalled();
  expect(legacySettings).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "模型二", exact: true }).click();
  await screen.rerender(
    <QueryClientProvider client={query}>
      <TooltipProvider>
        <ProjectDraftProvider>
          <ComposerDraftProvider>
            <WorkbenchComposer
              {...props}
              runtime={{ ...props.runtime!, writeAccess: "external" }}
            />
          </ComposerDraftProvider>
        </ProjectDraftProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await expect
    .element(screen.getByRole("option", { name: /模型一/ }))
    .toHaveAttribute("aria-disabled", "true");
  await screen.unmount();
  query.clear();
});
