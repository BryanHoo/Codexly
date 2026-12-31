import { useComposerQueue as useQueue } from "@codexly/ui/core/use-composer-queue";
import type { PromptInputAttachment } from "../../../shared/components/agent/prompt-input.js";
import {
  createPromptSkillContentFromSubmission,
  serializePromptSkillContent,
  type PromptSkillContent,
  type PromptSkillEditorHandle,
} from "../components/prompt-skill-editor.js";

type ComposerQueueOptions = Omit<Parameters<typeof useQueue>[0], "applyEdit"> & {
  handleAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  replacePromptContent: (content: PromptSkillContent, cursorOffset?: number) => void;
  skillEditorRef: { current: PromptSkillEditorHandle | null };
};
export function useComposerQueue(options: ComposerQueueOptions) {
  return useQueue({
    ...options,
    applyEdit({ text, skills, files }) {
      const content = createPromptSkillContentFromSubmission(text, skills);
      const cursor = serializePromptSkillContent(content).length;
      options.replacePromptContent(content, cursor);
      options.handleAttachmentsChange(files);
      options.skillEditorRef.current?.focus(cursor);
    },
  });
}
