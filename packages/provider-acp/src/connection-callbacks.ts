import { airGoalClientMeta } from "./goal.js";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { AcpSessionMetadata } from "./session-metadata.js";

export interface AcpClientCallbacks {
  /** 更新直接增量交付；上层按 sessionId 路由，禁止在这里重建整个历史。 */
  onUpdate?(notification: acp.SessionNotification, historical: boolean): void | Promise<void>;
  supportsSubagents?: boolean;
  supportsGoals?: boolean;
  onAgentRewind?(sessionId: string): void;
  supportsRequestElicitation?: boolean;
  subagentRoot?(sessionId: string): string | undefined;
  resetSubagentWork?(rootSessionId: string): void;
  onSessionState?(sessionId: string, state: AcpSessionMetadata): void | Promise<void>;
  requestElicitation?(
    request: acp.CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse>;
  onElicitationComplete?(id: string): void;
  requestPermission?(
    request: acp.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse>;
}

export function acpClientCapabilities(callbacks: AcpClientCallbacks): acp.ClientCapabilities {
  // 文件与终端由 agent 自行执行，只有实现了对应客户端方法才能声明能力。
  return {
    session: {
      configOptions: { boolean: {} },
      ...(callbacks.onUpdate && callbacks.onAgentRewind && !callbacks.supportsGoals
        ? { rewind: {} }
        : {}),
      // ACP v1 通过显式能力对象启用实时通知和压缩历史回放。
      ...(callbacks.onUpdate ? { notices: {}, compaction: {}, cursors: {} } : {}),
    },
    ...(callbacks.onUpdate ? { plan: {} } : {}),
    ...(callbacks.supportsSubagents ? { subagents: {} } : {}),
    ...(callbacks.supportsGoals ? { _meta: airGoalClientMeta } : {}),
    ...(callbacks.requestElicitation || callbacks.supportsRequestElicitation
      ? { elicitation: { form: {}, url: {} } }
      : {}),
  };
}
