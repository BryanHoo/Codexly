import { expect, it, vi } from "vitest";
import { AgentTurnNotSubmittedError } from "@codexly/core";
import { sendAcpPrompt, submitAcpTurn } from "./turn-submission.js";
import { AcpEventProjection } from "./event-projection.js";
import { AcpConnection } from "./connection.js";

it("ACP 回合停止输出时只报警一次，迟到的完成仍正常处理", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const pending = Promise.withResolvers<{ stopReason: string }>();
    const agent = Object.create(AcpConnection.prototype) as AcpConnection;
    vi.spyOn(agent, "prompt").mockReturnValue(pending.promise);
    const projection = new AcpEventProjection("task", "turn", vi.fn());
    const report = vi.fn();
    const result = sendAcpPrompt(agent, "session", [], projection, report);
    await vi.advanceTimersByTimeAsync(90_000);
    await projection.ingest({
      sessionUpdate: "agent_message_chunk",
      messageId: "answer",
      content: { type: "text", text: "partial" },
    });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "acp_prompt_output_stalled",
        taskId: "task",
        turnId: "turn",
        durationMs: 120_000,
      }),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(report).toHaveBeenCalledOnce();
    pending.resolve({ stopReason: "end_turn" });
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("未提交失败等待回滚完成，保留原有未提交错误身份", async () => {
  const gate = Promise.withResolvers<undefined>();
  const error = new AgentTurnNotSubmittedError("配置失败");
  const cleanup = vi.fn(() => gate.promise);
  const result = submitAcpTurn((_submitted, onRollback) => {
    onRollback(cleanup);
    return Promise.reject(error);
  });
  const settled = vi.fn();
  const assertion = expect(result).rejects.toBe(error);
  void result.then(settled, settled);
  await vi.waitFor(() => {
    expect(cleanup).toHaveBeenCalledOnce();
  });
  expect(settled).not.toHaveBeenCalled();
  gate.resolve(undefined);
  await assertion;
});

it("提交边界之后的失败不回滚，也不误报未提交", async () => {
  const cleanup = vi.fn();
  const error = new Error("传输结果未知");
  await expect(
    submitAcpTurn((submitted, onRollback) => {
      onRollback(cleanup);
      submitted();
      return Promise.reject(error);
    }),
  ).rejects.toBe(error);
  expect(cleanup).not.toHaveBeenCalled();
});

it("回滚失败明确报告并保留原始与清理错误", async () => {
  const original = new Error("会话失败");
  const cleanupError = new Error("磁盘拒绝删除");
  const result = submitAcpTurn((_submitted, onRollback) => {
    onRollback(() => Promise.reject(cleanupError));
    return Promise.reject(original);
  });
  await expect(result).rejects.toMatchObject({
    name: "AgentTurnNotSubmittedError",
    message: "ACP 输入未提交，附件清理失败",
    cause: { errors: [original, cleanupError] },
  });
});
