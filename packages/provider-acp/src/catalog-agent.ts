import { connectCodefree } from "./codefree-client.js";
import type { AcpClientCallbacks } from "./connection.js";
import type { AcpAgentLaunchOptions } from "./agent-launcher.js";
import { AcpProcess, type AcpProcessCommand } from "./process.js";
import { AcpStartupError } from "@codexly/core";
import { diagnoseCodexStartup } from "./native-connection.js";
export function launchCatalogAgent(
  engine: string,
  spec: AcpProcessCommand,
  callbacks: AcpClientCallbacks = {},
  options: AcpAgentLaunchOptions = {},
) {
  return AcpProcess.start(spec, callbacks, options)
    .then(async (handle) => {
      if (engine !== "acp-codefree-o") return handle;
      try {
        return await connectCodefree(handle, options);
      } catch (error) {
        await handle.close();
        throw error;
      }
    })
    .catch(async (error: unknown) => {
      if (options.signal?.aborted) throw error;
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT") throw new AcpStartupError("ACP_COMMAND_NOT_FOUND", error);
      if (code === "EACCES" || code === "EPERM")
        throw new AcpStartupError("ACP_COMMAND_DENIED", error);
      if (engine === "codex")
        throw await diagnoseCodexStartup(error, spec.cwd, { ...process.env, ...spec.env });
      throw error;
    });
}
