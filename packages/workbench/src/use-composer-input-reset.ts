import { useTaskPromptSubmission } from "@codexly/ui/core/task-prompt-submission";
import {
  useEffectEvent,
  useLayoutEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import type { PromptInputAttachment } from "@codexly/ui/agent/prompt-input-context";
import type { createProjectTodoBinding } from "@codexly/ui/core/project-todo-binding";
import {
  isPromptSkillContentEmpty,
  type PromptSkillContent,
} from "@codexly/frontend-core/prompt-content";
import type { PromptSkillEditorHandle } from "@codexly/ui/core/prompt-skill-editor";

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
  const clearComposerInput = (
    sent?: PromptSkillContent,
    files?: readonly PromptInputAttachment[],
  ) => {
    if (sent !== undefined) {
      // 请求闭包保留发送时的草稿绑定。切换任务或继续输入后，迟到的回执不能删除新的草稿。
      // 读取编辑器时会同步尚未派发 input 事件的原生编辑，必须在读取缓存之前完成。
      const visible = skillEditorRef.current?.getContent();
      const current = binding.read();
      if (
        current.content !== sent ||
        (files &&
          (files.length !== current.attachments.length ||
            files.some((file, i) => file.id !== current.attachments[i]?.id)))
      )
        return;
      if (visible !== sent) {
        binding.clear();
        return;
      }
    }
    setPromptContent([]);
    setHistoryIndex(null);
    historyDraftRef.current = [];
    setAttachments([]);
    skillEditorRef.current?.replace([]);
    // 编辑器同步完成后再删持久草稿，避免变更回调重新写入旧内容。
    binding.clear();
  };

  const submissionError = useTaskPromptSubmission(binding.scope)?.error;
  const replaceRestoredContent = useEffectEvent(replacePromptContent);
  useLayoutEffect(() => {
    if (!submissionError || !isPromptSkillContentEmpty(skillEditorRef.current?.getContent() ?? []))
      return;
    const restored = binding.read();
    // 同一任务重新挂载后也能收到迟到的失败；读取所属草稿，且不覆盖编辑器中的新输入。
    replaceRestoredContent(restored.content);
    setAttachments(restored.attachments);
  }, [binding, setAttachments, skillEditorRef, submissionError]);

  const restoreComposerInput = (
    content: PromptSkillContent,
    files: readonly PromptInputAttachment[],
    visible = true,
  ) => {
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
  };

  return { clearComposerInput, restoreComposerInput } as const;
}
