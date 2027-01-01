import type { AgentModel, AgentTaskSettings } from "@/protocol/index.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import type { TaskRuntimeView } from "@codexly/client/runtime/use-task-runtime";
import { createTodoTestStore } from "@codexly/ui/core/project-todo.test-support";
import { createComposerTurnOptions } from "@codexly/workbench/workbench-composer-contracts";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { PromptSkillEditor } from "@codexly/ui/core/prompt-skill-editor";
import { useComposerSession } from "@codexly/workbench/workbench-composer-session";

const settings: AgentTaskSettings = {
  model: "default-model", reasoningEffort: "low", approvalPolicy: "on-request",
  approvalsReviewer: "user", sandboxMode: "workspace-write",
};
const models: AgentModel[] = ["default-model", "thread-model"].map((id) => ({
  id, displayName: id, description: "", isDefault: id === "default-model",
  inputModalities: ["text"], defaultReasoningEffort: "medium",
  supportedReasoningEfforts: ["low", "medium", "high"].map((effort) => ({ id: effort, description: effort })),
}));
const client = {} as Parameters<typeof useComposerSession>[0]["client"];
const projectDraftStore = createTodoTestStore();

function runtime(model: string | null, reasoningEffort: string | null): TaskRuntimeView {
  return {
    activeTurnId: undefined, connectionState: "connected", error: null,
    hasOlderHistory: false, isLoadingOlderHistory: false, isPending: false,
    itemStructureRevision: 0, loadOlderHistory: async () => undefined,
    olderHistoryError: null, readSnapshot: () => undefined, store: undefined,
    metadata: {
      id: "task-a", settings, threadConfiguration: { model, reasoningEffort },
      contextUsage: null, goal: null, status: "idle",
      title: "任务",
    },
  };
}

function Harness({ currentRuntime, onSend }: Readonly<{
  currentRuntime: TaskRuntimeView;
  onSend: (settings: AgentTaskSettings) => void;
}>) {
  const session = useComposerSession({
    language:"zh-CN", t:(key)=>key, notifyActionError:vi.fn(),
    capabilities: undefined, composerDraftId: undefined, client,
    editingTodoId: undefined, gitStatus: undefined, models,
    initialDraft: undefined, onSubmissionStateChange: undefined,
    projectId: "project-a", projectPath: "/work", projectToolsEnabled: false,
    projectTodos:projectDraftStore, runtime: currentRuntime, settings, skills: [], taskId: currentRuntime.metadata?.id,
  });
  return <>
    <output>{session.selectedModel?.id}:{session.selectedReasoningEffort}</output>
    <button onClick={() => session.setSettingsOverride({ scope: session.routeScope, settings })}>手动选择</button>
    <button onClick={() => onSend(createComposerTurnOptions(
      session.activeSettings ?? settings, session.selectedModel!.id, session.selectedReasoningEffort, undefined, false,
    ))}>发送</button>
  </>;
}

test("restores thread model and effort into the next submission, preserving manual changes on refresh", async () => {
  const onSend = vi.fn();
  const queryClient = new QueryClient();
  const view = (currentRuntime: TaskRuntimeView) => <QueryClientProvider client={queryClient}>
    <Harness currentRuntime={currentRuntime} onSend={onSend} />
  </QueryClientProvider>;
  await using screen = await render(view(runtime("thread-model", "high")));
  await expect.element(screen.getByText("thread-model:high", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "发送" }).click();
  expect(onSend).toHaveBeenLastCalledWith({ ...settings, model: "thread-model", reasoningEffort: "high" });
  await screen.getByRole("button", { name: "手动选择" }).click();
  await screen.rerender(view(runtime("thread-model", "medium")));
  await expect.element(screen.getByText("default-model:low", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "发送" }).click();
  expect(onSend).toHaveBeenLastCalledWith(settings);
  const nextRuntime = runtime("thread-model", "high");
  await screen.rerender(view({ ...nextRuntime, metadata: { ...nextRuntime.metadata!, id: "task-b" } }));
  await expect.element(screen.getByText("thread-model:high", { exact: true })).toBeVisible();
});

test.each([
  [null, null, "default-model:low"],
  ["thread-model", "unsupported", "thread-model:medium"],
  ["unavailable-model", "high", "default-model:high"],
] as const)("validates restored model availability and effort (%s, %s)", async (model, effort, expected) => {
  await using screen = await render(<QueryClientProvider client={new QueryClient()}>
    <Harness currentRuntime={runtime(model, effort)} onSend={vi.fn()} />
  </QueryClientProvider>);
  await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
});

test("仅启用 ACP 时仍可从授权项目插入文件引用，光标留在分隔空格之后", async () => {
  const file = { name: "guide.md", path: "docs/guide.md", rootId: "root", rootPath: "/work" };
  const searchClient = {
    searchProjectFiles: async () => ({ data: [file] }),
    stopProjectFileSearch: async () => undefined,
  } as unknown as typeof client;
  function FileComposer() {
    const session = useComposerSession({
    language:"zh-CN", t:(key)=>key, notifyActionError:vi.fn(),
      capabilities: undefined, composerDraftId: undefined, client: searchClient,
      editingTodoId: undefined, gitStatus: undefined, models,
      initialDraft: undefined, onSubmissionStateChange: undefined,
      projectId: "project-files", projectPath: "/work", projectToolsEnabled: true,
      projectTodos: projectDraftStore, runtime: undefined, settings, skills: [], taskId: undefined,
    });
    return <>
      <PromptSkillEditor content={session.promptContent} onChange={session.handlePromptChange}
        placeholder="输入" ref={session.skillEditorRef} scope={session.composerScope} skills={[]} />
      {session.fileSearchResults.map((entry) =>
        <button key={entry.path} onClick={() => session.selectFileReference(entry)}>{entry.path}</button>)}
    </>;
  }
  await using screen = await render(
    <SelectedEnginesContext.Provider value={["acp-fixture"]}>
      <QueryClientProvider client={new QueryClient()}><FileComposer /></QueryClientProvider>
    </SelectedEnginesContext.Provider>,
  );
  const editor = screen.getByRole("textbox");
  await editor.fill("@gu");
  await screen.getByRole("button", { name: file.path }).click();
  const expected = "@/work/docs/guide.md ";
  await expect.element(editor).toHaveValue(expected);
  expect((editor.element() as HTMLTextAreaElement).selectionStart).toBe(expected.length);
});
