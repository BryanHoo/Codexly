import { open, stat } from "node:fs/promises";
import { AcpStartupError } from "@codexly/core";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import type { AgentEngine } from "@codexly/protocol";

export interface NativeConnection {
  baseUrl?: string;
  requiresAccount?: true;
  apiType: string;
  headers: Record<string, string>;
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
async function readConfig(path: string): Promise<string | undefined> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > 1024 * 1024) return;
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}
const read = (path: string) => readConfig(path).catch(() => undefined);

/** 首次启动可以没有配置目录。仅在握手失败后检查，缺少可选的 config.toml 不算故障。 */
export async function diagnoseCodexStartup(cause: unknown, cwd: string, env: NodeJS.ProcessEnv) {
  const directory = resolve(cwd, text(env["CODEX_HOME"]) ?? join(homedir(), ".codex"));
  let found = false;
  try {
    const info = await stat(directory);
    if (!info.isDirectory()) return new AcpStartupError("CODEX_HOME_INACCESSIBLE", cause);
    found = true;
    const config = await readConfig(join(directory, "config.toml"));
    if (config) {
      try {
        parse(config);
      } catch {
        return new AcpStartupError("CODEX_CONFIG_INVALID", cause);
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !found) return new AcpStartupError("CODEX_HOME_MISSING", cause);
    if (code === "EACCES" || code === "EPERM" || code === "ENOTDIR")
      return new AcpStartupError("CODEX_HOME_INACCESSIBLE", cause);
  }
  return new AcpStartupError("ACP_AGENT_START_FAILED", cause);
}
function endpoint(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return raw;
  } catch {
    /* 无效原生配置不能以空值覆盖用户的设置。 */
  }
  return;
}

/** 只读 CLI 的有效配置，密钥仅供宿主复用；公开响应只返回地址及是否已配置。 */
export async function readNativeConnection(
  engine: AgentEngine,
  environment: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<NativeConnection | undefined> {
  const native = await readNativeProvider(engine, environment, home);
  return native?.baseUrl || Object.keys(native?.headers ?? {}).length ? native : undefined;
}

/** 有效文件切回默认地址时返回空路由，文件缺失、损坏或地址非法时不作为同步依据。 */
export async function readNativeProvider(
  engine: AgentEngine,
  environment: NodeJS.ProcessEnv,
  home = homedir(),
): Promise<NativeConnection | undefined> {
  try {
    if (engine === "codex") {
      const directory = text(environment["CODEX_HOME"]) ?? join(home, ".codex");
      const content = await read(join(directory, "config.toml"));
      const config = object(parse(content ?? ""));
      const profile = object(object(config["profiles"])[text(config["profile"]) ?? ""]);
      const effective = { ...config, ...profile };
      const provider = object(
        object(config["model_providers"])[text(effective["model_provider"]) ?? "openai"],
      );
      const authText = await read(join(directory, "auth.json"));
      const auth = object(authText ? JSON.parse(authText) : {});
      const envKey = text(provider["env_key"]);
      const key =
        (envKey ? text(environment[envKey]) : undefined) ??
        text(provider["experimental_bearer_token"]) ??
        (provider["requires_openai_auth"] !== false
          ? (text(environment["CODEX_API_KEY"]) ??
            text(environment["OPENAI_API_KEY"]) ??
            text(auth["OPENAI_API_KEY"]))
          : undefined);
      const address = provider["base_url"] ?? effective["openai_base_url"];
      const baseUrl = endpoint(address);
      if (
        !baseUrl &&
        (address !== undefined ||
          (!content?.trim() && !key) ||
          (effective["model_provider"] !== undefined && effective["model_provider"] !== "openai"))
      )
        return;
      return {
        ...(baseUrl ? { baseUrl } : {}),
        ...(provider["requires_openai_auth"] === true && !key ? { requiresAccount: true } : {}),
        apiType: "openai",
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      };
    }
    if (engine !== "claude") return;
    const directory = text(environment["CLAUDE_CONFIG_DIR"]) ?? join(home, ".claude");
    const content = await read(join(directory, "settings.json"));
    const env = {
      ...object(object(content ? JSON.parse(content) : {})["env"]),
      ...Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== undefined)),
    };
    const baseUrl = endpoint(env["ANTHROPIC_BASE_URL"]);
    const apiKey = text(env["ANTHROPIC_API_KEY"]),
      token = text(env["ANTHROPIC_AUTH_TOKEN"]);
    if (!baseUrl && (env["ANTHROPIC_BASE_URL"] !== undefined || (!content && !apiKey && !token)))
      return;
    return {
      ...(baseUrl ? { baseUrl } : {}),
      apiType: "anthropic",
      headers: token ? { Authorization: `Bearer ${token}` } : apiKey ? { "x-api-key": apiKey } : {},
    };
  } catch {
    return;
  }
}
