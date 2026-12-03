import { useTaskPromptSubmission } from "@codexly/ui/core/task-prompt-submission";
import {
  useCallback,
  useLayoutEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import type { PromptInputAttachment } from "../../../shared/components/agent/prompt-input.js";
import type { createProjectTodoBinding } from "../project-todo-binding.js";
import {
  isPromptSkillContentEmpty,
  type PromptSkillContent,
  type PromptSkillEditorHandle,
} from "./prompt-skill-editor.js";

export function useComposerInputReset({
  binding,
  handleAttachmentsChange,
  historyDraftRef,
  replacePromptContent,
  setAttachments,
  setHistoryIndex,
  setPromptContent,
  skillEditorRef,
}: Readonly<{
  binding: ReturnType<typeof createProjectTodoBinding>;
  handleAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  historyDraftRef: RefObject<PromptSkillContent>;
  replacePromptContent: (content: PromptSkillContent) => void;
  setAttachments: Dispatch<SetStateAction<readonly PromptInputAttachment[]>>;
  setHistoryIndex: Dispatch<SetStateAction<number | null>>;
  setPromptContent: Dispatch<SetStateAction<PromptSkillContent>>;
  skillEditorRef: RefObject<PromptSkillEditorHandle | null>;
}>) {
  const clearComposerInput = useCallback(() => {
    setPromptContent([]);
    setHistoryIndex(null);
    historyDraftRef.current = [];
    setAttachments([]);
    skillEditorRef.current?.replace([]);
    // 编辑器同步完成后再删持久草稿，避免变更回调重新写入旧内容。
    binding.clear();
  }, [binding, historyDraftRef, setAttachments, setHistoryIndex, setPromptContent, skillEditorRef]);

  const submissionError = useTaskPromptSubmission(binding.scope)?.error;
  useLayoutEffect(() => {
    if (!submissionError || !isPromptSkillContentEmpty(skillEditorRef.current?.getContent() ?? []))
      return;
    const restored = binding.read();
    // 同一任务重新挂载后也能收到迟到的失败；读取所属草稿，且不覆盖编辑器中的新输入。
    replacePromptContent(restored.content);
    setAttachments(restored.attachments);
  }, [binding, replacePromptContent, setAttachments, skillEditorRef, submissionError]);

  const restoreComposerInput = useCallback(
    (content: PromptSkillContent, files: readonly PromptInputAttachment[], visible = true) => {
      const current = binding.read();
      if (!isPromptSkillContentEmpty(current.content) || current.attachments.length > 0) return;
      // 清空输入时释放了原浏览器预览，失败恢复后以仍在内存的 File 重建预览。
      const attachments = files.map((file) =>
        file.source === "browser" && file.previewUrl.startsWith("blob:")
          ? { ...file, previewUrl: URL.createObjectURL(file.file) }
          : file,
      );
      if (visible) {
        replacePromptContent(content);
        handleAttachmentsChange(attachments);
      } else {
        // 请求仍持有发送时的绑定。切走后只恢复该任务的存储，避免改写当前输入框。
        binding.update(() => ({ content, attachments }));
      }
    },
    [binding, handleAttachmentsChange, replacePromptContent],
  );

  return { clearComposerInput, restoreComposerInput } as const;
}
