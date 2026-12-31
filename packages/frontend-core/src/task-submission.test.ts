import { describe, expect, it, vi } from "vitest";

import type { AgentPromptInput, AgentTask, AgentTurnOptions } from "@codexly/protocol";

import { startPromptTurn, startTaskReview } from "./task-submission.js";

const task: AgentTask = {
  id: "thread-a",
  pinned: false,
  projectId: "project-a",
  title: "新任务",
  updatedAt: "2025-01-01T00:00:00Z",
};
const input: AgentPromptInput = { attachments: [], skills: [], text: "首条消息", type: "prompt" };
const turnOptions: AgentTurnOptions = {
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  sandboxMode: "workspace-write",
};

describe("任务提交", () => {
  it("首条消息和审查各使用一个键，只有后台确认创建后才更新任务目录", async () => {
    const created = vi.fn();
    const submitTask = vi.fn(() =>
      Promise.resolve({
        createdTask: task,
        taskId: task.id,
        checkpoint: { sequence: 1, sessionId: "runtime-a" },
        turn: {
          id: "turn",
          status: "running" as const,
          items: [],
          startedAt: null,
          completedAt: null,
          error: null,
        },
      }),
    );
    const target = { projectId: task.projectId, onTaskCreated: created };
    await startPromptTurn(
      { submitTask },
      { ...target, idempotencyKey: "prompt-key", input, turnOptions },
    );
    const review = { type: "uncommitted_changes" as const };
    await startTaskReview(
      { submitTask },
      { ...target, idempotencyKey: "review-key", target: review },
    );
    expect(submitTask.mock.calls).toEqual([
      [
        task.projectId,
        { type: "prompt", input, options: turnOptions },
        { idempotencyKey: "prompt-key" },
      ],
      [task.projectId, { type: "review", target: review }, { idempotencyKey: "review-key" }],
    ]);
    expect(created.mock.calls).toEqual([[task], [task]]);
  });
});
