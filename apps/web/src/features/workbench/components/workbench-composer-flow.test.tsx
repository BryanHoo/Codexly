import { interruptPromptTurn } from "@codexly/ui/core/composer-interrupt";
import { startAcpTask } from "@codexly/frontend-core/task-submission";
import { describe, expect, it, vi } from "vitest";
import {
  startPromptTurn,
  startTaskReview,
  steerPromptTurn,
} from "@codexly/workbench/composer-state";
import { task, turn } from "./workbench-composer.test-support.js";

describe("WorkbenchComposer submission", () => {
  const checkpoint = { sequence: 0, sessionId: "session-1" };
  const input = { attachments: [], skills: [], text: "首次提交", type: "prompt" as const };
  const turnOptions = {
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    sandboxMode: "workspace-write",
  } as const;

  it("保留已确认的首发回执，临时目录交给后台分配", async () => {
    const receipt = { checkpoint, createdTask: task, taskId: task.id, turn };
    const onTaskCreated = vi.fn();
    const client = {
      submitTask: vi.fn(() => Promise.resolve(receipt)),
      readTask: vi.fn().mockRejectedValue(new Error("disconnected")),
    };
    await expect(
      startAcpTask(client, {
        projectId: "temporary",
        workspacePath: "/ignored",
        engine: "acp-test",
        input,
        idempotencyKey: "create",
        onTaskCreated,
        configure: (execute) => execute({}),
      }),
    ).resolves.toEqual(receipt);
    expect(client.submitTask).toHaveBeenCalledExactlyOnceWith(
      "temporary",
      { type: "acp-prompt", input, initialConfig: null, engine: "acp-test" },
      { idempotencyKey: "create" },
    );
    expect(onTaskCreated).toHaveBeenCalledExactlyOnceWith(task);
    expect(client.readTask).toHaveBeenCalledExactlyOnceWith("temporary", task.id);
  });

  it("接续只引用源任务，取消配置时不会发起请求", async () => {
    const client = {
      submitTask: vi.fn(() => Promise.resolve({ checkpoint, taskId: task.id, turn })),
      readTask: vi.fn().mockRejectedValue(new Error("disconnected")),
    };
    const target = {
      projectId: "codexly",
      engine: "acp-test",
      workspacePath: "/ignored",
      input,
      continuationSourceTaskId: "original",
      idempotencyKey: "continue",
    } as const;
    const controller = new AbortController();
    await expect(
      startAcpTask(client, {
        ...target,
        stop: { signal: controller.signal, wait: (operation) => operation },
        configure: (execute) => {
          controller.abort(new Error("cancel"));
          return execute({});
        },
      }),
    ).rejects.toThrow("cancel");
    expect(client.submitTask).not.toHaveBeenCalled();
    await startAcpTask(client, { ...target, configure: (execute) => execute({ model: "fast" }) });
    expect(client.submitTask).toHaveBeenCalledExactlyOnceWith(
      "codexly",
      {
        type: "acp-prompt",
        input,
        initialConfig: null,
        engine: "acp-test",
        continuationSourceTaskId: "original",
        configOverrides: { model: "fast" },
      },
      { idempotencyKey: "continue" },
    );
  });

  it("sends one business request and publishes the returned task", async () => {
    const onTaskCreated = vi.fn();
    const client = {
      submitTask: vi.fn(() =>
        Promise.resolve({ checkpoint, createdTask: task, taskId: task.id, turn }),
      ),
    };
    await startPromptTurn(client, {
      idempotencyKey: "submit-key",
      input,
      turnOptions,
      onTaskCreated,
      projectId: "codexly",
    });
    expect(client.submitTask).toHaveBeenCalledExactlyOnceWith(
      "codexly",
      { type: "prompt", input, options: turnOptions },
      { idempotencyKey: "submit-key" },
    );
    expect(onTaskCreated).toHaveBeenCalledExactlyOnceWith(task);
  });

  it("preserves request identity on failure without creating a task in the browser", async () => {
    const onTaskCreated = vi.fn();
    const client = {
      submitTask: vi
        .fn()
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValueOnce({ checkpoint, createdTask: task, taskId: task.id, turn }),
    };
    const options = {
      idempotencyKey: "same-key",
      input,
      turnOptions,
      onTaskCreated,
      projectId: "codexly",
    };
    await expect(startPromptTurn(client, options)).rejects.toThrow("unavailable");
    expect(onTaskCreated).not.toHaveBeenCalled();
    await startPromptTurn(client, options);
    expect(client.submitTask.mock.calls[0]).toEqual(client.submitTask.mock.calls[1]);
  });

  it("submits review intent with the existing task when selected", async () => {
    const client = {
      submitTask: vi.fn(() => Promise.resolve({ checkpoint, taskId: task.id, turn })),
    };
    await startTaskReview(client, {
      idempotencyKey: "review-key",
      projectId: "codexly",
      taskId: task.id,
      target: { type: "uncommitted_changes" },
    });
    expect(client.submitTask).toHaveBeenCalledExactlyOnceWith(
      "codexly",
      { type: "review", taskId: task.id, target: { type: "uncommitted_changes" } },
      { idempotencyKey: "review-key" },
    );
  });

  it("keeps explicit interrupt and steer actions", async () => {
    const client = { interruptTurn: vi.fn(), steerTurn: vi.fn() };
    await interruptPromptTurn(client, "codexly", task.id, turn.id, "interrupt-key");
    await steerPromptTurn(client, "codexly", task.id, turn.id, input, "steer-key");
    expect(client.interruptTurn).toHaveBeenCalledWith("codexly", task.id, turn.id, {
      idempotencyKey: "interrupt-key",
    });
    expect(client.steerTurn).toHaveBeenCalledWith("codexly", task.id, turn.id, input, {
      idempotencyKey: "steer-key",
    });
  });
});
