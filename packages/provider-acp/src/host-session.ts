import type { AgentProvider } from "@codexly/core";
import {
  ReloadAgentMcpServersRequestSchema,
  ReviewAgentTaskRequestSchema,
  UploadAgentFeedbackRequestSchema,
  StopAgentSessionRequestSchema,
  AcpBackgroundTargetSchema,
  AcpGoalActionSchema,
  AgentImageMediaTypeSchema,
  AgentSkillReferenceSchema,
} from "@codexly/protocol";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const HostPromptInputSchema = Type.Object(
  {
    text: Type.String(),
    skills: Type.Array(AgentSkillReferenceSchema),
    directories: Type.Optional(
      Type.Array(Type.Object({ name: Type.String(), path: Type.String() }), { maxItems: 1500 }),
    ),
    files: Type.Array(
      Type.Object({ path: Type.String(), name: Type.String(), mediaType: Type.String() }),
    ),
    images: Type.Array(
      Type.Object({
        path: Type.String(),
        mediaType: AgentImageMediaTypeSchema,
        detail: Type.Union([
          Type.Literal("auto"),
          Type.Literal("high"),
          Type.Literal("low"),
          Type.Literal("original"),
        ]),
      }),
    ),
    textAttachments: Type.Array(Type.Object({ name: Type.String(), text: Type.String() })),
  },
  { additionalProperties: false },
);

/** 桌面宿主复用 Provider 会话端口，任务归属已由当前项目路由核验。 */
export async function dispatchAcpSession(
  provider: AgentProvider,
  id: string,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) {
  switch (method) {
    case "session.unsubscribe":
      return { taskId: id, status: await provider.unsubscribeTask(id) };
    case "session.memory":
      return provider.readThreadMemory?.(id) ?? { status: "unsupported", summary: null };
    case "session.mcp":
      return provider.listMcpServers(id);
    case "session.terminals":
      return provider.listBackgroundTerminals(id);
    case "session.terminate": {
      const terminal = params["terminalId"];
      if (typeof terminal !== "string" || !terminal) throw new Error("Invalid terminal");
      await provider.terminateBackgroundTerminal(id, terminal);
      return {
        status: "terminated",
        terminalId: terminal,
        terminals: await provider.listBackgroundTerminals(id),
      };
    }
    case "session.stop": {
      const input = params["input"];
      if (
        !Value.Check(StopAgentSessionRequestSchema, input) ||
        input.taskId !== id ||
        !provider.stopSession
      )
        throw new Error("Invalid session stop");
      await provider.stopSession(id, input.backgroundTaskId);
      return { status: "accepted", taskId: id };
    }
    case "session.reload": {
      const input = params["input"];
      if (!Value.Check(ReloadAgentMcpServersRequestSchema, input))
        throw new Error("Invalid reload request");
      return provider.reloadMcpServers(id, input.action);
    }
    case "session.compact":
      await provider.compactTask(id);
      return { status: "compacting", taskId: id };
    case "session.review": {
      const input = params["input"];
      if (!Value.Check(ReviewAgentTaskRequestSchema, input)) throw new Error("Invalid review");
      return { taskId: id, turn: await provider.startReview(id, input.target) };
    }
    case "session.feedback": {
      const input = params["input"];
      if (!Value.Check(UploadAgentFeedbackRequestSchema, input))
        throw new Error("Invalid feedback");
      await provider.uploadFeedback(id, input);
      return { status: "sent", taskId: id };
    }
    case "session.config.read":
      return provider.readSessionConfiguration?.(id);
    case "session.state.read":
      if (!provider.readSessionState) throw new Error("Unsupported ACP session state");
      signal.throwIfAborted();
      return provider.readSessionState(id);
    case "session.rewind": {
      const turn = params["expectedTurnId"];
      if (
        Object.keys(params).length !== 2 ||
        typeof turn !== "string" ||
        !turn.trim() ||
        turn.length > 512
      )
        throw new Error("Invalid ACP rewind target");
      if (!provider.rewindLastTurn) throw new Error("ACP rewind is unavailable");
      signal.throwIfAborted();
      await provider.rewindLastTurn(id, turn);
      return {};
    }
    case "session.background.cancel": {
      const target = params["target"];
      if (!Value.Check(AcpBackgroundTargetSchema, target))
        throw new Error("Invalid ACP background target");
      if (!provider.cancelBackground) throw new Error("ACP background cancellation is unavailable");
      await provider.cancelBackground(id, target);
      return {};
    }
    case "session.goal.control": {
      const action = params["action"];
      if (Object.keys(params).length !== 2 || !Value.Check(AcpGoalActionSchema, action))
        throw new Error("Invalid ACP goal action");
      if (action === "clear") {
        await provider.clearGoal(id);
        return { cleared: true };
      }
      return {
        goal: await provider.updateGoal(id, { status: action === "pause" ? "paused" : "active" }),
      };
    }
    case "session.config.write": {
      const value = params["value"];
      const configId = params["configId"];
      if (
        typeof configId !== "string" ||
        !configId ||
        (typeof value !== "boolean" && typeof value !== "string")
      )
        throw new Error("Invalid config value");
      if (!provider.setSessionConfiguration) throw new Error("Unsupported session config");
      return provider.setSessionConfiguration(id, configId, value);
    }
    default:
      throw new Error("Unsupported ACP session request");
  }
}

export async function stopHostAcpPrompt(provider: AgentProvider, params: Record<string, unknown>) {
  const key = params["idempotencyKey"];
  if (
    typeof key !== "string" ||
    key.length > 128 ||
    !key.trim() ||
    Object.keys(params).length !== 1
  )
    throw new Error("Invalid ACP submission identity");
  if (!provider.stopSubmission) throw new Error("ACP stop is unavailable");
  await provider.stopSubmission(key);
  return {};
}
