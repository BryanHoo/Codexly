import { describe, expect, it, vi } from "vitest";
import type { AgentPromptInput } from "@codexly/protocol";
import { CodexlyClient } from "./http-client.js";
import {
  task,
  skill,
  pixelBytes,
  attachment,
  pendingRequest,
  jsonResponse,
} from "./http-client.test-support.js";

describe("CodexlyClient task mutations", () => {
  it("allows more time for large uploads while respecting cancellation and explicit timeouts", async () => {
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(jsonResponse({ attachment })),
    );
    const client = new CodexlyClient({ fetch });
    const large = {
      content: new Blob([new Uint8Array(2 * 1024 * 1024)]),
      kind: "file",
      name: "a.dat",
    } as const;
    const controller = new AbortController();
    await client.uploadAttachment("p", { ...large, content: new Blob(["abc"]) });
    await client.uploadAttachment("p", large, { signal: controller.signal });
    const configured = new CodexlyClient({ fetch, requestTimeouts: { mutationMs: 5000 } });
    await configured.uploadAttachment("p", large);
    expect(timeout.mock.calls[0]?.[0]).toBe(60_000);
    expect(timeout.mock.calls[1]?.[0]).toBeGreaterThan(60_000);
    expect(timeout.mock.calls[2]?.[0]).toBe(5000);
    controller.abort();
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  });

  it("sends typed task and turn mutations with idempotency keys", async () => {
    const runningTurn = {
      completedAt: null,
      error: null,
      id: "turn-1",
      items: [],
      startedAt: "2026-07-23T00:02:00.000Z",
      status: "running",
    };
    const goal = {
      createdAt: "2026-07-23T00:02:00.000Z",
      objective: "完成 Goal 协议适配",
      status: "paused",
      timeUsedSeconds: 12,
      tokenBudget: null,
      tokensUsed: 1_024,
      updatedAt: "2026-07-23T00:02:12.000Z",
    };
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ task }))
      .mockResolvedValueOnce(jsonResponse({ attachment }))
      .mockResolvedValueOnce(
        jsonResponse({
          checkpoint: { sequence: 0, sessionId: "session-1" },
          taskId: task.id,
          turn: runningTurn,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ status: "accepted", taskId: task.id, turnId: runningTurn.id }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ status: "interrupting", taskId: task.id, turnId: runningTurn.id }),
      )
      .mockResolvedValueOnce(jsonResponse({ goal }))
      .mockResolvedValueOnce(jsonResponse({ cleared: true }));
    const client = new CodexlyClient({ fetch: fetchMock });

    await client.startTask("codexly", { idempotencyKey: "task-key" });
    await client.uploadAttachment(
      "codexly",
      {
        content: new Blob([pixelBytes], { type: "image/png" }),
        kind: "image",
        name: attachment.name,
      },
      { idempotencyKey: "attachment-key" },
    );
    await client.startTurn(
      "codexly",
      task.id,
      {
        attachments: [{ id: attachment.id }],
        skills: [{ id: skill.id, name: skill.name }],
        text: "继续实现",
        type: "prompt",
      },
      {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        sandboxMode: "read-only",
      },
      { idempotencyKey: "turn-key" },
    );
    await client.steerTurn(
      "codexly",
      task.id,
      runningTurn.id,
      { attachments: [], skills: [], text: "优先修复测试", type: "prompt" },
      { idempotencyKey: "steer-key" },
    );
    await client.interruptTurn("codexly", task.id, runningTurn.id, {
      idempotencyKey: "interrupt-key",
    });
    await client.updateTaskGoal("codexly", task.id, { status: "paused" });
    await client.clearTaskGoal("codexly", task.id);
    const [taskCall, attachmentCall, turnCall, steerCall, interruptCall, goalCall, clearGoalCall] =
      fetchMock.mock.calls;
    expect(taskCall?.[0]).toBe("/v1/projects/codexly/tasks");
    expect(taskCall?.[1]).toMatchObject({ body: "{}", method: "POST" });
    expect(new Headers(taskCall?.[1]?.headers).get("idempotency-key")).toBe("task-key");
    expect(attachmentCall?.[0]).toBe("/v1/projects/codexly/attachments/image");
    expect(attachmentCall?.[1]).toMatchObject({
      method: "POST",
    });
    expect(attachmentCall?.[1]?.body).toBeInstanceOf(FormData);
    const attachmentForm = attachmentCall?.[1]?.body as FormData;
    const attachmentFile = attachmentForm.get("attachment");
    expect(attachmentFile).toBeInstanceOf(File);
    expect(attachmentFile).toMatchObject({ name: "screen.png", size: 68, type: "image/png" });
    expect(new Headers(attachmentCall?.[1]?.headers).has("content-type")).toBe(false);
    expect(new Headers(attachmentCall?.[1]?.headers).get("idempotency-key")).toBe("attachment-key");
    expect(turnCall?.[0]).toBe("/v1/projects/codexly/tasks/task-1/turns");
    expect(turnCall?.[1]).toMatchObject({
      body: JSON.stringify({
        input: {
          attachments: [{ id: "attachment-1" }],
          skills: [{ id: "skill_01J00000000000000000000000", name: "review-security" }],
          text: "继续实现",
          type: "prompt",
        },
        options: {
          approvalPolicy: "on-request",
          approvalsReviewer: "auto_review",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          sandboxMode: "read-only",
        },
      }),
      method: "POST",
    });
    expect(steerCall?.[0]).toBe("/v1/projects/codexly/tasks/task-1/turns/turn-1/steer");
    expect(steerCall?.[1]).toMatchObject({
      body: JSON.stringify({
        input: { attachments: [], skills: [], text: "优先修复测试", type: "prompt" },
        taskId: "task-1",
      }),
      method: "POST",
    });
    expect(new Headers(steerCall?.[1]?.headers).get("idempotency-key")).toBe("steer-key");
    expect(new Headers(turnCall?.[1]?.headers).get("idempotency-key")).toBe("turn-key");
    expect(interruptCall?.[0]).toBe("/v1/projects/codexly/tasks/task-1/turns/turn-1/interrupt");
    expect(interruptCall?.[1]).toMatchObject({
      body: JSON.stringify({ taskId: "task-1" }),
      method: "POST",
    });
    expect(goalCall).toMatchObject([
      "/v1/projects/codexly/tasks/task-1/goal",
      { body: JSON.stringify({ status: "paused" }), method: "PUT" },
    ]);
    expect(clearGoalCall).toMatchObject([
      "/v1/projects/codexly/tasks/task-1/goal",
      { body: "{}", method: "DELETE" },
    ]);
    expect(new Headers(interruptCall?.[1]?.headers).get("idempotency-key")).toBe("interrupt-key");
  });

  it("sends typed task command mutations with idempotency keys", async () => {
    const reviewTurn = {
      completedAt: null,
      error: null,
      id: "review-turn",
      items: [],
      startedAt: "2026-07-25T00:00:00.000Z",
      status: "running",
    };
    const forkedTask = { ...task, id: "task-2", title: "续接任务" };
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ taskId: task.id, turn: reviewTurn }))
      .mockResolvedValueOnce(jsonResponse({ status: "compacting", taskId: task.id }))
      .mockResolvedValueOnce(jsonResponse({ task: forkedTask }))
      .mockResolvedValueOnce(jsonResponse({ status: "sent", taskId: task.id }));
    const client = new CodexlyClient({ fetch: fetchMock });

    await client.startReview(
      "codexly",
      task.id,
      { target: { type: "uncommitted_changes" } },
      { idempotencyKey: "review-key" },
    );
    await client.compactTask("codexly", task.id, { idempotencyKey: "compact-key" });
    await client.forkTask(
      "codexly",
      task.id,
      { lastTurnId: "turn-1" },
      { idempotencyKey: "fork-key" },
    );
    await client.uploadFeedback(
      "codexly",
      task.id,
      { classification: "other", includeLogs: true, reason: "体验反馈" },
      { idempotencyKey: "feedback-key" },
    );

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/v1/projects/codexly/tasks/task-1/review",
      "/v1/projects/codexly/tasks/task-1/compact",
      "/v1/projects/codexly/tasks/task-1/fork",
      "/v1/projects/codexly/tasks/task-1/feedback",
    ]);
    expect(
      fetchMock.mock.calls.map((call) => new Headers(call[1]?.headers).get("idempotency-key")),
    ).toEqual(["review-key", "compact-key", "fork-key", "feedback-key"]);
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ lastTurnId: "turn-1" }));
  });

  it("sends and validates the complete task queue API", async () => {
    const queuedSubmission = {
      attachments: [],
      clientUserMessageId: "client-message-1",
      id: "queue-1",
      skills: [],
      status: "queued",
      text: "排队处理",
    };
    const queuedTurn = {
      completedAt: null,
      error: null,
      id: "turn-queued",
      items: [],
      startedAt: null,
      status: "running",
    };
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: [queuedSubmission] }))
      .mockResolvedValueOnce(
        jsonResponse({ queue: { data: [queuedSubmission] }, queuedSubmission }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          queue: { data: [] },
          queuedSubmission: { ...queuedSubmission, text: "更新内容" },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ queue: { data: [] }, status: "reordered" }))
      .mockResolvedValueOnce(
        jsonResponse({ queue: { data: [] }, taskId: task.id, turn: queuedTurn }),
      )
      .mockResolvedValueOnce(jsonResponse({ deleted: true, queue: { data: [] } }));
    const client = new CodexlyClient({ fetch: fetchMock });
    const input: AgentPromptInput = {
      attachments: [],
      skills: [],
      text: "排队处理",
      type: "prompt",
    };

    await expect(client.listQueuedSubmissions("codexly", task.id)).resolves.toEqual({
      data: [queuedSubmission],
    });
    await client.addQueuedSubmission("codexly", task.id, input, "client-message-1", {
      idempotencyKey: "queue-add-key",
    });
    await client.updateQueuedSubmission("codexly", task.id, "queue-1", input, "queued", {
      idempotencyKey: "queue-update-key",
      expectedRevision: 2,
    });
    await client.reorderQueuedSubmissions("codexly", task.id, ["queue-1"], {
      idempotencyKey: "queue-reorder-key",
      expectedIds: ["queue-1"],
    });
    await client.startQueuedSubmission("codexly", task.id, "queue-1", {
      idempotencyKey: "queue-start-key",
      expectedRevision: 3,
    });
    await client.deleteQueuedSubmission("codexly", task.id, "queue-1", {
      idempotencyKey: "queue-delete-key",
      expectedRevision: 3,
    });

    expect(
      fetchMock.mock.calls.slice(2).map((call) => JSON.parse(call[1]?.body as string) as unknown),
    ).toEqual([
      { expectedRevision: 2, input, status: "queued" },
      { expectedIds: ["queue-1"], queuedSubmissionIds: ["queue-1"] },
      { expectedRevision: 3, queuedSubmissionId: "queue-1" },
      { expectedRevision: 3 },
    ]);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/v1/projects/codexly/tasks/task-1/queue",
      "/v1/projects/codexly/tasks/task-1/queue",
      "/v1/projects/codexly/tasks/task-1/queue/queue-1",
      "/v1/projects/codexly/tasks/task-1/queue/reorder",
      "/v1/projects/codexly/tasks/task-1/queue/start",
      "/v1/projects/codexly/tasks/task-1/queue/queue-1",
    ]);
    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual([
      undefined,
      "POST",
      "PUT",
      "PUT",
      "POST",
      "DELETE",
    ]);
  });

  it("sends typed task metadata mutations with idempotency keys", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          pinnedTasks: { data: [{ ...task, pinned: true }] },
          task: { ...task, pinned: true },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          task: { ...task, title: "新的任务名称" },
          taskCatalog: { data: [{ ...task, title: "新的任务名称" }] },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: "archived",
          taskId: task.id,
          tasks: { data: [], nextCursor: null },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ task, tasks: { data: [task], nextCursor: null } }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: "deleted",
          taskId: task.id,
          tasks: { data: [], nextCursor: null },
        }),
      );
    const client = new CodexlyClient({ fetch: fetchMock });

    await expect(
      client.pinTask("codexly", task.id, true, { idempotencyKey: "pin-key" }),
    ).resolves.toMatchObject({ pinnedTasks: { data: [{ pinned: true }] }, task: { pinned: true } });
    await expect(
      client.renameTask("codexly", task.id, "新的任务名称", {
        idempotencyKey: "rename-key",
        expectedTitle: task.title,
      }),
    ).resolves.toMatchObject({
      task: { title: "新的任务名称" },
      taskCatalog: { data: [{ title: "新的任务名称" }] },
    });
    await expect(
      client.archiveTask("codexly", task.id, { idempotencyKey: "archive-key" }),
    ).resolves.toEqual({
      status: "archived",
      taskId: task.id,
      tasks: { data: [], nextCursor: null },
    });
    await expect(
      client.unarchiveTask("codexly", task.id, { idempotencyKey: "unarchive-key" }),
    ).resolves.toEqual({ task, tasks: { data: [task], nextCursor: null } });
    await expect(
      client.deleteTask("codexly", task.id, { idempotencyKey: "delete-key" }),
    ).resolves.toEqual({
      status: "deleted",
      taskId: task.id,
      tasks: { data: [], nextCursor: null },
    });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/v1/projects/codexly/tasks/task-1/pin",
      "/v1/projects/codexly/tasks/task-1/rename",
      "/v1/projects/codexly/tasks/task-1/archive",
      "/v1/projects/codexly/tasks/task-1/unarchive",
      "/v1/projects/codexly/tasks/task-1",
    ]);
    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual([
      "PUT",
      "POST",
      "POST",
      "POST",
      "DELETE",
    ]);
    expect(fetchMock.mock.calls.map((call) => call[1]?.body)).toEqual([
      JSON.stringify({ pinned: true }),
      JSON.stringify({ title: "新的任务名称", expectedTitle: task.title }),
      "{}",
      "{}",
      "{}",
    ]);
    expect(
      fetchMock.mock.calls.map((call) => new Headers(call[1]?.headers).get("idempotency-key")),
    ).toEqual(["pin-key", "rename-key", "archive-key", "unarchive-key", "delete-key"]);
  });

  it("requests best-effort task unsubscribe without an idempotency cache entry", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "unsubscribed", taskId: task.id }));
    const client = new CodexlyClient({ fetch: fetchMock });

    await expect(client.unsubscribeTask("codexly", task.id)).resolves.toEqual({
      status: "unsubscribed",
      taskId: task.id,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/projects/codexly/tasks/task-1/unsubscribe",
      expect.objectContaining({ body: "{}", method: "POST" }),
    );
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("idempotency-key")).toBe(false);
  });

  it("sends typed pending request resolutions with full identity", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ request: { ...pendingRequest, status: "resolved" } }),
    );
    const client = new CodexlyClient({ fetch: fetchMock });

    await expect(
      client.resolvePendingRequest(
        pendingRequest,
        { decision: "allow" },
        { idempotencyKey: "resolve-key" },
      ),
    ).resolves.toMatchObject({ request: { status: "resolved" } });

    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe("/v1/projects/codexly/tasks/task-1/pending-requests/number%3A7/resolve");
    expect(call?.[1]).toMatchObject({
      body: JSON.stringify({
        itemId: "command-1",
        projectId: "codexly",
        resolution: { decision: "allow" },
        taskId: "task-1",
        turnId: "turn-1",
        type: "command_approval",
      }),
      method: "POST",
    });
    expect(new Headers(call?.[1]?.headers).get("idempotency-key")).toBe("resolve-key");
  });
});
