import type { AgentAttachment } from "@codexly/protocol";
import { createPromptUploader } from "@codexly/ui/core/task-prompt-submission";

import type {
  PromptInputAttachment,
  PromptInputMessage,
} from "../../../shared/components/agent/prompt-input.js";
import type { AsyncActionLock } from "../../../shared/utils/async-action-lock.js";
import type { CodexlyMutationClient } from "../../projects/project-queries.js";
import type { ProjectTodoStore } from "../project-todo-store.js";
import { persistPromptAttachments } from "./workbench-composer-contracts.js";
import type { PromptSkillContent, PromptSkillEditorHandle } from "./prompt-skill-editor.js";

type ProjectTodoComposerActionsOptions = Readonly<{
  actionLock: AsyncActionLock;
  attachments: readonly PromptInputAttachment[];
  clearComposerInput: () => void;
  client: Pick<CodexlyMutationClient, "uploadAttachment">;
  editingTodoId: string | undefined;
  fallbackError: string;
  hasComposerInput: boolean;
  isCurrentScope: (scope: string) => boolean;
  isSubmitting: boolean;
  onEditingComplete: () => void;
  projectId: string;
  projectTodos: ProjectTodoStore;
  promptContent: PromptSkillContent;
  routeScope: string;
  setIsSubmitting: (submitting: boolean) => void;
  setMutationError: (error: Error | null) => void;
  skillEditorRef: Readonly<{ current: PromptSkillEditorHandle | null }>;
  submitPrompt: (message: PromptInputMessage) => Promise<boolean>;
  attachmentUploadPromises?: Readonly<{ current: Map<string, Promise<AgentAttachment>> }>;
  uploadAttempts?: Readonly<{ current: Map<string, string> }>;
  uploadedAttachments?: Readonly<{ current: Map<string, AgentAttachment> }>;
}>;

export function createProjectTodoComposerActions({
  actionLock,
  attachments,
  clearComposerInput,
  client,
  editingTodoId,
  fallbackError,
  hasComposerInput,
  isCurrentScope,
  isSubmitting,
  onEditingComplete,
  projectId,
  projectTodos,
  promptContent,
  routeScope,
  setIsSubmitting,
  setMutationError,
  skillEditorRef,
  submitPrompt,
  attachmentUploadPromises = { current: new Map() },
  uploadAttempts = { current: new Map() },
  uploadedAttachments = { current: new Map() },
}: ProjectTodoComposerActionsOptions) {
  const save = async () => {
    if (!hasComposerInput || isSubmitting) return;
    await actionLock.run(async () => {
      setIsSubmitting(true);
      setMutationError(null);
      try {
        const persistedAttachments = await persistPromptAttachments(
          projectId,
          attachments,
          createPromptUploader(
            { attachmentUploadPromises, uploadAttempts, uploadedAttachments },
            (input, idempotencyKey) =>
              client.uploadAttachment(projectId, input, { idempotencyKey }),
          ),
        );
        const draft = {
          attachments: persistedAttachments,
          content: skillEditorRef.current?.getContent() ?? promptContent,
        };
        if (editingTodoId === undefined) {
          await projectTodos.create(projectId, draft);
          if (isCurrentScope(routeScope)) clearComposerInput();
        } else {
          await projectTodos.save(projectId, editingTodoId, draft);
          if (isCurrentScope(routeScope)) onEditingComplete();
        }
      } catch (error) {
        if (isCurrentScope(routeScope)) {
          setMutationError(error instanceof Error ? error : new Error(fallbackError));
        }
      } finally {
        if (isCurrentScope(routeScope)) setIsSubmitting(false);
      }
    });
  };

  const submit = async (message: PromptInputMessage) => {
    const submitted = await submitPrompt(message);
    if (submitted && editingTodoId !== undefined) {
      await projectTodos.remove(projectId, editingTodoId);
      onEditingComplete();
    }
  };

  return { save, submit };
}
