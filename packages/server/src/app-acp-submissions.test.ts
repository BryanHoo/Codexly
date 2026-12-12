import type { AgentTask } from "@codexly/protocol";
import { expect, it, vi } from "vitest";
import { createCodexlyServer } from "./app.js";
import {
  closeCallbacks,
  createProvider,
  createServerOptions,
  createSettingsRepository,
} from "./app-all.test-support.js";
import { createWorkspace, openRepository } from "./sqlite-state-repository.test-support.js";
import {
  AgentModelUnavailableError,
  AcpStartupError,
  AgentTurnNotSubmittedError,
  type TaskSubmissionRepository,
} from "@codexly/core";

const turn = {
  id: "acp-turn",
  status: "running" as const,
  items: [],
  startedAt: "2026-11-10T00:00:00.000Z",
  completedAt: null,
  error: null,
};
const request = {
  method: "POST" as const,
  url: "/v1/projects/codexly/submissions",
  headers: { "idempotency-key": "acp-prompt-once" },
  payload: {
    type: "acp-prompt",
    taskId: "task-1",
    input: { type: "prompt", attachments: [], skills: [], text: "继续旧会话" },
  },
};

async function fixture(repository?: TaskSubmissionRepository) {
  const h = createProvider(),
    settings = createSettingsRepository();
  const startConfiguredTurn = vi.fn(() => Promise.resolve(turn));
  const stopSubmission = vi.fn(() => Promise.resolve());
  const readTaskMetadata = vi.fn<(id: string) => Promise<AgentTask | undefined>>();
  const app = await createCodexlyServer(
    createServerOptions(
      { ...h.provider, startConfiguredTurn, readTaskMetadata, stopSubmission },
      {
        settingsRepository: settings.repository,
        ...(repository ? { submissionRepository: repository } : {}),
      },
    ),
  );
  closeCallbacks.push(() => app.close());
  return { ...h, ...settings, startConfiguredTurn, readTaskMetadata, stopSubmission, app };
}

it("启动失败只公开固定原因，修复后可用原键发送", async () => {
  const h = await fixture();
  const cause = new AcpStartupError("CODEX_HOME_MISSING", new Error("/private/path"));
  h.startConfiguredTurn.mockRejectedValueOnce(new AgentTurnNotSubmittedError("private", { cause }));
  const response = await h.app.inject(request);
  expect(response.statusCode).toBe(502);
  expect(response.json()).toEqual({
    code: "PROVIDER_ERROR",
    message: "CODEX_HOME_MISSING",
    retryable: false,
  });
  expect((await h.app.inject(request)).statusCode).toBe(201);
});

