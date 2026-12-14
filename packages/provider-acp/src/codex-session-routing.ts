import { RequestError } from "@agentclientprotocol/sdk";
import { join, resolve } from "node:path";
import { mkdir, mkdtemp, rm, symlink, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { stringify } from "smol-toml";
import { repairCodexRollouts } from "./codex-rollout-path.js";
import {
  readCodexConfig,
  endpoint,
  codexApiKey,
  object,
  codexRevision,
} from "./native-connection.js";
import type { AcpAgentHandle, CodexSessionRoute } from "./agent-launcher.js";
import type { AcpProcessCommand } from "./process.js";

/** 仅接受本次恢复的供应商冲突。策略限制、写入占用和普通内部错误不能触发换路。 */
export function codexResumeProvider(error: unknown, sessionId: string): string | undefined {
  if (!(error instanceof RequestError) || ![-32600, -32603].includes(error.code)) return;
  const data = error.data as Record<string, unknown> | undefined;
  if (data?.["sessionId"] !== undefined && data["sessionId"] !== sessionId) return;
  const reason = data?.["reason"];
  let provider: unknown;
  if (reason !== undefined) {
    if (reason !== "model_provider_mismatch" && reason !== "model_provider_not_configured") return;
    provider = data?.["modelProvider"];
  } else {
    // 2.13 及以前只在 details 或消息首行返回原生错误，后面可能附加配置目录提示。
    const detail = error.code === -32603 ? data?.["details"] : error.message;
    if (typeof detail !== "string") return;
    provider =
      /^(?:failed to load configuration: )?Cannot change this thread's model provider from `([^`]+)` to `[^`\r\n]+` on resume\.(?=\r?\n|$)/u.exec(
        detail,
      )?.[1] ??
      /^(?:failed to load configuration: )?This chat uses model provider [“"]([^”"]+)[”"], which is no longer configured\./u.exec(
        detail,
      )?.[1];
  }
  return typeof provider === "string" && /^[\p{L}\p{N}_.-]{1,128}$/u.test(provider)
    ? provider
    : undefined;
}

type Command = AcpProcessCommand & { cleanup?: () => Promise<void> };
type Native = Awaited<ReturnType<typeof readCodexConfig>>;

function rolloutDatabase(native: Native, env: NodeJS.ProcessEnv) {
  const home = env["CODEX_SQLITE_HOME"] ?? native.effective["sqlite_home"];
  return resolve(native.directory, typeof home === "string" ? home : "", "state_5.sqlite");
}

/** 同名表会与磁盘配置深合并，内置 openai 又不能重定义。仅这两种情况隔离配置，
 * 原生会话、索引及工作目录仍指向原位置，不能把历史副本当作另一个线程。 */
