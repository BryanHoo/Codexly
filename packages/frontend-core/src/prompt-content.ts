import { joinHostPath } from "./host-path.js";
import type { AgentSkill, ProjectFileSearchEntry, PromptDocumentPart } from "@codexly/protocol";
export function skillPlainText(skill: Pick<AgentSkill, "name">): string {
  return `$${skill.name}`;
}

export function projectFileReferenceKey(
  file: Pick<ProjectFileSearchEntry, "path" | "rootId">,
): string {
  return `${file.rootId}\u0000${file.path}`;
}

export function fileReferencePlainText(
  file: Pick<ProjectFileSearchEntry, "path" | "rootPath">,
): string {
  return `@${joinHostPath(file.rootPath, file.path)}`;
}

export function serializePromptSkillContent(content: readonly PromptDocumentPart[]): string {
  return content
    .map((part) =>
      part.type === "text"
        ? part.text
        : part.type === "skill"
          ? skillPlainText(part.skill)
          : fileReferencePlainText(part.file),
    )
    .join("");
}
