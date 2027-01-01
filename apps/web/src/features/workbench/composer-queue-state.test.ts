import { describe, expect, it } from "vitest";

import type { QueuedComposerPrompt } from "@codexly/ui/core/composer-queue-state";
import {
  getTaskStoreUserMessageIds,
  getTurnUserMessageIds,
  hasQueuedPromptFinishedInSnapshot,
  hasQueuedPromptFinishedInStore,
  mapAgentQueuedSubmission,
  retainAcceptedSteerPrompt,
  resolveQueuedPromptEdit,
  withTaskAttachmentPreviews,
} from "@codexly/ui/core/composer-queue-state";

const waitingPrompt: QueuedComposerPrompt = {
  files: [],
  id: "steer-1",
  skills: [],
  status: "awaiting-response",
  text: "补充失败测试",
  turnId: "turn-1",
  userMessageIds: ["user-before"],
};

const queuedPrompt: QueuedComposerPrompt = {
  files: [],
  id: "queued-1",
  skills: [],
  status: "queued",
  text: "补充失败测试",
};

describe("composer queue state", () => {
  it("does not retain a pending prompt when its event arrived before the request response", () => {
    const accepted = { ...waitingPrompt, userMessageIds: [] };
    expect(
      retainAcceptedSteerPrompt([], accepted, () => "generated", {
        getItemByKey: () => ({
          id: "already-delivered",
          type: "message",
          role: "user",
          text: accepted.text,
        }),
        itemKeysByTurnId: { "turn-1": ["already-delivered"] },
        turnsById: {},
      }),
    ).toEqual([]);
  });
  it.each(["running", "completed", "failed", "interrupted"] as const)(
    "没有新用户消息时，快照和实时事件都只在回合终态解除等待 %s",
    (status) => {
      const turn = {
        id: waitingPrompt.turnId,
        status,
        error: null,
        startedAt: "2026-08-25T00:00:00.000Z",
        completedAt: status === "running" ? null : "2026-08-25T00:00:01.000Z",
      };
      const finished = status !== "running";
      expect(
        hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
          turns: [{ ...turn, items: [] }],
        }),
      ).toBe(finished);
      expect(
        hasQueuedPromptFinishedInStore(waitingPrompt, {
          getItemByKey: () => undefined,
          itemKeysByTurnId: {},
          turnsById: { [turn.id]: turn },
        }),
      ).toBe(finished);
    },
  );
  it("switches a started queued image to the submitted Task preview", () => {
    const files = [
      {
        attachment: {
          id: "image-1",
          kind: "image" as const,
          mediaType: "image/png" as const,
          name: "screen.png",
          size: 6,
        },
        id: "image-1",
        kind: "image" as const,
        mediaType: "image/png",
        name: "screen.png",
        previewUrl: "/v1/projects/project-1/attachments/image-1",
        size: 6,
        source: "host" as const,
      },
    ];

    expect(
      withTaskAttachmentPreviews(
        files,
        (attachmentId) => `/v1/projects/project-1/tasks/task-1/attachments/${attachmentId}`,
      ),
    ).toEqual([
      expect.objectContaining({
        previewUrl: "/v1/projects/project-1/tasks/task-1/attachments/image-1",
      }),
    ]);
  });

  it("allows editing only before a queued prompt is accepted as a steer", () => {
    expect(resolveQueuedPromptEdit(queuedPrompt)).toEqual({
      files: [],
      skills: [],
      text: "补充失败测试",
    });
    expect(resolveQueuedPromptEdit(waitingPrompt)).toBeUndefined();
  });

  it("adds loading when a server queued prompt is accepted as a steer", () => {
    expect(
      retainAcceptedSteerPrompt(
        [],
        {
          files: [],
          id: queuedPrompt.id,
          skills: [],
          text: queuedPrompt.text,
          turnId: "turn-1",
          userMessageIds: [],
        },
        () => "generated-id",
      ),
    ).toEqual([expect.objectContaining({ id: queuedPrompt.id, status: "awaiting-response" })]);
  });

  it("maps queued image and file metadata to reusable host attachments", () => {
    const prompt = mapAgentQueuedSubmission(
      {
        attachments: [
          { id: "image-1", kind: "image", mediaType: "image/png", name: "图.png", size: 12 },
          {
            id: "file-1",
            kind: "file",
            mediaType: "application/pdf",
            name: "说明.pdf",
            size: 24,
          },
        ],
        clientUserMessageId: "message-1",
        id: "queue-1",
        skills: [],
        status: "queued",
        text: "检查附件",
      },
      "project-1",
      (projectId, attachmentId) => `/projects/${projectId}/attachments/${attachmentId}`,
      [],
    );

    expect(prompt.files).toEqual([
      expect.objectContaining({
        id: "image-1",
        previewUrl: "/projects/project-1/attachments/image-1",
        source: "host",
      }),
      expect.objectContaining({
        id: "file-1",
        previewUrl: "/projects/project-1/attachments/file-1",
        source: "host",
      }),
    ]);
  });
});

describe("引导与异步回答的消息确认", () => {
  it("助手增量、其他设备的输入和不同附件均不确认本次引导，之后的真实回执仍能生效", () => {
    const user = { id: "new", type: "message", role: "user", text: waitingPrompt.text } as const;
    const previous = { ...user, id: "user-before", text: "之前" };
    const file = {
      id: "file",
      kind: "file",
      name: "a.txt",
      size: 1,
      mediaType: "text/plain",
    } as const;
    for (const unrelated of [
      { ...user, id: "assistant", role: "assistant" as const, text: "回复" },
      { ...user, id: "other-device", text: "先继续其他工作" },
      { ...user, id: "other-file", attachments: [file] },
    ]) {
      const items = [previous, unrelated];
      const turn = { id: waitingPrompt.turnId, status: "running", items } as const;
      expect(hasQueuedPromptFinishedInSnapshot(waitingPrompt, { turns: [turn] })).toBe(false);
      expect(
        hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
          turns: [{ ...turn, items: [...items, user] }],
        }),
      ).toBe(true);
    }
  });
  it("发送前记录的旧身份在主 ID 与别名互换后也不能确认新消息", () => {
    const turnId = waitingPrompt.turnId;
    const turn = { id: turnId, status: "running" } as const;
    const old = {
      id: "user-before",
      identityAliases: ["native", "history"],
      type: "message" as const,
      role: "user" as const,
      text: waitingPrompt.text,
    };
    const snapshot = { turns: [{ ...turn, items: [old] }] };
    const state = { getItemByKey: () => old, itemKeysByTurnId: { [turnId]: [old.id] } };
    for (const userMessageIds of [
      getTurnUserMessageIds(snapshot, turnId),
      getTaskStoreUserMessageIds(state, turnId),
    ]) {
      for (const id of [old.id, ...old.identityAliases, "new-answer"]) {
        const item = { id, type: old.type, role: old.role, text: old.text };
        expect(
          hasQueuedPromptFinishedInSnapshot(
            { ...waitingPrompt, userMessageIds },
            { turns: [{ ...turn, items: [item] }] },
          ),
        ).toBe(id === "new-answer");
      }
    }
  });
});
