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

function partPlainText(part: PromptDocumentPart): string {
  return part.type === "text"
    ? part.text
    : part.type === "skill"
      ? skillPlainText(part.skill)
      : fileReferencePlainText(part.file);
}
export function serializePromptSkillContent(content: PromptSkillContent): string {
  return content.map(partPlainText).join("");
}

type PromptRange = Readonly<{ start: number; end: number }>;
export type PromptSkillContent = readonly PromptDocumentPart[];

export type PromptSkillSubmission = Readonly<{
  skills: readonly AgentSkill[];
  text: string;
}>;

export function createPromptSkillContent(text = ""): PromptSkillContent {
  return text === "" ? [] : [{ text, type: "text" }];
}

export function normalizePromptSkillContent(
  parts: readonly PromptDocumentPart[],
): PromptSkillContent {
  const normalized: PromptDocumentPart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text === "") {
        continue;
      }
      const previous = normalized.at(-1);
      if (previous?.type === "text") {
        normalized[normalized.length - 1] = {
          text: previous.text + part.text,
          type: "text",
        };
      } else {
        normalized.push(part);
      }
      continue;
    }
    normalized.push(part);
  }
  return normalized;
}

export function splitPromptSkillContent(
  content: PromptSkillContent,
  offset: number,
): readonly [PromptSkillContent, PromptSkillContent] {
  const before: PromptDocumentPart[] = [];
  const after: PromptDocumentPart[] = [];
  let position = 0;
  for (const part of content) {
    const length = partPlainText(part).length;
    const end = position + length;
    if (offset <= position) {
      after.push(part);
    } else if (offset >= end) {
      before.push(part);
    } else if (part.type === "text") {
      const localOffset = offset - position;
      before.push({ text: part.text.slice(0, localOffset), type: "text" });
      after.push({ text: part.text.slice(localOffset), type: "text" });
    } else {
      // Skill Token 不可编辑，选区落入其纯文本范围时按最接近的边界处理。
      (offset - position < length / 2 ? after : before).push(part);
    }
    position = end;
  }
  return [normalizePromptSkillContent(before), normalizePromptSkillContent(after)];
}

export function isPromptTextRange(
  content: PromptSkillContent,
  range: Readonly<{ end: number; start: number }>,
): boolean {
  let position = 0;
  for (const part of content) {
    const end = position + partPlainText(part).length;
    if (range.start >= position && range.end <= end) {
      return part.type === "text";
    }
    position = end;
  }
  return false;
}

export function insertPromptSkill(
  content: PromptSkillContent,
  slashCommand: PromptRange,
  skill: AgentSkill,
): PromptSkillContent {
  const [before] = splitPromptSkillContent(content, slashCommand.start);
  const [, after] = splitPromptSkillContent(content, slashCommand.end);
  const alreadySelected = content.some(
    (part) => part.type === "skill" && part.skill.id === skill.id,
  );
  return normalizePromptSkillContent([
    ...before,
    ...(alreadySelected ? [] : [{ skill, type: "skill" as const }]),
    ...after,
  ]);
}

export function insertPromptFileReference(
  content: PromptSkillContent,
  mention: PromptRange,
  file: ProjectFileSearchEntry,
): PromptSkillContent {
  const [before] = splitPromptSkillContent(content, mention.start);
  const [, after] = splitPromptSkillContent(content, mention.end);
  const alreadySelected = content.some(
    (part) =>
      part.type === "file" && projectFileReferenceKey(part.file) === projectFileReferenceKey(file),
  );
  return normalizePromptSkillContent([
    ...before,
    ...(alreadySelected ? [] : [{ file, type: "file" as const }]),
    ...(alreadySelected || /^\s/u.test(serializePromptSkillContent(after))
      ? []
      : [{ text: " ", type: "text" as const }]),
    ...after,
  ]);
}

export function appendPromptFileReference(
  content: PromptSkillContent,
  file: ProjectFileSearchEntry,
): PromptSkillContent {
  if (
    content.some(
      (part) =>
        part.type === "file" &&
        projectFileReferenceKey(part.file) === projectFileReferenceKey(file),
    )
  ) {
    return content;
  }
  const serializedText = serializePromptSkillContent(content);
  return normalizePromptSkillContent([
    ...content,
    ...(serializedText === "" || /\s$/u.test(serializedText)
      ? []
      : [{ text: " ", type: "text" as const }]),
    { file, type: "file" },
    { text: " ", type: "text" },
  ]);
}

type SkillReference = AgentSkill | Pick<AgentSkill, "name">;

