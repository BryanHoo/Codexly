import type { AgentGoal, AgentTurn } from "@codexly/protocol";
import { describe, expect, it } from "vitest";
import { turnOptions, turnRequest, snapshot, createHarness } from "./app-all.test-support.js";

describe("server task mutations", () => {
  it("updates and clears a persisted Goal with idempotent task-scoped routes", async () => {
    const { app, clearGoal, updateGoal } = await createHarness();
    const goal = {
      createdAt: "2026-07-23T00:02:00.000Z",
      objective: "完成 Goal 协议适配",
      status: "paused",
      timeUsedSeconds: 12,
      tokenBudget: 20_000,
      tokensUsed: 1_024,
      updatedAt: "2026-07-23T00:02:12.000Z",
    } satisfies AgentGoal;
    updateGoal.mockResolvedValue(goal);
    const request = {
      headers: { "idempotency-key": "pause-goal" },
      method: "PUT" as const,
      payload: { status: "paused" },
      url: "/v1/projects/codexly/tasks/task-1/goal",
    };

    const updated = await app.inject(request);
    const repeated = await app.inject(request);
    const cleared = await app.inject({
      headers: { "idempotency-key": "clear-goal" },
      method: "DELETE",
      payload: {},
      url: request.url,
    });

    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ goal });
    expect(repeated.json()).toEqual(updated.json());
    expect(updateGoal).toHaveBeenCalledOnce();
    expect(updateGoal).toHaveBeenCalledWith("task-1", { status: "paused" });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ cleared: true });
    expect(clearGoal).toHaveBeenCalledOnce();
    expect(clearGoal).toHaveBeenCalledWith("task-1");
  });

  it("starts new tasks with project defaults and persists turn settings before Provider calls", async () => {
    const {
      app,
      readGlobalSettings,
      readProjectDefaults,
      readTaskSettings,
      startTask,
      startTurn,
      writeTaskSettings,
    } = await createHarness();
    readGlobalSettings.mockResolvedValue({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      defaultAgent: "codex" as const,
      defaultModel: "gpt-5.6-sol",
      commitMessagePrompt: "",
      modelContextWindow: null,
      defaultOpenAppId: null,
      fastMode: true,
      followUpBehavior: "queue",
      model: "gpt-5.6-sol",
      pet: { enabled: false, selectedPetId: null },
      reasoningEffort: "high",
      sandboxMode: "workspace-write",
    });
    readProjectDefaults.mockResolvedValue({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      fastMode: false,
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      sandboxMode: "read-only",
    });
    readTaskSettings.mockResolvedValue({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      sandboxMode: "danger-full-access",
    });
    const created = await app.inject({
      headers: { "idempotency-key": "new-task-defaults" },
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks",
    });
    const turn = await app.inject({
      headers: { "idempotency-key": "persist-turn-settings" },
      method: "POST",
      payload: turnRequest("继续实现"),
      url: "/v1/projects/codexly/tasks/task-1/turns",
    });

    expect(created.statusCode).toBe(201);
    expect(startTask).toHaveBeenCalledOnce();
    expect(writeTaskSettings).toHaveBeenCalledWith("codexly", "task-1", {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      sandboxMode: "read-only",
    });
    expect(turn.statusCode).toBe(201);
    expect(writeTaskSettings.mock.invocationCallOrder.at(-1)).toBeLessThan(
      startTurn.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("serves idempotent task and turn mutations", async () => {
    const { app, interruptTurn, readTask, startTask, startTurn, steerTurn } = await createHarness();
    const headers = { "idempotency-key": "mutation-1" };

    const created = await app.inject({
      headers,
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks",
    });
    const repeated = await app.inject({
      headers,
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks",
    });
    const turn = await app.inject({
      headers: { "idempotency-key": "turn-1" },
      method: "POST",
      payload: turnRequest("继续实现"),
      url: "/v1/projects/codexly/tasks/task-1/turns",
    });
    const turnBody = turn.json<{
      checkpoint: { sequence: number; sessionId: string };
      taskId: string;
      turn: AgentTurn;
    }>();
    readTask.mockResolvedValueOnce({
      ...snapshot,
      acpSession: { availableCommands: [], canSteer: true, configOptions: [] },
      status: "running",
      turns: [turnBody.turn],
    });
    const steered = await app.inject({
      headers: { "idempotency-key": "steer-1" },
      method: "POST",
      payload: {
        input: { attachments: [], skills: [], text: "优先修复测试", type: "prompt" },
        taskId: "task-1",
      },
      url: "/v1/projects/codexly/tasks/task-1/turns/turn-1/steer",
    });
    readTask.mockResolvedValueOnce({
      ...snapshot,
      status: "running",
      turns: [turnBody.turn],
    });
    const interrupted = await app.inject({
      headers: { "idempotency-key": "interrupt-1" },
      method: "POST",
      payload: { taskId: "task-1" },
      url: "/v1/projects/codexly/tasks/task-1/turns/turn-1/interrupt",
    });

    expect(created.statusCode).toBe(201);
    expect(repeated.json()).toEqual(created.json());
    expect(startTask).toHaveBeenCalledTimes(1);
    expect(turn.statusCode).toBe(201);
    expect(turnBody.checkpoint.sequence).toBe(0);
    expect(turnBody.checkpoint.sessionId).not.toHaveLength(0);
    expect(turn.json()).toMatchObject({ taskId: "task-1", turn: { id: "turn-1" } });
    expect(startTurn).toHaveBeenCalledWith(
      "task-1",
      { files: [], images: [], skills: [], text: "继续实现", textAttachments: [] },
      turnOptions,
    );
    expect(steered.statusCode).toBe(202);
    expect(steered.json()).toEqual({ status: "accepted", taskId: "task-1", turnId: "turn-1" });
    expect(steerTurn).toHaveBeenCalledWith("task-1", "turn-1", {
      files: [],
      images: [],
      skills: [],
      steeringMessageId: "acp:message:user:steer:direct:turn-1:steer-1",
      text: "优先修复测试",
      textAttachments: [],
    });
    expect(interrupted.statusCode).toBe(202);
    expect(interrupted.json()).toEqual({
      status: "interrupting",
      taskId: "task-1",
      turnId: "turn-1",
    });
    expect(interruptTurn).toHaveBeenCalledWith("task-1", "turn-1");

    readTask.mockResolvedValueOnce({
      ...snapshot,
      turns: [{ ...turnBody.turn, completedAt: "2026-07-23T00:03:00.000Z", status: "interrupted" }],
    });
    const replayedInterrupt = await app.inject({
      headers: { "idempotency-key": "interrupt-1" },
      method: "POST",
      payload: { taskId: "task-1" },
      url: "/v1/projects/codexly/tasks/task-1/turns/turn-1/interrupt",
    });

    expect(replayedInterrupt.statusCode).toBe(202);
    expect(replayedInterrupt.json()).toEqual(interrupted.json());
    expect(interruptTurn).toHaveBeenCalledTimes(1);
  });

  it("serves the complete persistent task queue API", async () => {
    const { app, queue, startTurn, readTask } = await createHarness();
    readTask.mockResolvedValue({
      ...snapshot,
      turns: [
        {
          id: "active",
          status: "running",
          items: [],
          error: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const baseUrl = "/v1/projects/codexly/tasks/task-1/queue";
    const add = await app.inject({
      headers: { "idempotency-key": "queue-add-1" },
      method: "POST",
      payload: {
        clientUserMessageId: "client-message-1",
        input: { attachments: [], skills: [], text: "排队处理", type: "prompt" },
      },
      url: baseUrl,
    });
    const queuedSubmissionId = add.json<{ queuedSubmission: { id: string } }>().queuedSubmission.id;
    const list = await app.inject({ method: "GET", url: baseUrl });
    const update = await app.inject({
      headers: { "idempotency-key": "queue-update-1" },
      method: "PUT",
      payload: {
        input: { attachments: [], skills: [], text: "更新内容", type: "prompt" },
        status: "editing",
      },
      url: `${baseUrl}/${queuedSubmissionId}`,
    });
    const reorder = await app.inject({
      headers: { "idempotency-key": "queue-reorder-1" },
      method: "PUT",
      payload: { queuedSubmissionIds: [queuedSubmissionId] },
      url: `${baseUrl}/reorder`,
    });
    const blocked = await app.inject({
      headers: { "idempotency-key": "queue-start-1" },
      method: "POST",
      payload: { queuedSubmissionId },
      url: `${baseUrl}/start`,
    });
    readTask.mockResolvedValue(snapshot);
    const resumed = await app.inject({
      headers: { "idempotency-key": "queue-update-2" },
      method: "PUT",
      payload: {
        input: { attachments: [], skills: [], text: "更新内容", type: "prompt" },
        status: "queued",
      },
      url: `${baseUrl}/${queuedSubmissionId}`,
    });
    const start = await app.inject({
      headers: { "idempotency-key": "queue-start-2" },
      method: "POST",
      payload: { queuedSubmissionId },
      url: `${baseUrl}/start`,
    });
    const remove = await app.inject({
      headers: { "idempotency-key": "queue-delete-1" },
      method: "DELETE",
      url: `${baseUrl}/${queuedSubmissionId}`,
    });

    expect(add.statusCode).toBe(201);
    expect(add.json()).toMatchObject({
      queue: { data: [expect.objectContaining({ status: "queued", text: "排队处理" })] },
    });
    expect(list.json()).toEqual({
      data: [expect.objectContaining({ status: "queued", text: "排队处理" })],
    });
    expect(update.json()).toMatchObject({
      queue: { data: [expect.objectContaining({ status: "editing", text: "更新内容" })] },
      queuedSubmission: { status: "editing", text: "更新内容" },
    });
    expect(reorder.json()).toMatchObject({
      queue: { data: [expect.objectContaining({ status: "editing", text: "更新内容" })] },
      status: "reordered",
    });
    expect(blocked.statusCode).toBe(409);
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({
      queue: { data: [] },
      queuedSubmission: { status: "queued", text: "更新内容" },
    });
    // 保存即恢复出队；对已消费队列项的额外启动不能再次投递。
    expect(start.statusCode).toBe(404);
    expect(remove.json()).toEqual({ deleted: false, queue: { data: [] } });
    expect(startTurn).toHaveBeenCalledOnce();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("keeps the persistent queue isolated from Provider-native queue events", async () => {
    const { app, emitEvent, queue } = await createHarness();
    await app.inject({ method: "GET", url: "/v1/projects/codexly/tasks/task-1/queue" });

    emitEvent({ payload: {}, taskId: "task-1", type: "queue.changed" });

    expect(queue.list).not.toHaveBeenCalled();
  });

  it("reuses a created task when settings persistence is retried", async () => {
    const { app, startTask, writeTaskSettings } = await createHarness();
    writeTaskSettings.mockRejectedValueOnce(new Error("database unavailable"));
    const request = {
      headers: { "idempotency-key": "retry-task-settings" },
      method: "POST" as const,
      payload: {},
      url: "/v1/projects/codexly/tasks",
    };

    const failed = await app.inject(request);
    const retried = await app.inject(request);

    expect(failed.statusCode).toBe(502);
    expect(retried.statusCode).toBe(201);
    expect(startTask).toHaveBeenCalledOnce();
    expect(writeTaskSettings).toHaveBeenCalledTimes(2);
  });

  it("serves idempotent task command mutations", async () => {
    const { app, compactTask, forkTask, startReview, uploadFeedback } = await createHarness();
    const reviewRequest = {
      headers: { "idempotency-key": "review-key" },
      method: "POST" as const,
      payload: { target: { type: "base_branch", branch: "main" } },
      url: "/v1/projects/codexly/tasks/task-1/review",
    };

    const review = await app.inject(reviewRequest);
    const repeatedReview = await app.inject(reviewRequest);
    const compact = await app.inject({
      headers: { "idempotency-key": "compact-key" },
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks/task-1/compact",
    });
    const fork = await app.inject({
      headers: { "idempotency-key": "fork-key" },
      method: "POST",
      payload: { lastTurnId: "turn-1" },
      url: "/v1/projects/codexly/tasks/task-1/fork",
    });
    const feedback = await app.inject({
      headers: { "idempotency-key": "feedback-key" },
      method: "POST",
      payload: { classification: "other", includeLogs: true, reason: "体验反馈" },
      url: "/v1/projects/codexly/tasks/task-1/feedback",
    });

    expect(review.statusCode, review.body).toBe(201);
    expect(repeatedReview.json()).toEqual(review.json());
    expect(review.json()).toMatchObject({ taskId: "task-1", turn: { id: "review-turn" } });
    expect(startReview).toHaveBeenCalledTimes(1);
    expect(startReview).toHaveBeenCalledWith("task-1", {
      branch: "main",
      type: "base_branch",
    });
    expect(compact.statusCode).toBe(202);
    expect(compact.json()).toEqual({ status: "compacting", taskId: "task-1" });
    expect(compactTask).toHaveBeenCalledWith("task-1");
    expect(fork.statusCode).toBe(201);
    expect(fork.json()).toMatchObject({ task: { id: "task-2" } });
    expect(forkTask).toHaveBeenCalledWith("task-1", "turn-1");
    expect(feedback.statusCode).toBe(200);
    expect(feedback.json()).toEqual({ status: "sent", taskId: "task-1" });
    expect(uploadFeedback).toHaveBeenCalledWith("task-1", {
      classification: "other",
      includeLogs: true,
      reason: "体验反馈",
    });
  });

  it("delegates task metadata and archive lifecycle mutations to the Provider", async () => {
    const { app, archiveTask, deleteTask, listTasks, pinTask, renameTask, unarchiveTask } =
      await createHarness();
    const activeTasks = { data: [], nextCursor: null };
    listTasks.mockResolvedValue(activeTasks);

    const pinned = await app.inject({
      headers: { "idempotency-key": "pin-key" },
      method: "PUT",
      payload: { pinned: true },
      url: "/v1/projects/codexly/tasks/task-1/pin",
    });
    const renamed = await app.inject({
      headers: { "idempotency-key": "rename-key" },
      method: "POST",
      payload: { title: "新的任务名称" },
      url: "/v1/projects/codexly/tasks/task-1/rename",
    });
    const archived = await app.inject({
      headers: { "idempotency-key": "archive-key" },
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks/task-1/archive",
    });
    const unarchived = await app.inject({
      headers: { "idempotency-key": "unarchive-key" },
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks/task-1/unarchive",
    });
    const deleted = await app.inject({
      headers: { "idempotency-key": "delete-key" },
      method: "DELETE",
      payload: {},
      url: "/v1/projects/codexly/tasks/task-1",
    });

    expect(pinned.statusCode, pinned.body).toBe(200);
    expect(pinned.json()).toMatchObject({
      pinnedTasks: { data: [] },
      task: { id: "task-1", pinned: true },
    });
    expect(pinTask).toHaveBeenCalledWith("task-1", true);
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      task: { id: "task-1", title: "新的任务名称" },
      taskCatalog: { data: [] },
    });
    expect(renameTask).toHaveBeenCalledWith("task-1", "新的任务名称");
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json()).toEqual({ status: "archived", taskId: "task-1", tasks: activeTasks });
    expect(archiveTask).toHaveBeenCalledWith("task-1");
    expect(listTasks).toHaveBeenCalledTimes(5);
    expect(listTasks).toHaveBeenNthCalledWith(1, { limit: 100, pinnedOnly: true });
    expect(listTasks).toHaveBeenNthCalledWith(2, { limit: 100 });
    expect(listTasks).toHaveBeenNthCalledWith(3, { limit: 5 });
    expect(listTasks).toHaveBeenNthCalledWith(4, { limit: 5 });
    expect(listTasks).toHaveBeenNthCalledWith(5, { limit: 5 });
    expect(unarchived.statusCode, unarchived.body).toBe(200);
    expect(unarchived.json()).toMatchObject({ task: { id: "task-1" }, tasks: activeTasks });
    expect(unarchiveTask).toHaveBeenCalledWith("task-1");
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({
      status: "deleted",
      taskId: "task-1",
      tasks: activeTasks,
    });
    expect(deleteTask).toHaveBeenCalledWith("task-1");
  });

  it("restores an archived task without reading its active snapshot first", async () => {
    const { app, readTask, unarchiveTask } = await createHarness();
    readTask.mockRejectedValue(new Error("thread not found: task-1"));

    const response = await app.inject({
      headers: { "idempotency-key": "unarchive-without-snapshot" },
      method: "POST",
      payload: {},
      url: "/v1/projects/codexly/tasks/task-1/unarchive",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ task: { id: "task-1" } });
    expect(readTask).not.toHaveBeenCalled();
    expect(unarchiveTask).toHaveBeenCalledWith("task-1");
  });
});

it("stops session work independently of a completed foreground turn and scopes idempotency", async () => {
  const h = await createHarness();
  const request = {
    method: "POST" as const,
    url: "/v1/projects/codexly/tasks/task-1/session/stop",
    headers: { "idempotency-key": "stop-background" },
    payload: { taskId: "task-1", backgroundTaskId: "child" },
  };
  const response = await h.app.inject(request);
  expect(response.statusCode).toBe(202);
  expect(h.stopSession).toHaveBeenCalledExactlyOnceWith("task-1", "child");
  expect((await h.app.inject(request)).json()).toEqual(response.json());
  const wrongTask = await h.app.inject({
    ...request,
    headers: { "idempotency-key": "wrong-task" },
    payload: { taskId: "other" },
  });
  expect(wrongTask.statusCode).toBe(404);
});

it("uses persisted Claude settings for compaction and inherits them for message-position forks", async () => {
  const h = await createHarness();
  const settings = {
    ...turnOptions,
    engineOptions: { engine: "claude" as const, permissionMode: "plan" as const },
  };
  h.readTask.mockResolvedValue({ ...snapshot, engine: "claude" });
  h.provider.readTaskMetadata = () => Promise.resolve({ ...snapshot, engine: "claude" });
  h.readTaskSettings.mockResolvedValue(settings);
  const compactRequest = {
    method: "POST" as const,
    headers: { "idempotency-key": "claude-compact" },
    payload: {},
    url: "/v1/projects/codexly/tasks/task-1/compact",
  };
  const compact = await h.app.inject(compactRequest);
  await h.app.inject(compactRequest);
  expect(compact.statusCode, compact.body).toBe(202);
  expect(h.compactTask).toHaveBeenCalledExactlyOnceWith("task-1", settings);
  const request = {
    method: "POST" as const,
    headers: { "idempotency-key": "claude-fork" },
    payload: { lastTurnId: "clicked-turn" },
    url: "/v1/projects/codexly/tasks/task-1/fork",
  };
  const fork = await h.app.inject(request);
  await h.app.inject(request);
  expect(fork.statusCode, fork.body).toBe(201);
  expect(h.forkTask).toHaveBeenCalledExactlyOnceWith("task-1", "clicked-turn");
  expect(h.writeTaskSettings).toHaveBeenCalledWith("codexly", "task-2", settings);
});

it("passes the ACP message boundary and idempotency key through the fork route", async () => {
  const h = await createHarness();
  h.readTask.mockResolvedValue({ ...snapshot, runtime: "acp" });
  const request = {
    headers: { "idempotency-key": "acp-fork-key" },
    method: "POST",
    payload: { lastTurnId: "turn-1", lastItemId: "message-2" },
    url: "/v1/projects/codexly/tasks/task-1/fork",
  } as const;
  const fork = await h.app.inject(request);
  expect(fork.statusCode, fork.body).toBe(201);
  expect((await h.app.inject(request)).json()).toEqual(fork.json());
  expect(h.forkTask).toHaveBeenCalledExactlyOnceWith(
    "task-1",
    "turn-1",
    "message-2",
    "acp-fork-key",
  );
});
