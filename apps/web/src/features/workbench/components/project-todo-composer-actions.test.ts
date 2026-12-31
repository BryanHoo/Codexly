import { describe, expect, it, vi } from "vitest";

import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { createTodoTestStore } from "@codexly/ui/core/project-todo.test-support";
import { createProjectTodoComposerActions } from "@codexly/ui/core/project-todo-composer-actions";

async function createActions(
  submitPrompt = vi.fn(() => Promise.resolve(true)),
  attachments: Parameters<typeof createProjectTodoComposerActions>[0]["attachments"] = [],
  uploadAttachment = vi.fn(),
) {
  const store = createTodoTestStore();
  await store.create("project-a", {
    attachments: [],
    content: [{ text: "已保存内容", type: "text" }],
  });
  store.updateWorking("project-a", "todo-a", {
    attachments: [],
    content: [{ text: "待保存内容", type: "text" }],
  });
  const onEditingComplete = vi.fn();
  const onPromptChange = vi.fn();
  const actions = createProjectTodoComposerActions({
    actionLock: createAsyncActionLock(),
    attachmentUploadPromises: { current: new Map() },
    attachments,
    clearComposerInput: vi.fn(),
    client: { uploadAttachment },
    editingTodoId: "todo-a",
    fallbackErrors: {
      attachmentUpload: "附件上传失败",
      saveTodo: "草稿保存失败",
    },
    hasComposerInput: true,
    isCurrentScope: () => true,
    isSubmitting: false,
    onAttachmentsChange: vi.fn(),
    onEditingComplete,
    onPromptChange,
    projectTodos: store,
    projectId: "project-a",
    promptContent: [{ text: "待保存内容", type: "text" }],
    routeScope: "project-a:task-a",
    setIsSubmitting: vi.fn(),
    setMutationError: vi.fn(),
    skillEditorRef: { current: null },
    submitPrompt,
    uploadAttempts: { current: new Map() },
    uploadedAttachments: { current: new Map() },
  });
  return { actions, onEditingComplete, onPromptChange, store, submitPrompt };
}

describe("project todo composer actions", () => {
  it("updates the saved version only through the explicit save action", async () => {
    const { actions, onEditingComplete, store } = await createActions();

    expect(store.read("project-a", "todo-a")?.draft.content).toEqual([
      { text: "已保存内容", type: "text" },
    ]);

    await actions.save();

    expect(store.read("project-a", "todo-a")?.draft.content).toEqual([
      { text: "待保存内容", type: "text" },
    ]);
    expect(store.readWorking("project-a", "todo-a")).toBeUndefined();
    expect(onEditingComplete).toHaveBeenCalledOnce();
  });

  it("removes a restored draft only after a successful submission", async () => {
    const failed = await createActions(vi.fn(() => Promise.resolve(false)));
    await failed.actions.submit({ files: [], text: "发送" });
    expect(failed.store.read("project-a", "todo-a")).toBeDefined();

    const succeeded = await createActions();
    await succeeded.actions.submit({ files: [], text: "发送" });
    expect(succeeded.store.read("project-a", "todo-a")).toBeUndefined();
    expect(succeeded.onEditingComplete).toHaveBeenCalledOnce();
  });

  it("exits draft editing and discards the working copy when the composer is cleared", async () => {
    const { actions, onEditingComplete, onPromptChange, store } = await createActions();

    actions.changePrompt([], "", 0);

    expect(onPromptChange).toHaveBeenCalledWith([], "", 0);
    expect(store.readWorking("project-a", "todo-a")).toBeUndefined();
    expect(store.read("project-a", "todo-a")?.draft.content).toEqual([
      { text: "已保存内容", type: "text" },
    ]);
    expect(onEditingComplete).toHaveBeenCalledOnce();
  });

  it("reuses an in-flight browser attachment upload when save follows selection", async () => {
    const attachment = {
      file: new File(["draft"], "draft.txt", { type: "text/plain" }),
      id: "browser-a",
      kind: "file" as const,
      mediaType: "text/plain",
      name: "draft.txt",
      previewUrl: "blob:todo-a",
      size: 5,
      source: "browser" as const,
    };
    let resolveUpload: ((value: { attachment: never }) => void) | undefined;
    const uploadAttachment = vi.fn(
      () =>
        new Promise<{ attachment: never }>((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const { actions } = await createActions(
      vi.fn(() => Promise.resolve(true)),
      [attachment],
      uploadAttachment,
    );

    actions.changeAttachments([attachment]);
    const savePromise = actions.save();
    await vi.waitFor(() => {
      expect(uploadAttachment).toHaveBeenCalledOnce();
    });
    resolveUpload?.({
      attachment: {
        id: "host-a",
        kind: "file",
        mediaType: "text/plain",
        name: "draft.txt",
        size: 5,
      } as never,
    });
    await savePromise;

    expect(uploadAttachment).toHaveBeenCalledOnce();
  });
});
