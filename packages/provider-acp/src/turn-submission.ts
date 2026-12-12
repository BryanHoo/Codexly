import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { AcpConnection } from "./connection.js";
import type { AcpEventProjection } from "./event-projection.js";
import { AgentTurnNotSubmittedError, type AgentProviderTurnInput } from "@codexly/core";
import { createAcpPrompt } from "./turn-input.js";
import { AcpModelUnavailableError } from "./model-refresh.js";
import type { AcpTurnDiagnostic } from "./agent-launcher.js";

const OUTPUT_STALL_MS = 120_000;

export function prepareAcpPrompt(
  agent: AcpConnection,
  directory: string,
  taskId: string,
  input: AgentProviderTurnInput,
  onRollback: (cleanup: () => Promise<void>) => void,
): Promise<ContentBlock[]> {
  return createAcpPrompt(
    input,
    agent.initialization.agentCapabilities?.promptCapabilities ?? {},
    join(directory, "attachments", createHash("sha256").update(taskId).digest("hex")),
    onRollback,
    agent.nativeImageFiles,
  );
}

/** 只在调用 ACP prompt 前声明“未提交”；一旦进入传输，断线和超时均保持结果未知。 */
export async function submitAcpTurn<T>(
  operation: (
    submitted: () => void,
    onRollback: (cleanup: () => Promise<void>) => void,
  ) => Promise<T>,
  refreshModel?: (agent: AcpConnection) => boolean,
): Promise<T> {
  const state = { submitted: false };
  let rollback: (() => Promise<void>) | undefined;
  try {
    return await operation(
      () => {
        state.submitted = true;
        rollback = undefined;
      },
      (cleanup) => {
        rollback = cleanup;
      },
    );
  } catch (error) {
    if (state.submitted) throw error;
    // 必须等待回滚完成才报告未提交；进入 prompt 后不能据失败响应删除仍可能被 Agent 使用的文件。
    try {
      await rollback?.();
    } catch (cleanupError) {
      throw new AgentTurnNotSubmittedError("ACP 输入未提交，附件清理失败", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    if (error instanceof AcpModelUnavailableError && refreshModel?.(error.connection))
      return submitAcpTurn(operation);
    if (error instanceof AgentTurnNotSubmittedError) throw error;
    throw new AgentTurnNotSubmittedError(
      error instanceof Error ? error.message : "ACP 输入未提交",
      { cause: error },
    );
  }
}

/** 应用持久化的发送身份贯穿 ACP。回执继续绑定本地回合，供界面及历史合并使用。 */
export async function sendAcpPrompt(
  agent: AcpConnection,
  sessionId: string,
  prompt: ContentBlock[],
  projection: AcpEventProjection,
  onDiagnostic?: (entry: AcpTurnDiagnostic) => void,
  waitingForUser?: () => boolean,
) {
  const started = performance.now();
  const report = (event: AcpTurnDiagnostic["event"], durationMs: number) => {
    try {
      onDiagnostic?.({
        event,
        phase: "running",
        taskId: projection.taskId,
        turnId: projection.turnId,
        durationMs: Math.round(durationMs),
        ...(event === "acp_prompt_output_stalled" && {
          waitingForUser: Number(waitingForUser?.() ?? false),
        }),
      });
    } catch {
      // 诊断写入失败不应改变在途回合或原始错误。
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const checkOutput = () => {
    const silentFor = performance.now() - (projection.lastUpdateAt ?? started);
    if (silentFor >= OUTPUT_STALL_MS) report("acp_prompt_output_stalled", silentFor);
    else timer = setTimeout(checkOutput, Math.ceil(OUTPUT_STALL_MS - silentFor)).unref();
  };
  // 每轮只观察一次持续静默。长工具执行和等待审批也可能静默，仍保留原有执行与取消语义。
  if (onDiagnostic) timer = setTimeout(checkOutput, OUTPUT_STALL_MS).unref();
  const result = await agent
    .prompt({ sessionId, prompt })
    .then(
      (value) => ({ value }),
      (error: unknown) => {
        if (onDiagnostic)
          report(
            agent.transport.signal.aborted ? "acp_prompt_connection_lost" : "acp_prompt_failed",
            performance.now() - started,
          );
        return { error };
      },
    )
    .finally(() => {
      clearTimeout(timer);
    });
  // 原回合的终态可以先于引导回执到达，持久化前先投影已受理的用户消息。
  await projection.pendingSteer?.catch(() => undefined);
  return "value" in result
    ? projection.finish(result.value.stopReason)
    : projection.fail(result.error instanceof Error ? result.error.message : "ACP 连接失败");
}