it("按项目和提交键停止，可先于首发请求完成", async () => {
  const h = await fixture();
  const response = await h.app.inject({
    method: "POST",
    url: `${request.url}/${request.headers["idempotency-key"]}/stop`,
    headers: request.headers,
    payload: {},
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(h.stopSubmission).toHaveBeenCalledExactlyOnceWith(request.headers["idempotency-key"]);
  expect(h.startConfiguredTurn).not.toHaveBeenCalled();
});

it("ACP 创建明确未执行时允许原键重试，不遗留 creating 占用", async () => {
  const h = await fixture();
  h.startTask.mockRejectedValueOnce(new AgentTurnNotSubmittedError("工作目录暂不可用"));
  const payload = { type: "acp-prompt", engine: "codex", input: request.payload.input };
  expect((await h.app.inject({ ...request, payload })).statusCode).toBe(502);
  const retried = await h.app.inject({ ...request, payload });
  expect(retried.statusCode, retried.body).toBe(201);
  expect(h.startTask).toHaveBeenCalledTimes(2);
  expect(h.startConfiguredTurn).toHaveBeenCalledOnce();
});

it("ACP 创建结果未知时保留原键保护，禁止重复创建任务", async () => {
  const h = await fixture();
  h.startTask.mockRejectedValueOnce(new Error("任务写入回执丢失"));
  const payload = { type: "acp-prompt", engine: "codex", input: request.payload.input };
  expect((await h.app.inject({ ...request, payload })).statusCode).toBe(502);
  const retried = await h.app.inject({ ...request, payload });
  expect(retried.statusCode).toBe(409);
  expect(retried.json()).toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
  expect(h.startTask).toHaveBeenCalledOnce();
  expect(h.startConfiguredTurn).not.toHaveBeenCalled();
});

it("ACP 续聊使用权威会话配置，不读取模型列表、不写旧设置且重复提交只执行一次", async () => {
  const h = await fixture();
  const first = await h.app.inject(request),
    repeated = await h.app.inject(request);
  expect(first.statusCode, first.body).toBe(201);
  expect(repeated.json()).toEqual(first.json());
  expect(first.json()).toMatchObject({
    taskId: "task-1",
    turn: { id: "acp-turn" },
    checkpoint: { sequence: 0 },
  });
  expect(h.startConfiguredTurn).toHaveBeenCalledExactlyOnceWith(
    "task-1",
    expect.objectContaining({ text: "继续旧会话" }),
  );
  expect(h.startTurn).not.toHaveBeenCalled();
  expect(h.listModels).not.toHaveBeenCalled();
  expect(h.writeTaskSettings).not.toHaveBeenCalled();
  expect(
    (await h.app.inject({ ...request, payload: { ...request.payload, taskId: "foreign" } }))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await h.app.inject({
        ...request,
        headers: { "idempotency-key": "foreign" },
        payload: { ...request.payload, taskId: "foreign" },
      })
    ).statusCode,
  ).toBe(404);
  expect(h.startConfiguredTurn).toHaveBeenCalledOnce();
});

it("ACP 提交拒绝旧配置字段，不静默删除后继续执行", async () => {
  const h = await fixture();
  expect(
    (await h.app.inject({ ...request, payload: { ...request.payload, options: { model: "old" } } }))
      .statusCode,
  ).toBe(400);
  expect(h.startConfiguredTurn).not.toHaveBeenCalled();
});

it("ACP 新任务按请求引擎创建，重复提交保留应用任务身份", async () => {
  const h = await fixture();
  const payload = { type: "acp-prompt", engine: "claude", input: request.payload.input };
  const first = await h.app.inject({ ...request, payload });
  const repeated = await h.app.inject({ ...request, payload });
  expect(first.statusCode, first.body).toBe(201);
  expect(repeated.json()).toEqual(first.json());
  expect(first.json()).toMatchObject({ createdTask: { id: "task-1" }, taskId: "task-1" });
  expect(h.startTask).toHaveBeenCalledExactlyOnceWith({ engine: "claude" });
  expect(h.startConfiguredTurn).toHaveBeenCalledOnce();
  expect(h.writeTaskSettings).not.toHaveBeenCalled();
});

it("ACP 首发在 Agent 启动阻塞时发布任务目录变更，重放提交不重复发布", async () => {
  const h = await fixture();
  await h.app.ready();
  const changes: unknown[] = [];
  const socket = await h.app.injectWS(
    "/v1/workbench/events",
    { headers: { host: "127.0.0.1:3210", origin: "http://127.0.0.1:3210" } },
    {
      onInit(socket) {
        socket.on("message", (data: { toString(): string }) =>
          changes.push(JSON.parse(data.toString())),
        );
      },
    },
  );
  const launch = Promise.withResolvers<typeof turn>();
  h.startConfiguredTurn.mockReturnValue(launch.promise);
  const submission = {
    ...request,
    payload: { type: "acp-prompt", engine: "codex", input: request.payload.input },
  };
  const pending = Promise.resolve(h.app.inject(submission));
  try {
    await vi.waitFor(() => {
      expect(h.startConfiguredTurn).toHaveBeenCalledOnce();
      expect(changes).toContainEqual({ type: "project-tasks.changed", projectId: "codexly" });
    });
    launch.resolve(turn);
    const response = await pending;
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ taskId: "task-1", createdTask: { id: "task-1" } });
    expect((await h.app.inject(submission)).json()).toEqual(response.json());
    expect(changes).toEqual([
      { type: "workbench.ready" },
      { type: "project-tasks.changed", projectId: "codexly" },
    ]);
  } finally {
    launch.resolve(turn);
    socket.terminate();
    await pending;
  }
});

