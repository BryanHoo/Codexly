import type { PromptInputAttachment } from "../agent/prompt-input-context.js";
import type { PromptSkillEditorHandle } from "./prompt-skill-editor.js";
import {
  createPromptSkillContentFromSubmission,
  serializePromptSkillContent,
  type PromptSkillContent,
} from "@codexly/frontend-core/prompt-content";
import { resolveIdempotencyAttempt, type IdempotencyAttempt } from "./idempotency-attempt.js";
import { taskQueueQueryKey } from "@codexly/frontend-core/task-queries";
import type { StartAgentQueuedSubmissionResponse } from "@codexly/protocol";
import { subscribeToPromptDeliveries } from "@codexly/frontend-core/prompt-delivery";
import type { AgentPromptInput, AgentQueuedSubmissionList, AgentSkill } from "@codexly/protocol";
import { acpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { v4 as createUuid } from "uuid";

import type { QueueStoreState, TaskMessageSnapshot } from "./composer-queue-state.js";
import {
  hasQueuedPromptFinishedInStore,
  getTurnUserMessageIds,
  mapAgentQueuedSubmission,
  resolveQueuedPromptEdit,
  retainAcceptedSteerPrompt,
  withTaskAttachmentPreviews,
  type AcceptedSteerPrompt,
  type QueuedComposerPrompt,
} from "./composer-queue-state.js";

interface Write {
  expectedRevision?: number;
  idempotencyKey: string;
}
type Result = Promise<{ queue: AgentQueuedSubmissionList }>;
interface QueueClient {
  listQueuedSubmissions(
    project: string,
    task: string,
    options: { signal: AbortSignal },
  ): Promise<AgentQueuedSubmissionList>;
  addQueuedSubmission(
    project: string,
    task: string,
    input: AgentPromptInput,
    id: string,
    options: Write,
  ): Result;
  updateQueuedSubmission(
    project: string,
    task: string,
    id: string,
    input: AgentPromptInput,
    status: "editing" | "queued",
    options: Write,
  ): Result;
  deleteQueuedSubmission(project: string, task: string, id: string, options: Write): Result;
  startQueuedSubmission(
    project: string,
    task: string,
    id: string,
    options: Write & { expectedTurnId?: string },
  ): Promise<StartAgentQueuedSubmissionResponse>;
  reorderQueuedSubmissions(
    project: string,
    task: string,
    ids: readonly string[],
    options: Write & { expectedIds: readonly string[] },
  ): Result;
  getTaskAttachmentUrl(project: string, task: string, id: string): string;
  getProjectAttachmentUrl(project: string, id: string): string;
}

type ComposerQueueOptions = Readonly<{
  client: QueueClient;
  handleAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  replacePromptContent: (content: PromptSkillContent, cursorOffset?: number) => void;
  skillEditorRef: { current: PromptSkillEditorHandle | null };
  projectId: string;
  routeScope: string;
  runtime:
    | {
        activeTurnId: string | undefined;
        readSnapshot(): TaskMessageSnapshot | undefined;
        store?:
          | {
              getState(): QueueStoreState;
              subscribe(listener: (state: QueueStoreState) => void): () => void;
            }
          | undefined;
      }
    | undefined;
  skills: readonly AgentSkill[];
  taskId: string | undefined;
}>;

export function useComposerQueue({
  client,
  handleAttachmentsChange,
  replacePromptContent,
  skillEditorRef,
  projectId,
  routeScope,
  runtime,
  skills,
  taskId,
}: ComposerQueueOptions) {
  const queryClient = useQueryClient();
  const queryKey = taskQueueQueryKey(projectId, taskId ?? "");
  const queueQuery = useQuery({
    enabled: taskId !== undefined,
    queryFn: ({ signal }) =>
      client.listQueuedSubmissions(projectId, taskId ?? "", { signal }).then((page) => page.data),
    queryKey,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [awaitingSteers, setAwaitingSteers] = useState<
    readonly Readonly<{ prompt: QueuedComposerPrompt; scope: string }>[]
  >([]);
  const serverPrompts = useMemo(
    () =>
      taskId === undefined
        ? []
        : (queueQuery.data ?? []).map((submission) =>
            mapAgentQueuedSubmission(
              submission,
              projectId,
              (project, id) => client.getProjectAttachmentUrl(project, id),
              skills,
            ),
          ),
    [client, projectId, queueQuery.data, skills, taskId],
  );
  const currentAwaiting = useMemo(
    () => awaitingSteers.filter((entry) => entry.scope === routeScope).map((entry) => entry.prompt),
    [awaitingSteers, routeScope],
  );
  const awaitingIds = new Set(currentAwaiting.map((prompt) => prompt.id));
  // 刷新不能把本地草稿改绑到其他端的新版本，也不能把远端已移除的编辑目标降级为一次新发送。
  const [editing, setEditing] = useState<{ scope: string; id: string; revision: number }>();
  const edit = editing?.scope === routeScope ? editing : undefined;
  const editingId = edit?.id;
  const addAttempt = useRef<IdempotencyAttempt>(undefined);
  const sendAttempt = useRef<IdempotencyAttempt>(undefined);
  const queuedPrompts = [
    ...serverPrompts.filter((prompt) => !awaitingIds.has(prompt.id)),
    ...currentAwaiting,
  ];

  useEffect(() => {
    const store = runtime?.store;
    if (store === undefined || currentAwaiting.length === 0) return;
    return subscribeToPromptDeliveries(
      store,
      currentAwaiting,
      hasQueuedPromptFinishedInStore,
      (finished) => {
        // 按消息对象清理，保留回执到达后新提交或同 ID 替换的消息。
        setAwaitingSteers((current) => current.filter((entry) => !finished.has(entry.prompt)));
      },
    );
  }, [currentAwaiting, runtime?.store]);

  // 只有请求发出后缓存未变化时才使用响应快照。并发写入或后台刷新时重新读取最终队列。
  const mutateQueue = async <T extends { queue: AgentQueuedSubmissionList }>(
    request: Promise<T>,
    retry = false,
  ) => {
    const filter = { queryKey, exact: true };
    const version = queryClient.getQueryState(queryKey)?.dataUpdateCount;
    try {
      const response = await request;
      const current = queryClient.getQueryState(queryKey);
      // 幂等重试可能返回第一次写入时的快照。回执确认操作已完成，队列则读取当前版本。
      if (
        !retry &&
        current?.dataUpdateCount === version &&
        current?.fetchStatus === "idle" &&
        !current.isInvalidated
      ) {
        queryClient.setQueryData(queryKey, response.queue.data);
      } else {
        await queryClient.cancelQueries(filter);
        await queryClient.invalidateQueries(filter);
      }
      return response;
    } catch (error) {
      void queryClient.invalidateQueries(filter);
      throw error;
    }
  };
  const saveQueuedSubmission = async (input: AgentPromptInput): Promise<boolean> => {
    if (taskId === undefined) {
      return false;
    }
    const fingerprint = JSON.stringify({ projectId, taskId, input, edit });
    const attempt = resolveIdempotencyAttempt(addAttempt.current, fingerprint);
    const retry = addAttempt.current === attempt;
    addAttempt.current = attempt;
    if (!edit) {
      await mutateQueue(
        client.addQueuedSubmission(projectId, taskId, input, attempt.key, {
          idempotencyKey: attempt.key,
        }),
        retry,
      );
    } else {
      try {
        await mutateQueue(
          client.updateQueuedSubmission(projectId, taskId, edit.id, input, "queued", {
            expectedRevision: edit.revision,
            idempotencyKey: attempt.key,
          }),
          retry,
        );
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "QUEUE_CHANGED") {
          // 让输入框保留未提交正文，供用户核对后另发或重新编辑。网络错误仍按原版本重试。
          setEditing((current) => (current === edit ? undefined : current));
        }
        throw error;
      }
      setEditing((current) => (current === edit ? undefined : current));
    }
    if (addAttempt.current === attempt) addAttempt.current = undefined;
    return true;
  };

  const removeQueuedPrompt = async (queuedPromptId: string) => {
    if (taskId === undefined) {
      return;
    }
    const item = serverPrompts.find((prompt) => prompt.id === queuedPromptId);
    if (!item) return;
    await mutateQueue(
      client.deleteQueuedSubmission(projectId, taskId, queuedPromptId, {
        expectedRevision: item.revision ?? 1,
        idempotencyKey: createUuid(),
      }),
    );
    if (edit?.id === queuedPromptId)
      setEditing((current) => (current === edit ? undefined : current));
  };

  const editQueuedPrompt = async (
    queuedPrompt: QueuedComposerPrompt,
    beforeApply: () => boolean = () => true,
  ) => {
    const editablePrompt = resolveQueuedPromptEdit(queuedPrompt);
    if (editablePrompt === undefined) {
      return;
    }
    if (taskId === undefined) {
      return;
    }
    let revision = queuedPrompt.revision ?? 1;
    if (queuedPrompt.status === "queued") {
      const updated = await mutateQueue(
        client.updateQueuedSubmission(
          projectId,
          taskId,
          queuedPrompt.id,
          {
            attachments: editablePrompt.files.flatMap((file) =>
              file.source === "host" ? [{ id: file.attachment.id }] : [],
            ),
            skills: editablePrompt.skills.map(({ id, name }) => ({ id, name })),
            text: editablePrompt.text,
            type: "prompt",
          },
          "editing",
          { idempotencyKey: createUuid(), expectedRevision: revision },
        ),
      );
      revision =
        updated.queue.data.find((item) => item.id === queuedPrompt.id)?.revision ?? revision + 1;
    }
    if (!beforeApply()) return;
    setEditing({ scope: routeScope, id: queuedPrompt.id, revision });
    const content = createPromptSkillContentFromSubmission(
      editablePrompt.text,
      editablePrompt.skills,
    );
    const cursor = serializePromptSkillContent(content).length;
    replacePromptContent(content, cursor);
    handleAttachmentsChange(editablePrompt.files);
    skillEditorRef.current?.focus(cursor);
  };

  const onSteerAccepted = (accepted: AcceptedSteerPrompt) => {
    setAwaitingSteers((current) => {
      const prompts = current
        .filter((entry) => entry.scope === routeScope)
        .map((entry) => entry.prompt);
      const retained = retainAcceptedSteerPrompt(
        prompts,
        accepted,
        createUuid,
        runtime?.store?.getState(),
      );
      return [
        ...current.filter((entry) => entry.scope !== routeScope),
        ...retained.map((prompt) => ({ prompt, scope: routeScope })),
      ];
    });
  };

  const sendQueuedPrompt = async (queuedPrompt: QueuedComposerPrompt) => {
    const promptIndex = serverPrompts.findIndex((prompt) => prompt.id === queuedPrompt.id);
    const editingIndex = serverPrompts.findIndex((prompt) => prompt.status === "editing");
    if (
      queuedPrompt.status !== "queued" ||
      taskId === undefined ||
      (editingIndex >= 0 && promptIndex >= editingIndex)
    ) {
      return;
    }
    // 活动时绑定当前回合，附件与正文由服务端从原队列项读取。
    const before = runtime?.readSnapshot();
    const expectedTurnId = runtime?.activeTurnId;
    // 同一消息的回执丢失时，重试只领取既有结果。切换任务或回合后不能复用上一次的授权。
    const attempt = resolveIdempotencyAttempt(
      sendAttempt.current,
      JSON.stringify([projectId, taskId, queuedPrompt.id, queuedPrompt.revision, expectedTurnId]),
    );
    const retry = sendAttempt.current === attempt;
    sendAttempt.current = attempt;
    const response = await mutateQueue(
      client.startQueuedSubmission(projectId, taskId, queuedPrompt.id, {
        idempotencyKey: attempt.key,
        expectedRevision: queuedPrompt.revision ?? 1,
        ...(expectedTurnId === undefined ? {} : { expectedTurnId }),
      }),
      retry,
    );
    if (sendAttempt.current === attempt) sendAttempt.current = undefined;
    onSteerAccepted({
      files: withTaskAttachmentPreviews(queuedPrompt.files, (attachmentId) =>
        client.getTaskAttachmentUrl(projectId, taskId, attachmentId),
      ),
      id: queuedPrompt.id,
      ...(response.turn.id === expectedTurnId
        ? { messageId: acpSteeringMessageId(response.turn.id, "queue", queuedPrompt.id) }
        : {}),
      skills: queuedPrompt.skills,
      text: queuedPrompt.text,
      turnId: response.turn.id,
      userMessageIds: getTurnUserMessageIds(before, response.turn.id),
    });
  };

  const moveQueuedPrompt = async (queuedPromptId: string, offset: -1 | 1) => {
    if (taskId === undefined) {
      return;
    }
    const ids = serverPrompts.map((prompt) => prompt.id);
    const index = ids.indexOf(queuedPromptId);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= ids.length) {
      return;
    }
    const currentId = ids[index];
    const targetId = ids[target];
    if (currentId === undefined || targetId === undefined) {
      return;
    }
    const expectedIds = [...ids];
    ids[index] = targetId;
    ids[target] = currentId;
    await mutateQueue(
      client.reorderQueuedSubmissions(projectId, taskId, ids, {
        expectedIds,
        idempotencyKey: createUuid(),
      }),
    );
  };

  return {
    editQueuedPrompt,
    editingId,
    moveQueuedPrompt,
    onSteerAccepted,
    queuedPrompts,
    removeQueuedPrompt,
    saveQueuedSubmission,
    sendQueuedPrompt,
  } as const;
}
