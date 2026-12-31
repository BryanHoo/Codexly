import { useGenerationEnabled } from "@codexly/ui/core/use-application-settings";
import type { WorkbenchComposerProps } from "./workbench-composer-contracts.js";
import { resolveComposerSubmitAction } from "../composer-state.js";
import type { ComposerDraft } from "@codexly/ui/core/project-todo-store";
import { createElement } from "react";
import { PromptOptimizationButton } from "@codexly/ui/core/prompt-optimization-button";
import {
  createPromptSkillContent,
  serializePromptSkillContent,
  recognizePromptSkillReferences,
} from "./prompt-skill-content.js";
import { createMessageEditDraftAction } from "@codexly/frontend-core/message-edit-draft";
import type { AgentSkill } from "@codexly/protocol";
import { createFollowupDraftAction } from "@codexly/frontend-core/followup-draft";
import type { useComposerSession } from "./workbench-composer-session.js";

function createComposerFollowup(session: ReturnType<typeof useComposerSession>) {
  return createFollowupDraftAction({
    disabled: session.draftInputDisabled,
    read: () => session.skillEditorRef.current?.getContent() ?? session.promptContent,
    replace: session.replacePromptContent,
    // 编辑器现有 focus 会展开所属分屏输入框，不操作其他聊天的 DOM。
    focus: () => session.skillEditorRef.current?.focus(),
  });
}

function createMessageEdit(
  session: ReturnType<typeof useComposerSession>,
  skills: readonly AgentSkill[],
) {
  return createMessageEditDraftAction({
    disabled: session.draftInputDisabled,
    skills,
    replace: (content) => {
      session.setPromptHistoryIndex(null);
      session.closeCommandMenu();
      session.closeFileMenu();
      // 不改变附件和发送设置；正文替换及草稿持久化复用现有编辑器入口。
      session.replacePromptContent(content);
    },
    focus: () => session.skillEditorRef.current?.focus(),
  });
}

export function createComposerDraftActions(
  session: ReturnType<typeof useComposerSession>,
  skills: readonly AgentSkill[],
  initialDraft?: ComposerDraft,
  configChanged?: boolean,
) {
  return {
    hasDraftChanges: () =>
      configChanged === true ||
      (initialDraft !== undefined &&
        (session.promptContent !== initialDraft.content ||
          session.attachments !== initialDraft.attachments)),

    insertFollowup: createComposerFollowup(session),
    editMessage: createMessageEdit(session, skills),
  };
}

/** 共享按钮只接受字符串；平台适配负责正文、Skill 和持久草稿的同步替换。 */
export function optimizeButton(
  session: ReturnType<typeof useComposerSession>,
  client: {
    optimizePrompt?: (
      projectId: string,
      text: string,
      options?: Readonly<{ signal?: AbortSignal }>,
    ) => Promise<{ text: string }>;
  },
  projectId: string,
  skills: readonly AgentSkill[],
  language: string,
) {
  const generate = client.optimizePrompt?.bind(client);
  if (!generate) return undefined;
  return createElement(PromptOptimizationButton, {
    language,
    scope: session.composerScope,
    text: serializePromptSkillContent(session.promptContent),
    disabled: session.draftInputDisabled || session.isSubmitting,
    generate: (text, signal) => generate(projectId, text, { signal }),
    replace: (text) => {
      session.closeCommandMenu();
      session.closeFileMenu();
      session.replacePromptContent(
        recognizePromptSkillReferences(createPromptSkillContent(text), skills),
      );
      session.skillEditorRef.current?.focus();
    },
    onError: session.setMutationError,
  });
}

export function composerAction(
  editingId: string | undefined,
  { state, canSteer }: Pick<ReturnType<typeof useComposerSession>, "state" | "canSteer">,
  hasInput: boolean,
  behavior: Parameters<typeof resolveComposerSubmitAction>[2],
) {
  return editingId === undefined
    ? resolveComposerSubmitAction(state, hasInput, behavior, canSteer)
    : "queue";
}

export function useOptimizeButton(
  session: ReturnType<typeof useComposerSession>,
  client: WorkbenchComposerProps["client"],
  projectId: string,
  skills: readonly AgentSkill[],
  language: string,
) {
  const enabled = useGenerationEnabled(client, "promptOptimizationEnabled");
  return enabled ? optimizeButton(session, client, projectId, skills, language) : undefined;
}