it("ACP 未授权附件和跨引擎续聊在执行前拒绝", async () => {
  const h = await fixture();
  const attachment = await h.app.inject({
    ...request,
    payload: {
      ...request.payload,
      input: { ...request.payload.input, attachments: [{ id: "foreign-upload" }] },
    },
  });
  expect(attachment.statusCode).toBe(404);
  const engine = await h.app.inject({
    ...request,
    headers: { "idempotency-key": "wrong-engine" },
    payload: { ...request.payload, engine: "claude" },
  });
  expect(engine.statusCode).toBe(400);
  expect(h.startConfiguredTurn).not.toHaveBeenCalled();
});

it("缺少 ACP 端口时明确拒绝且不调用旧发送端口", async () => {
  const h = createProvider();
  const app = await createCodexlyServer(createServerOptions(h.provider));
  closeCallbacks.push(() => app.close());
  expect((await app.inject(request)).statusCode).toBe(503);
  expect(h.startTurn).not.toHaveBeenCalled();
});

it("ACP 明确未提交时可以使用原幂等身份重试", async () => {
  const h = await fixture();
  h.startConfiguredTurn.mockRejectedValueOnce(new AgentTurnNotSubmittedError("配置尚不可用"));
  expect((await h.app.inject(request)).statusCode).toBe(502);
  const retried = await h.app.inject(request);
  expect(retried.statusCode, retried.body).toBe(201);
  expect(h.startConfiguredTurn).toHaveBeenCalledTimes(2);
});

it("模型不可用时明确返回错误码并保留原任务供修正后重试", async () => {
  const h = await fixture();
  const payload = {
    type: "acp-prompt",
    engine: "acp-codefree-o",
    initialConfig: null,
    configOverrides: { model: "codefree/old" },
    input: request.payload.input,
  };
  h.startConfiguredTurn.mockRejectedValueOnce(new AgentModelUnavailableError());
  const rejected = await h.app.inject({ ...request, payload });
  expect(rejected.statusCode, rejected.body).toBe(409);
  expect(rejected.json()).toMatchObject({ code: "ACP_MODEL_UNAVAILABLE", retryable: false });
  const retried = await h.app.inject({
    ...request,
    headers: { "idempotency-key": "acp-model-corrected" },
    payload: {
      ...payload,
      recoveryKey: request.headers["idempotency-key"],
      configOverrides: { model: "codefree/current" },
    },
  });
  expect(retried.statusCode, retried.body).toBe(201);
  expect(h.startTask).toHaveBeenCalledOnce();
});

it("ACP 提交结果不确定时跨服务重启禁止重复 prompt", { timeout: 15_000 }, async () => {
  const root = await createWorkspace();
  const repository = await openRepository(root),
    first = await fixture(repository);
  first.startConfiguredTurn.mockRejectedValueOnce(new Error("transport lost after submission"));
  expect((await first.app.inject(request)).statusCode).toBe(502);
  await first.app.close();
  await repository.close();
  const reopened = await openRepository(root),
    second = await fixture(reopened);
  const response = await second.app.inject(request);
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json()).toMatchObject({ code: "SUBMISSION_OUTCOME_UNKNOWN" });
  expect(second.startConfiguredTurn).not.toHaveBeenCalled();
});

