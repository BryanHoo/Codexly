import { homedir } from "node:os";
import { join, resolve } from "node:path";
import JSON5 from "json5";
import type { AcpConfigOption, AcpConfigValues, AgentEngine } from "@codexly/protocol";
import {
  claudeHome,
  codexRevision,
  fileRevision,
  object,
  readConfig,
} from "./native-connection.js";
import { CODEFREE_ENGINE, codefreeCredentialRevision } from "./codefree-authorization.js";
import { hasAcpModel, isAcpModelOption } from "./model-refresh.js";
import type { AcpAgentHandle } from "./agent-launcher.js";
import type { AcpConnection } from "./connection.js";

export function isOpenCode(engine: AgentEngine) {
  return engine === "acp-opencode" || engine === "acp-opencode-v2";
}

function paths(engine: AgentEngine, env: NodeJS.ProcessEnv, cwd: string) {
  const home = env["OPENCODE_TEST_HOME"] ?? env["HOME"] ?? homedir();
  const files = (dir: string, ...names: string[]) => names.map((name) => resolve(cwd, dir, name));
  if (engine === "claude")
    return { files: files(claudeHome(env), "settings.json", ".credentials.json") };
  if (engine === "acp-gemini")
    return {
      files: files(
        join(env["GEMINI_CLI_HOME"] ?? home, ".gemini"),
        "settings.json",
        "oauth_creds.json",
        ".env",
      ),
    };
  if (engine === "acp-qwen-code")
    return {
      files: files(
        env["QWEN_HOME"] ?? join(home, ".qwen"),
        "settings.json",
        "oauth_creds.json",
        ".env",
      ),
    };
  if (engine === "acp-github-copilot-cli")
    return {
      files: files(env["COPILOT_HOME"] ?? join(home, ".copilot"), "config.json", "hosts.json"),
    };
  const codefree = engine === CODEFREE_ENGINE;
  if (!codefree && !isOpenCode(engine)) return;
  const dir = codefree
    ? join(home, ".codefree-o", ".config")
    : join(env["XDG_CONFIG_HOME"] ?? join(home, ".config"), "opencode");
  const configs = files(dir, "config.json", "opencode.json", "opencode.jsonc");
  if (env["OPENCODE_CONFIG"]) configs.push(resolve(cwd, env["OPENCODE_CONFIG"]));
  if (env["OPENCODE_CONFIG_DIR"])
    configs.push(...files(env["OPENCODE_CONFIG_DIR"], "opencode.json", "opencode.jsonc"));
  const auth = codefree
    ? []
    : files(join(env["XDG_DATA_HOME"] ?? join(home, ".local", "share"), "opencode"), "auth.json");
  return { files: [...configs, ...auth], configs };
}

/** 启动快照与运行中连接使用相同的配置身份。仅检查当前 Agent，不启动轮询。 */
export async function nativeRevision(engine: AgentEngine, env: NodeJS.ProcessEnv, cwd: string) {
  if (engine === "codex") return codexRevision(env, cwd);
  const source = paths(engine, env, cwd);
  if (!source) return;
  const [revision, account] = await Promise.all([
    fileRevision(source.files),
    engine === CODEFREE_ENGINE ? codefreeCredentialRevision(env) : undefined,
  ]);
  return revision + ":" + (account ?? "");
}

async function readModel(configs: string[], env: NodeJS.ProcessEnv) {
  const contents = await Promise.all(
    configs.map((path) =>
      readConfig(path).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("无法读取供应商配置");
        return "";
      }),
    ),
  );
  let model: string | undefined;
  for (const content of [...contents, env["OPENCODE_CONFIG_CONTENT"] ?? ""]) {
    if (content === undefined) throw new Error("供应商配置过大");
    if (!content.trim()) continue;
    try {
      const selected = object(JSON5.parse(content))["model"];
      if (typeof selected === "string") model = selected;
    } catch {
      throw new Error("供应商配置无效，请检查原生配置文件");
    }
  }
  return model && model.indexOf("/") > 0 ? model : undefined;
}

export async function launchNativeSession(
  engine: AgentEngine,
  env: NodeJS.ProcessEnv,
  cwd: string,
  start: () => Promise<AcpAgentHandle>,
) {
  const source = paths(engine, env, cwd);
  if (!source) return start();
  const revision = () => nativeRevision(engine, env, cwd);
  const before = await revision();
  const model = source.configs ? await readModel(source.configs, env) : undefined;
  const handle = await start();
  handle.connection.routeChanged = async () => before !== (await revision());
  if (model) handle.connection.nativeModel = model;
  return handle;
}

/** 仅处理明确使用 provider/model 的适配器。保留同供应商下任务选择的模型和子路径。 */
export function routedValues(
  connection: AcpConnection,
  options: AcpConfigOption[],
  values: AcpConfigValues,
): AcpConfigValues {
  const model = connection.nativeModel;
  if (!model) return values;
  const option = options.find(isAcpModelOption);
  if (!option) return values;
  const previous = values[option.id] ?? option.currentValue;
  const prefix = model.slice(0, model.indexOf("/") + 1);
  if (
    typeof previous === "string" &&
    previous.startsWith(prefix) &&
    hasAcpModel(options, option.id, previous)
  )
    return values;
  // 禁止按相同模型名猜测其他地址，只接受当前配置明确选中的完整 ID。
  return { ...values, [option.id]: model };
}
