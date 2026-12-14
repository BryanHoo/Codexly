import type {
  AcpAgentLaunchOptions,
  AcpAgentLauncher,
  AcpRuntimeDiagnostic,
} from "./agent-launcher.js";
import type { AcpProcessCommand } from "./process.js";
import type { AcpAgentCatalog } from "./agent-catalog.js";
import { launchNativeSession } from "./native-session-routing.js";
import { launchCatalogAgent } from "./codefree-adapter.js";
import { launchCodexSession } from "./codex-session-routing.js";
import { CODEFREE_ENGINE, launchSignedInCodefree } from "./codefree-authorization.js";

export function catalogLauncher(
  catalog: AcpAgentCatalog,
  onDiagnostic?: (entry: AcpRuntimeDiagnostic) => void,
): AcpAgentLauncher {
  return async (engine, scope, callbacks, options) => {
    const command = await catalog.command(engine, options?.allowDisabled);
    const env = { ...(await catalog.launchEnvironment()), ...command.env };
    const spec = { ...command, env, cwd: scope.rootPath };
    const start = (opts?: AcpAgentLaunchOptions, cmd: AcpProcessCommand = spec) =>
      launchCatalogAgent(engine, cmd, callbacks, {
        ...opts,
        ...(onDiagnostic && {
          onDiagnostic: (entry) => {
            onDiagnostic({ ...entry, provider: engine, projectId: scope.id });
          },
        }),
      });
    if (engine === "codex" && options?.codexSession)
      return launchCodexSession(spec, options.codexSession, (task) => start(options, task));
    // 设置登录与状态探测各自管理授权 stderr，普通项目连接只接受已登录状态。
    const startAgent = () =>
      engine === CODEFREE_ENGINE && !options?.onStderrLine
        ? launchSignedInCodefree(env, start, options)
        : start(options);
    return options?.allowDisabled || engine === "codex"
      ? startAgent()
      : launchNativeSession(engine, env, spec.cwd, startAgent);
  };
}