it("首发配置随同持久提交交付，重试不重复执行或写旧设置", async () => {
  const h = await fixture();
  const payload = {
    type: "acp-prompt",
    engine: "codex",
    input: request.payload.input,
    initialConfig: { enabled: false, model: "raw-model" },
  };
  const first = await h.app.inject({ ...request, payload });
  expect(first.statusCode, first.body).toBe(201);
  expect((await h.app.inject({ ...request, payload })).json()).toEqual(first.json());
  expect(h.startConfiguredTurn).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({ text: "继续旧会话" }),
    payload.initialConfig,
  );
  expect(h.writeTaskSettings).not.toHaveBeenCalled();
  const changed = await h.app.inject({
    ...request,
    payload: { ...payload, initialConfig: { enabled: true } },
  });
  expect(changed.statusCode).toBe(409);
});

it("首发配置失败后跨服务重启沿用已创建任务和配置", { timeout: 15000 }, async () => {
  const root = await createWorkspace();
  const repository = await openRepository(root),
    first = await fixture(repository);
  const payload = {
    type: "acp-prompt",
    engine: "claude",
    input: request.payload.input,
    initialConfig: { enabled: false },
  };
  first.startConfiguredTurn.mockRejectedValueOnce(
    new AgentTurnNotSubmittedError("配置失败，未发送"),
  );
  expect((await first.app.inject({ ...request, payload })).statusCode).toBe(502);
  expect(first.startTask).toHaveBeenCalledOnce();
  await first.app.close();
  await repository.close();
  const reopened = await openRepository(root),
    second = await fixture(reopened);
  const response = await second.app.inject({ ...request, payload });
  expect(response.statusCode, response.body).toBe(201);
  expect(second.startTask).not.toHaveBeenCalled();
  expect(second.startConfiguredTurn).toHaveBeenCalledExactlyOnceWith(
    "task-1",
    expect.objectContaining({ text: "继续旧会话" }),
    { enabled: false },
  );
});

it.each([null, { enabled: false }])(
  "修改首发配置 %j 时复用任务，旧请求此后禁止再次执行",
  async (initialConfig) => {
    const h = await fixture();
    const payload = {
      type: "acp-prompt",
      engine: "claude",
      input: request.payload.input,
      initialConfig,
    };
    h.startConfiguredTurn.mockRejectedValueOnce(new AgentTurnNotSubmittedError("配置失败"));
    expect((await h.app.inject({ ...request, payload })).statusCode).toBe(502);
    const defaultArgs = ["task-1", expect.objectContaining({ text: "继续旧会话" })] as const;
    expect(h.startConfiguredTurn).toHaveBeenNthCalledWith(
      1,
      ...defaultArgs,
      ...(initialConfig === null ? [] : [initialConfig]),
    );
    const recovered = await h.app.inject({
      ...request,
      headers: { "idempotency-key": "changed" },
      payload: { ...payload, initialConfig: { enabled: true }, recoveryKey: "acp-prompt-once" },
    });
    expect(recovered.statusCode, recovered.body).toBe(201);
    expect(h.startTask).toHaveBeenCalledOnce();
    expect(h.startConfiguredTurn).toHaveBeenLastCalledWith(
      "task-1",
      expect.objectContaining({ text: "继续旧会话" }),
      { enabled: true },
    );
    expect((await h.app.inject({ ...request, payload })).statusCode).toBe(409);
    expect(h.startConfiguredTurn).toHaveBeenCalledTimes(2);
  },
);

