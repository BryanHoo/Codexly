import { describe, expect, it } from "vitest";

import type { QueuedComposerPrompt } from "@codexly/ui/core/composer-queue-state";
import {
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
  it.each(["completed", "failed"] as const)(
    "clears pending delivery on %s without a new user item",
    (status) => {
      expect(
        hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
          turns: [{ id: "turn-1", items: [], status }],
        }),
      ).toBe(true);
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

  it("keeps accepted steer loading when only an assistant message streams", () => {
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [
          {
            id: "turn-1",
            items: [
              {
                id: "assistant-before",
                role: "assistant",
                text: "回复",
                type: "message",
              },
            ],
            status: "running",
          },
        ],
      }),
    ).toBe(false);
  });

  it("dismisses accepted steer loading when its Turn is interrupted", () => {
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [
          {
            id: "turn-1",
            items: [],
            status: "interrupted",
          },
        ],
      }),
    ).toBe(true);
  });

  it("dismisses accepted steer loading from the realtime Store interrupt state", () => {
    expect(
      hasQueuedPromptFinishedInStore(waitingPrompt, {
        getItemByKey: () => undefined,
        itemKeysByTurnId: {},
        turnsById: {
          "turn-1": {
            completedAt: "2026-08-25T00:00:01.000Z",
            error: null,
            id: "turn-1",
            startedAt: "2026-08-25T00:00:00.000Z",
            status: "interrupted",
          },
        },
      }),
    ).toBe(true);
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

  it("dismisses steer loading when the streamed user message appears", () => {
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [
          {
            id: "turn-1",
            items: [
              { id: "user-before", role: "user", text: "之前", type: "message" },
              { id: "user-after", role: "user", text: "补充失败测试", type: "message" },
            ],
            status: "running",
          },
        ],
      }),
    ).toBe(true);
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
  it("其他设备的新消息不能提前确认当前引导", () => {
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [
          {
            id: "turn-1",
            status: "running",
            items: [{ id: "other-device", type: "message", role: "user", text: "先继续其他工作" }],
          },
        ],
      }),
    ).toBe(false);
  });
  it("相同正文但附件不同的消息不能确认当前引导", () => {
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [
          {
            id: "turn-1",
            status: "running",
            items: [
              {
                id: "other-file",
                type: "message",
                role: "user",
                text: waitingPrompt.text,
                attachments: [
                  { id: "file", kind: "file", name: "a.txt", size: 1, mediaType: "text/plain" },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe(false);
  });
  it("仅确认本次发送后到达的相同正文消息", () => {
    const item = {
      id: "user-before",
      type: "message" as const,
      role: "user" as const,
      text: waitingPrompt.text,
    };
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [{ id: "turn-1", status: "running", items: [item] }],
      }),
    ).toBe(false);
    expect(
      hasQueuedPromptFinishedInSnapshot(waitingPrompt, {
        turns: [{ id: "turn-1", status: "running", items: [{ ...item, id: "new-answer" }] }],
      }),
    ).toBe(true);
  });
});
