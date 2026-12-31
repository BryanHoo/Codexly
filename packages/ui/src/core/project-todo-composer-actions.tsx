import type {
  AgentAttachment,
  PromptDocumentPart,
  AgentAttachmentUploadResponse,
} from "@codexly/protocol";
import { createPromptUploader, createPromptAttachmentHelpers } from "./task-prompt-submission.js";
import type { PromptInputAttachment, PromptInputMessage } from "../agent/prompt-input-context.js";
import type { AsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import type { ProjectTodoStore } from "./project-todo-store.js";

type PromptSkillContent = readonly PromptDocumentPart[];
type PromptSkillEditorHandle = Readonly<{ getContent: () => PromptSkillContent }>;
const isPromptSkillContentEmpty = (content: PromptSkillContent) =>
  content.every((part) => part.type === "text" && !part.text.trim());

type ProjectTodoComposerActionsOptions = Readonly<{
  actionLock: AsyncActionLock;
  attachmentUploadPromises: Readonly<{
    current: Map<string, Promise<AgentAttachment>>;
  }>;
  attachments: readonly PromptInputAttachment[];
  clearComposerInput: () => void;
  client: {
    uploadAttachment(
      projectId: string,
      input: { content: File; kind: AgentAttachment["kind"]; name: string },
      options: { idempotencyKey: string },
    ): Promise<AgentAttachmentUploadResponse>;
  };
  editingTodoId: string | undefined;
  fallbackErrors: Readonly<{
    attachmentUpload: string;
    saveTodo: string;
  }>;
  hasComposerInput: boolean;
  isCurrentScope: (scope: string) => boolean;
  isSubmitting: boolean;
  onAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  onEditingComplete: () => void;
  onPromptChange: (
    content: PromptSkillContent,
    serializedText: string,
    cursorOffset: number,
  ) => void;
  projectTodos: ProjectTodoStore;
  projectId: string;
  promptContent: PromptSkillContent;
  routeScope: string;
  setIsSubmitting: (submitting: boolean) => void;
  setMutationError: (error: Error | null) => void;
  skillEditorRef: Readonly<{ current: PromptSkillEditorHandle | null }>;
  submitPrompt: (message: PromptInputMessage) => Promise<boolean>;
  uploadAttempts: Readonly<{ current: Map<string, string> }>;
  uploadedAttachments: Readonly<{ current: Map<string, AgentAttachment> }>;
}>;

function hasSameAttachmentSelection(
  left: readonly Readonly<{ id: string; source: string }>[],
  right: readonly Readonly<{ id: string; source: string }>[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (attachment, index) =>
        attachment.id === right[index]?.id && attachment.source === right[index].source,
    )
  );
}

export function createProjectTodoComposerActions({
  actionLock,
  attachmentUploadPromises,
  attachments,
  clearComposerInput,
  client,
  editingTodoId,
  fallbackErrors,
  hasComposerInput,
  isCurrentScope,
  isSubmitting,
  onAttachmentsChange,
  onEditingComplete,
  onPromptChange,
  projectTodos,
  projectId,
  promptContent,
  routeScope,
  setIsSubmitting,
  setMutationError,
  skillEditorRef,
  submitPrompt,
  uploadAttempts,
  uploadedAttachments,
}: ProjectTodoComposerActionsOptions) {
  const { persistPromptAttachments } = createPromptAttachmentHelpers(
    (project, id) => projectTodos.client.getProjectAttachmentUrl(project, id),
    (project, task, id) => projectTodos.client.getTaskAttachmentUrl(project, task, id),
  );
  const persist = (files: readonly PromptInputAttachment[]) =>
    persistPromptAttachments(
      projectId,
      files,
      createPromptUploader(
        { attachmentUploadPromises, uploadAttempts, uploadedAttachments },
        (input, idempotencyKey) => client.uploadAttachment(projectId, input, { idempotencyKey }),
      ),
    );

  const changeAttachments = (files: readonly PromptInputAttachment[]) => {
    onAttachmentsChange(files);
    const draftId = editingTodoId;
    if (draftId !== undefined && files.length === 0 && isPromptSkillContentEmpty(promptContent)) {
      projectTodos.discardWorking(projectId, draftId);
      onEditingComplete();
      return;
    }
    if (draftId === undefined || !files.some((attachment) => attachment.source === "browser")) {
      return;
    }
    if (projectTodos.readWorking(projectId, draftId) === undefined) return;
    // 选择后立即稳定化浏览器附件，工作副本可跨任务和重启继续恢复。
    void persist(files)
      .then((persisted) => {
        const current = projectTodos.readWorking(projectId, draftId);
        if (current === undefined || !hasSameAttachmentSelection(current.attachments, files))
          return;
        if (isCurrentScope(routeScope)) onAttachmentsChange(persisted);
        else projectTodos.updateWorking(projectId, draftId, { ...current, attachments: persisted });
      })
      .catch((error: unknown) => {
        if (isCurrentScope(routeScope))
          setMutationError(
            error instanceof Error ? error : new Error(fallbackErrors.attachmentUpload),
          );
      });
  };

  const changePrompt = (
    content: PromptSkillContent,
    serializedText: string,
    cursorOffset: number,
  ) => {
    onPromptChange(content, serializedText, cursorOffset);
    if (
      editingTodoId !== undefined &&
      attachments.length === 0 &&
      isPromptSkillContentEmpty(content)
    ) {
      projectTodos.discardWorking(projectId, editingTodoId);
      onEditingComplete();
    }
  };

  const save = async () => {
    if (!hasComposerInput || isSubmitting) return;
    await actionLock.run(async () => {
      setIsSubmitting(true);
      setMutationError(null);
      try {
        // 上传期间用户可能切换任务，先捕获本次保存的正文，不能随后读取另一编辑器的内容。
        const content = skillEditorRef.current?.getContent() ?? promptContent;
        const draft = { attachments: await persist(attachments), content };
        if (editingTodoId === undefined) {
          await projectTodos.create(projectId, draft);
          if (isCurrentScope(routeScope)) clearComposerInput();
        } else {
          await projectTodos.save(projectId, editingTodoId, draft);
          if (isCurrentScope(routeScope)) onEditingComplete();
        }
      } catch (error) {
        if (isCurrentScope(routeScope)) {
          setMutationError(error instanceof Error ? error : new Error(fallbackErrors.saveTodo));
        }
      } finally {
        if (isCurrentScope(routeScope)) setIsSubmitting(false);
      }
    });
  };

  const submit = async (message: PromptInputMessage) => {
    const submitted = await submitPrompt(message);
    if (submitted && editingTodoId !== undefined) {
      // 发送成功后清理旧待办失败也不能触发第二次发送。
      try {
        await projectTodos.remove(projectId, editingTodoId);
      } catch (error) {
        projectTodos.onError?.(error);
      }
      if (isCurrentScope(routeScope)) onEditingComplete();
    }
  };

  return { changeAttachments, changePrompt, save, submit };
}