it("服务重启后修改配置仍原子恢复到同一任务", { timeout: 15000 }, async () => {
  const root = await createWorkspace();
  const repository = await openRepository(root),
    first = await fixture(repository);
  const payload = {
    type: "acp-prompt",
    engine: "claude",
    input: request.payload.input,
    initialConfig: { enabled: false },
  };
  first.startConfiguredTurn.mockRejectedValueOnce(new AgentTurnNotSubmittedError("配置失败"));
  expect((await first.app.inject({ ...request, payload })).statusCode).toBe(502);
  await first.app.close();
  await repository.close();
  const reopened = await openRepository(root),
    second = await fixture(reopened);
  const recovered = await second.app.inject({
    ...request,
    headers: { "idempotency-key": "after-restart" },
    payload: { ...payload, initialConfig: { enabled: true }, recoveryKey: "acp-prompt-once" },
  });
  expect(recovered.statusCode, recovered.body).toBe(201);
  expect(second.startTask).not.toHaveBeenCalled();
  expect(second.startConfiguredTurn).toHaveBeenCalledExactlyOnceWith(
    "task-1",
    expect.objectContaining({ text: "继续旧会话" }),
    { enabled: true },
  );
  expect((await second.app.inject({ ...request, payload })).statusCode).toBe(409);
});

it("旧请求已读准备态后遇到恢复转交，仍不能重新发送", { timeout: 15000 }, async () => {
  const { createMemorySubmissionRepository } = await import("./task-submission-service.js");
  const repository = createMemorySubmissionRepository(100),
    first = await fixture(repository);
  const payload = {
    type: "acp-prompt",
    engine: "claude",
    input: request.payload.input,
    initialConfig: { enabled: false },
  };
  first.startConfiguredTurn.mockRejectedValueOnce(new AgentTurnNotSubmittedError("配置失败"));
  await first.app.inject({ ...request, payload });
  let release!: () => void, captured!: () => void;
  const blocked = new Promise<void>((done) => {
      release = done;
    }),
    seen = new Promise<void>((done) => {
      captured = done;
    });
  const read = repository.readSubmission.bind(repository);
  vi.spyOn(repository, "readSubmission").mockImplementationOnce(async (project, key) => {
    const snapshot = await read(project, key);
    captured();
    await blocked;
    return snapshot;
  });
  const stale = first.app.inject({ ...request, payload }).then((response) => response);
  await seen;
  const second = await fixture(repository);
  try {
    const recovered = await second.app.inject({
      ...request,
      headers: { "idempotency-key": "racing" },
      payload: { ...payload, initialConfig: { enabled: true }, recoveryKey: "acp-prompt-once" },
    });
    expect(recovered.statusCode, recovered.body).toBe(201);
  } finally {
    release();
  }
  expect((await stale).statusCode).toBe(409);
  expect(first.startConfiguredTurn).toHaveBeenCalledOnce();
  expect(second.startConfiguredTurn).toHaveBeenCalledOnce();
});

it("接续请求只创建并发送到新任务一次，跨项目来源无法读取", async () => {
  const h = await fixture();
  h.readTaskMetadata
    .mockResolvedValueOnce({
      id: "source",
      projectId: "other",
      title: "不可访问",
      engine: "codex",
      pinned: false,
      updatedAt: "2026-11-26T00:00:00.000Z",
    })
    .mockResolvedValue({
      id: "source",
      projectId: "codexly",
      title: "导出",
      engine: "codex",
      pinned: false,
      updatedAt: "2026-11-26T00:00:00.000Z",
    });
  const payload = {
    type: "acp-prompt",
    engine: "claude",
    continuationSourceTaskId: "source",
    initialConfig: {},
    input: request.payload.input,
  };
  const invalid = await h.app.inject({
    ...request,
    headers: { "idempotency-key": "invalid-source" },
    payload,
  });
  expect(invalid.statusCode).toBe(404);
  expect(h.startTask).not.toHaveBeenCalled();
  const created = await h.app.inject({ ...request, payload });
  expect(created.statusCode, created.body).toBe(201);
  expect((await h.app.inject({ ...request, payload })).json()).toEqual(created.json());
  expect(h.startTask).toHaveBeenCalledExactlyOnceWith({ engine: "claude" });
  expect(h.startConfiguredTurn).toHaveBeenCalledExactlyOnceWith(
    "task-1",
    expect.objectContaining({ continuationSourceTaskId: "source", text: "继续旧会话" }),
    {},
  );
});