async function isolatedCommand(
  command: AcpProcessCommand,
  native: Native,
  target: string,
  provider: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  key?: string,
): Promise<Command> {
  const { directory, config } = native;
  const home = await mkdtemp(join(tmpdir(), "codexly-route-"));
  const database = rolloutDatabase(native, env);
  const cleanup = async () => {
    try {
      // 旧线程可能派生分支或子线程。移除配置前将本进程留下的索引指回原生目录。
      await repairCodexRollouts(directory, database, { home });
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  try {
    for (const name of ["sessions", "archived_sessions", "skills", "rules", "memories"]) {
      const path = join(directory, name);
      if (name === "sessions" || name === "archived_sessions")
        await mkdir(path, { recursive: true, mode: 0o700 });
      else if (!(await stat(path).catch(() => undefined))?.isDirectory()) continue;
      await symlink(path, join(home, name), process.platform === "win32" ? "junction" : "dir");
    }
    const builtin = target === "openai";
    config["sqlite_home"] ??= directory;
    config["model_provider"] = target;
    config["model_providers"] = builtin ? {} : { [target]: provider };
    for (const profile of Object.values(object(config["profiles"]))) {
      delete object(profile)["model_provider"];
      delete object(profile)["openai_base_url"];
    }
    delete config["openai_base_url"];
    if (builtin) {
      if (!key) throw new Error("当前自定义 API 缺少有效密钥");
      config["openai_base_url"] = provider["base_url"];
      config["cli_auth_credentials_store"] = "file";
      await writeFile(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }), {
        mode: 0o600,
      });
      env["CODEX_API_KEY"] = undefined;
      env["OPENAI_API_KEY"] = undefined;
    } else if (provider["requires_openai_auth"] === true) {
      const auth = join(directory, "auth.json");
      if ((await stat(auth).catch(() => undefined))?.isFile())
        await symlink(auth, join(home, "auth.json"), "file");
    }
    await writeFile(join(home, "config.toml"), stringify(config), { mode: 0o600 });
    return { ...command, env: { ...env, CODEX_HOME: home }, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** 旧 ID 仅用于 Codex 恢复校验。地址、协议、密钥和请求头全部从当前供应商重新构造。 */
export async function codexSessionCommand(
  command: AcpProcessCommand,
  route: CodexSessionRoute,
  snapshot?: Native,
): Promise<Command> {
  const env = command.env ?? process.env;
  const native = snapshot ?? (await readCodexConfig(env, command.cwd));
  const { effective, providers, id, overrides, directory } = native;
  const provider = { ...object(providers[id]) };
  const builtin = id === "openai";
  const address = provider["base_url"] ?? (builtin ? effective["openai_base_url"] : undefined);
  const official = builtin && (address === undefined || address === "https://api.openai.com/v1");
  const target = route.previous ?? id;
  if (official && target === "openai") return command;
  if (!official && !endpoint(address)) throw new Error("当前 Codex 供应商地址无效");
  if (builtin)
    Object.assign(provider, {
      name: "OpenAI",
      requires_openai_auth: true,
      wire_api: "responses",
      supports_websockets: true,
      ...(address ? { base_url: address } : {}),
    });
  // 禁止第三方地址沿用官方 OAuth。当前 API 通过 auth.json 提供密钥时改用明确的进程变量。
  const envKey = provider["env_key"];
  let key = typeof envKey === "string" ? env[envKey] : provider["experimental_bearer_token"];
  if (typeof envKey === "string" && !key) throw new Error("当前 Codex 供应商密钥环境变量为空");
  if (!official && provider["requires_openai_auth"] === true) {
    key ??= await codexApiKey(directory, env);
    if (typeof key !== "string" || !key.trim()) throw new Error("当前自定义 API 缺少有效密钥");
    provider["requires_openai_auth"] = false;
    if (!envKey) provider["experimental_bearer_token"] = key;
  }
  // 同 ID 由 Codex 读取原生配置。只有恢复旧 ID 才需要重建供应商表。
  if (target === id) return command;
  const taskEnv: NodeJS.ProcessEnv = { ...env, MODEL_PROVIDER: target };
  const needsIsolation =
    target === "openai" || !/^[\w-]+$/u.test(target) || Object.hasOwn(providers, target);
  // ACP 会记录 CODEX_CONFIG 并将供应商表转成 CLI 参数，内联凭据只能通过环境变量引用。
  const token = provider["experimental_bearer_token"];
  if (typeof token === "string") {
    if (provider["env_key"]) throw new Error("当前 Codex 供应商包含冲突认证");
    taskEnv["CODEXLY_PROVIDER_TOKEN"] = token;
    provider["env_key"] = "CODEXLY_PROVIDER_TOKEN";
    delete provider["experimental_bearer_token"];
  }
  const headers = provider["http_headers"];
  if (headers && typeof headers === "object") {
    const names = { ...(provider["env_http_headers"] as Record<string, string>) };
    for (const [index, [name, value]] of Object.entries(headers).entries()) {
      if (typeof value !== "string") throw new Error("Codex 请求头无效");
      const key = `CODEXLY_PROVIDER_HEADER_${String(index)}`;
      taskEnv[key] = value;
      names[name] = key;
    }
    provider["env_http_headers"] = names;
    delete provider["http_headers"];
  }
  const config = { ...overrides };
  delete config["model_providers"];
  delete config["openai_base_url"];
  config["model_provider"] = target;
  if (!needsIsolation) config["model_providers"] = { [target]: provider };
  taskEnv["CODEX_CONFIG"] = JSON.stringify(config);
  if (needsIsolation)
    return isolatedCommand(
      command,
      native,
      target,
      provider,
      taskEnv,
      typeof key === "string" ? key : undefined,
    );
  return { ...command, env: taskEnv };
}

/** 只在连接空闲时刷新；握手期间配置发生变化也不能把旧路由标为最新。 */
export async function launchCodexSession(
  command: AcpProcessCommand,
  route: CodexSessionRoute,
  start: (spec: AcpProcessCommand) => Promise<AcpAgentHandle>,
) {
  const revision = () => codexRevision(command.env ?? process.env, command.cwd);
  const before = await revision();
  const env = command.env ?? process.env;
  const native = await readCodexConfig(env, command.cwd);
  const spec = await codexSessionCommand(command, route, native);
  try {
    const handle = await start(spec);
    const { directory } = native;
    const database = rolloutDatabase(native, env);
    handle.connection.prepareSession = (sessionId) =>
      repairCodexRollouts(directory, database, { sessionId });
    handle.connection.routeChanged = async () => before !== (await revision());
    if (!spec.cleanup) return handle;
    return {
      ...handle,
      connection: handle.connection,
      close: async () => {
        try {
          await handle.close();
        } finally {
          await spec.cleanup?.();
        }
      },
    };
  } catch (error) {
    await spec.cleanup?.();
    throw error;
  }
}
