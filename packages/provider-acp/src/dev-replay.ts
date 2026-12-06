import { isAbsolute } from "node:path";
import type { AcpAgentCatalogPage } from "@codexly/protocol";

export const replayEngine = "acp-replay-dev";

export const replayCatalog: AcpAgentCatalogPage = {
  agents: [
    {
      engine: replayEngine,
      name: "Replay (dev)",
      description: "Local scripted ACP showcase",
      installed: true,
      enabled: true,
      detected: true,
      environmentKeys: [],
    },
  ],
};

export function readDevReplay(environment: NodeJS.ProcessEnv) {
  const command = environment["CODEXLY_DEV_REPLAY_NODE"];
  const script = environment["CODEXLY_DEV_REPLAY_SCRIPT"];
  // 只接收开发启动器提供的绝对路径。Replay 身份随宿主退出销毁。
  if (command && script && isAbsolute(command) && isAbsolute(script))
    return { command, args: [script] };
}