function readPromptReferences(
  text: string,
  previous: PromptSkillContent,
  availableSkills: readonly SkillReference[],
) {
  // 只把完整匹配的已知引用恢复为提交元数据；改名或删掉的片段立即退回普通文本。
  const skills = new Map(availableSkills.map((skill) => [skillPlainText(skill), skill]));
  const files = new Map<string, ProjectFileSearchEntry>();
  for (const part of previous) {
    if (part.type === "skill") skills.set(skillPlainText(part.skill), part.skill);
    if (part.type === "file") files.set(fileReferencePlainText(part.file), part.file);
  }
  const references = [...skills.keys(), ...files.keys()].sort((a, b) => b.length - a.length);
  const parts: PromptDocumentPart[] = [];
  let start = 0;
  const marker = /[$@]/gu;
  const selectedSkills = new Set<string>();
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    const position = match.index;
    if (position !== 0 && !/\s/u.test(text[position - 1] ?? "")) continue;
    const reference = references.find((value) => text.startsWith(value, position));
    if (reference === undefined) continue;
    const end = position + reference.length;
    const next = text[end];
    const continuesReference = reference.startsWith("$")
      ? next !== undefined && /[\w/\\-]/u.test(next)
      : next !== undefined && !/[\s,!?;:，。！？；：、()[\]{}"'`]/u.test(next);
    if (continuesReference) continue;
    if (start < position) parts.push({ text: text.slice(start, position), type: "text" });
    const skill = skills.get(reference);
    const file = files.get(reference);
    if (skill !== undefined && !selectedSkills.has(skill.name)) {
      selectedSkills.add(skill.name);
      parts.push("id" in skill ? { skill, type: "skill" } : { text: reference, type: "text" });
    } else if (file !== undefined) {
      parts.push({ file, type: "file" });
    } else {
      parts.push({ text: reference, type: "text" });
    }
    marker.lastIndex = end;
    start = end;
  }
  if (start < text.length) parts.push({ text: text.slice(start), type: "text" });
  return { content: normalizePromptSkillContent(parts), selectedSkills };
}

export function parsePromptReferenceText(
  text: string,
  previous: PromptSkillContent,
  skills: readonly AgentSkill[],
): PromptSkillContent {
  // 普通输入无需构造技能索引，只有已选择的文件才能还原为文件引用。
  if (
    (!text.includes("$") || skills.length === 0) &&
    !previous.some((part) => part.type !== "text")
  )
    return createPromptSkillContent(text);
  return readPromptReferences(text, previous, skills).content;
}

export function createPromptSkillContentFromSubmission(
  text: string,
  skills: readonly SkillReference[],
): PromptSkillContent {
  if (skills.length === 0) return createPromptSkillContent(text);
  // 旧消息可能只在元数据中保留技能，正文已有的引用保留位置，失效技能只回填可见文字。
  const { content, selectedSkills } = readPromptReferences(text, [], skills);
  const prefix: PromptDocumentPart[] = [];
  for (const skill of skills) {
    if (selectedSkills.has(skill.name)) continue;
    selectedSkills.add(skill.name);
    if (prefix.length) prefix.push({ type: "text", text: " " });
    prefix.push(
      "id" in skill ? { skill, type: "skill" } : { text: skillPlainText(skill), type: "text" },
    );
  }
  if (!prefix.length) return content;
  if (text !== "") prefix.push({ type: "text", text: " " });
  return [...prefix, ...content];
}

type MessageWithSkills = Readonly<{ text: string; skills?: readonly Pick<AgentSkill, "name">[] }>;

function missingMessageSkills({ text, skills = [] }: MessageWithSkills) {
  if (!skills.length || !text.includes("$")) return skills;
  const { selectedSkills } = readPromptReferences(text, [], skills);
  return skills.filter((skill) => !selectedSkills.has(skill.name));
}

/** 兼容旧消息单独保存的技能名。用户已经写在正文中的引用按原位置复制。 */
export function getUserMessageCopyText(item: MessageWithSkills): string {
  const missing = missingMessageSkills(item);
  return missing.length
    ? [...missing.map(skillPlainText), item.text].filter(Boolean).join("\n")
    : item.text;
}

export function userMessagePresentation(item: MessageWithSkills) {
  let text = item.text;
  const skills = [...missingMessageSkills(item)];
  // 开头的技能列表显示为标签，正文中间的引用保留原有顺序和标点。
  for (const skill of item.skills ?? []) {
    const token = skillPlainText(skill);
    if (text !== token && !text.startsWith(token + " ")) continue;
    text = text.slice(token.length + 1);
    skills.push(skill);
  }
  return { skills, text };
}

export function removePromptSlashCommand(
  content: PromptSkillContent,
  slashCommand: PromptRange,
): PromptSkillContent {
  const [before] = splitPromptSkillContent(content, slashCommand.start);
  const [, after] = splitPromptSkillContent(content, slashCommand.end);
  return normalizePromptSkillContent([...before, ...after]);
}

export function toPromptSkillSubmission(content: PromptSkillContent): PromptSkillSubmission {
  const skills: AgentSkill[] = [];
  const selectedSkillIds = new Set<string>();
  let text = "";
  let needsFileBoundary = false;
  for (const part of content) {
    if (part.type === "skill" && !selectedSkillIds.has(part.skill.id)) {
      skills.push(part.skill);
      selectedSkillIds.add(part.skill.id);
    }
    const partText = partPlainText(part);
    if (partText === "") {
      continue;
    }
    if (
      (part.type === "file" && text !== "" && !/\s$/u.test(text)) ||
      (needsFileBoundary && !/^\s/u.test(partText))
    ) {
      // 纯文本协议使用空格保留不可编辑文件 Token 的前后边界。
      text += " ";
    }
    text += partText;
    needsFileBoundary = part.type === "file";
  }
  return { skills, text: text.trim() };
}

export function isPromptSkillContentEmpty(content: PromptSkillContent): boolean {
  return content.every((part) => part.type === "text" && part.text.trim() === "");
}
