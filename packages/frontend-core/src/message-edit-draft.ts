import type { AgentSkill, PromptDocumentPart } from "@codexly/protocol";

import { createPromptSkillContentFromSubmission } from "./prompt-content.js";

export type EditableUserMessage = Readonly<{
  text: string;
  skills?: readonly Readonly<{ name: string }>[];
}>;

export function createMessageEditDraftAction({
  disabled,
  skills,
  replace,
  focus,
}: Readonly<{
  disabled: boolean;
  skills: readonly AgentSkill[];
  replace: (content: readonly PromptDocumentPart[]) => void;
  focus: () => void;
}>): (message: EditableUserMessage) => void {
  return (message) => {
    if (disabled || (message.text === "" && !message.skills?.length)) return;
    const references =
      message.skills?.map(
        (ref) => skills.find((skill) => skill.name === ref.name) ?? { name: ref.name },
      ) ?? [];
    const parts = createPromptSkillContentFromSubmission(message.text, references);
    // 仅回填当前输入草稿，不持有消息 ID、不触碰历史或发送接口。
    // 历史附件展示地址不具备重新提交权限，沿用提示词历史的文本与技能恢复语义。
    replace(parts);
    focus();
  };
}
