import { buildProjectAttachmentUrl, buildTaskAttachmentUrl } from "@codexly/client";
import type { AgentPromptInput, AgentQueuedSubmissionList, AgentSkill } from "@codexly/protocol";
import { acpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { v4 as createUuid } from "uuid";

import type { PromptInputAttachment } from "../../../shared/components/agent/prompt-input.js";
import type { TaskRuntimeView } from "../../conversation/runtime/use-task-runtime.js";
import { taskQueueQueryKey, type CodexlyMutationClient } from "../../projects/project-queries.js";
import {
  hasQueuedPromptFinishedInStore,
  getTurnUserMessageIds,
  mapAgentQueuedSubmission,
  resolveQueuedPromptEdit,
  retainAcceptedSteerPrompt,
  withTaskAttachmentPreviews,
  type AcceptedSteerPrompt,
  type QueuedComposerPrompt,
} from "../composer-queue-state.js";
import {
  createPromptSkillContentFromSubmission,
  serializePromptSkillContent,
  type PromptSkillContent,
  type PromptSkillEditorHandle,
} from "../components/prompt-skill-editor.js";

type ComposerQueueOptions = Readonly<{
  client: CodexlyMutationClient;
  handleAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
  projectId: string;
  replacePromptContent: (content: PromptSkillContent, cursorOffset?: number) => void;
  routeScope: string;
  runtime: TaskRuntimeView | undefined;
  skillEditorRef: { current: PromptSkillEditorHandle | null };
  skills: readonly AgentSkill[];
  taskId: string | undefined;
}>;

export function useComposerQueue({
  client,
  handleAttachmentsChange,
  projectId,
  replacePromptContent,
  routeScope,
  runtime,
  skillEditorRef,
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
              (attachmentProjectId, attachmentId) =>
                buildProjectAttachmentUrl("", attachmentProjectId, attachmentId),
              skills,
            ),
          ),
    [projectId, queueQuery.data, skills, taskId],
  );
  const currentAwaiting = awaitingSteers
    .filter((entry) => entry.scope === routeScope)
    .map((entry) => entry.prompt);
  const awaitingIds = new Set(currentAwaiting.map((prompt) => prompt.id));
  const editingPrompt = serverPrompts.find((prompt) => prompt.status === "editing");
  const editingId = editingPrompt?.id;
  const queuedPrompts = [
    ...serverPrompts.filter((prompt) => !awaitingIds.has(prompt.id)),
    ...currentAwaiting,
  ];

  useEffect(() => {
    const store = runtime?.store;
    if (store === undefined) {
      return undefined;
    }
    const reconcile = (state: ReturnType<typeof store.getState>) => {
      setAwaitingSteers((current) =>
        current.filter((entry) => {
          if (entry.scope !== routeScope || entry.prompt.status !== "awaiting-response") {
            return true;
          }
          return !hasQueuedPromptFinishedInStore(entry.prompt, state);
        }),
      );
    };
    // 返回任务时先清理离开期间已完成的投递，无需等待下一条运行事件。
    reconcile(store.getState());
    return store.subscribe(reconcile);
  }, [routeScope, runtime?.store]);

  const applyQueue = (queue: AgentQueuedSubmissionList) => {
    // mutation 响应已携带 Node 计算后的完整队列，浏览器只负责更新渲染缓存。
    queryClient.setQueryData(queryKey, queue.data);
  };
  const saveQueuedSubmission = async (
    input: AgentPromptInput,
    clientUserMessageId: string,
  ): Promise<boolean> => {
    if (taskId === undefined) {
      return false;
    }
    if (editingId === undefined) {
      const response = await client.addQueuedSubmission(
        projectId,
        taskId,
        input,
        clientUserMessageId,
        {
          idempotencyKey: createUuid(),
        },
      );
      applyQueue(response.queue);
    } else {
      const response = await client.updateQueuedSubmission(
        projectId,
        taskId,
        editingId,
        input,
        "queued",
        {
          idempotencyKey: createUuid(),
        },
      );
      applyQueue(response.queue);
    }
    return true;
  };

  const removeQueuedPrompt = async (queuedPromptId: string) => {
    if (taskId === undefined) {
      return;
    }
    const response = await client.deleteQueuedSubmission(projectId, taskId, queuedPromptId, {
      idempotencyKey: createUuid(),
    });
    applyQueue(response.queue);
  };

  const editQueuedPrompt = async (queuedPrompt: QueuedComposerPrompt) => {
    const editablePrompt = resolveQueuedPromptEdit(queuedPrompt);
    if (editablePrompt === undefined) {
      return;
    }
    const content = createPromptSkillContentFromSubmission(
      editablePrompt.text,
      editablePrompt.skills,
    );
    if (taskId === undefined || queuedPrompt.status !== "queued") {
      return;
    }
    const updateRequest = client.updateQueuedSubmission(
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
      { idempotencyKey: createUuid() },
    );
    // 首次 await 前同步回填，禁止慢请求在用户开始输入后用旧内容覆盖草稿。
    replacePromptContent(content, serializePromptSkillContent(content).length);
    handleAttachmentsChange(editablePrompt.files);
    skillEditorRef.current?.focus(serializePromptSkillContent(content).length);
    applyQueue((await updateRequest).queue);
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
    const response = await client.startQueuedSubmission(projectId, taskId, queuedPrompt.id, {
      idempotencyKey: createUuid(),
      ...(expectedTurnId === undefined ? {} : { expectedTurnId }),
    });
    onSteerAccepted({
      files: withTaskAttachmentPreviews(queuedPrompt.files, (attachmentId) =>
        buildTaskAttachmentUrl("", projectId, taskId, attachmentId),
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
    applyQueue(response.queue);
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
    ids[index] = targetId;
    ids[target] = currentId;
    const response = await client.reorderQueuedSubmissions(projectId, taskId, ids, {
      idempotencyKey: createUuid(),
    });
    applyQueue(response.queue);
  };

  return {
    editQueuedPrompt,
    editingId,
    moveQueuedPrompt,
    onSteerAccepted,
    queueError: queueQuery.error,
    queuedPrompts,
    removeQueuedPrompt,
    saveQueuedSubmission,
    sendQueuedPrompt,
  } as const;
}
