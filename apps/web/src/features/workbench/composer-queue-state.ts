import { hasPromptDeliveryFinished } from "@codexly/frontend-core/prompt-delivery";
import type { AgentItem, AgentQueuedSubmission, AgentSkill, AgentTurn } from "@codexly/protocol";

import type { PromptInputAttachment } from "../../shared/components/agent/prompt-input.js";
import type { TaskStoreState } from "../conversation/runtime/task-store.js";

type ComposerPrompt = Readonly<{
  files: readonly PromptInputAttachment[];
  id: string;
  skills: readonly AgentSkill[];
  text: string;
}>;

export type QueuedComposerPrompt = ComposerPrompt &
  (
    | Readonly<{ status: "queued" }>
    | Readonly<{ status: "editing" }>
    | Readonly<{
        status: "awaiting-response";
        messageId?: string;
        turnId: string;
        userMessageIds: readonly string[];
      }>
  );

export type AcceptedSteerPrompt = Readonly<{
  files: QueuedComposerPrompt["files"];
  id?: string;
  messageId?: string;
  skills: QueuedComposerPrompt["skills"];
  text: string;
  turnId: string;
  userMessageIds: readonly string[];
}>;

export function withTaskAttachmentPreviews(
  files: readonly PromptInputAttachment[],
  getAttachmentUrl: (attachmentId: string) => string,
): readonly PromptInputAttachment[] {
  return files.map((file) => ({
    ...file,
    previewUrl: file.kind === "image" ? getAttachmentUrl(file.id) : "",
  }));
}

export function mapAgentQueuedSubmission(
  submission: AgentQueuedSubmission,
  projectId: string,
  getAttachmentUrl: (projectId: string, attachmentId: string) => string,
  availableSkills: readonly AgentSkill[],
): QueuedComposerPrompt {
  const skillsById = new Map(availableSkills.map((skill) => [skill.id, skill]));
  return {
    files: submission.attachments.map((attachment) => ({
      attachment,
      ...attachment,
      previewUrl: getAttachmentUrl(projectId, attachment.id),
      source: "host" as const,
    })),
    id: submission.id,
    skills: submission.skills.map(
      (skill) =>
        skillsById.get(skill.id) ?? {
          description: "",
          displayName: skill.name,
          id: skill.id,
          name: skill.name,
          scope: "repo" as const,
        },
    ),
    status: submission.status,
    text: submission.text,
  };
}

type TaskMessageSnapshot = Readonly<{
  turns: readonly Readonly<{
    id: string;
    items: readonly AgentItem[];
    status: AgentTurn["status"];
  }>[];
}>;

export function retainAcceptedSteerPrompt(
  prompts: readonly QueuedComposerPrompt[],
  accepted: AcceptedSteerPrompt,
  createId: () => string,
  state?: Pick<TaskStoreState, "getItemByKey" | "itemKeysByTurnId" | "turnsById">,
): readonly QueuedComposerPrompt[] {
  const waitingPrompt: QueuedComposerPrompt = {
    files: accepted.files,
    id: accepted.id ?? createId(),
    ...(accepted.messageId === undefined ? {} : { messageId: accepted.messageId }),
    skills: accepted.skills,
    status: "awaiting-response",
    text: accepted.text,
    turnId: accepted.turnId,
    userMessageIds: accepted.userMessageIds,
  };
  // 事件可能早于提交响应；创建 loading 前读取现态，避免等待一个已经到达的事件。
  if (state !== undefined && hasQueuedPromptFinishedInStore(waitingPrompt, state)) {
    return prompts.filter((prompt) => prompt.id !== waitingPrompt.id);
  }
  if (accepted.id === undefined || !prompts.some((prompt) => prompt.id === accepted.id)) {
    return [...prompts, waitingPrompt];
  }
  return prompts.map((prompt) => (prompt.id === accepted.id ? waitingPrompt : prompt));
}

function getUserMessageIds(items: readonly AgentItem[]): readonly string[] {
  return items.flatMap((item) =>
    item.type === "message" && item.role === "user" ? [item.id] : [],
  );
}

export function getTurnUserMessageIds(
  snapshot: TaskMessageSnapshot | undefined,
  turnId: string | undefined,
): readonly string[] {
  if (turnId === undefined) {
    return [];
  }
  const turn = snapshot?.turns.find((candidate) => candidate.id === turnId);
  return getUserMessageIds(turn?.items ?? []);
}

export function getTaskStoreUserMessageIds(
  state: Pick<TaskStoreState, "getItemByKey" | "itemKeysByTurnId">,
  turnId: string | undefined,
): readonly string[] {
  if (turnId === undefined) {
    return [];
  }
  return getUserMessageIds(
    (state.itemKeysByTurnId[turnId] ?? []).flatMap((itemId) => {
      const item = state.getItemByKey(itemId);
      return item === undefined ? [] : [item];
    }),
  );
}

export function hasQueuedPromptReceivedUserMessage(
  prompt: QueuedComposerPrompt,
  currentUserMessageIds: readonly string[],
): boolean {
  if (prompt.status !== "awaiting-response") {
    return false;
  }
  const previousUserMessageIds = new Set(prompt.userMessageIds);
  return currentUserMessageIds.some((id) => !previousUserMessageIds.has(id));
}

function isAwaitingSteerFinished(
  prompt: Extract<QueuedComposerPrompt, { status: "awaiting-response" }>,
  items: readonly AgentItem[],
  turnStatus: AgentTurn["status"] | undefined,
): boolean {
  return hasPromptDeliveryFinished(prompt.userMessageIds, items, turnStatus, {
    ...(prompt.messageId === undefined ? {} : { messageId: prompt.messageId }),
    text: prompt.text,
    attachmentIds: prompt.files.map(({ id }) => id),
    skillNames: prompt.skills.map(({ name }) => name),
  });
}

export function hasQueuedPromptFinishedInSnapshot(
  prompt: QueuedComposerPrompt,
  snapshot: TaskMessageSnapshot | undefined,
): boolean {
  if (prompt.status !== "awaiting-response") {
    return false;
  }
  const turn = snapshot?.turns.find((candidate) => candidate.id === prompt.turnId);
  return isAwaitingSteerFinished(prompt, turn?.items ?? [], turn?.status);
}

export function hasQueuedPromptFinishedInStore(
  prompt: QueuedComposerPrompt,
  state: Pick<TaskStoreState, "getItemByKey" | "itemKeysByTurnId" | "turnsById">,
): boolean {
  if (prompt.status !== "awaiting-response") {
    return false;
  }
  return isAwaitingSteerFinished(
    prompt,
    (state.itemKeysByTurnId[prompt.turnId] ?? []).flatMap((key) => {
      const item = state.getItemByKey(key);
      return item?.type === "message" && item.role === "user" ? [item] : [];
    }),
    state.turnsById[prompt.turnId]?.status,
  );
}

export function resolveQueuedPromptEdit(
  prompt: QueuedComposerPrompt,
): Pick<QueuedComposerPrompt, "files" | "skills" | "text"> | undefined {
  return prompt.status === "queued" || prompt.status === "editing"
    ? { files: prompt.files, skills: prompt.skills, text: prompt.text }
    : undefined;
}
