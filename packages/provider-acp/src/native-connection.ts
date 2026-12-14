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
export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
export async function readConfig(path: string): Promise<string | undefined> {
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
export function endpoint(value: unknown): string | undefined {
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

function codexConfig(content: string, overrides: Record<string, unknown> = {}) {
  const config = object(parse(content));
  const profile = object(
    object(config["profiles"])[text(overrides["profile"] ?? config["profile"]) ?? ""],
  );
  const effective = { ...config, ...profile, ...overrides };
  const providers = {
    ...object(config["model_providers"]),
    ...object(overrides["model_providers"]),
  };
  return { config, effective, providers, id: text(effective["model_provider"]) ?? "openai" };
}

export function codexHome(env: NodeJS.ProcessEnv, cwd: string) {
  return resolve(cwd, text(env["CODEX_HOME"]) ?? join(homedir(), ".codex"));
}

export function codexRevision(env: NodeJS.ProcessEnv, cwd: string) {
  const directory = codexHome(env, cwd);
  return fileRevision(["config.toml", "auth.json"].map((name) => join(directory, name)));
}

export async function fileRevision(paths: string[]) {
  const files = await Promise.all(
    paths.map(async (path) => {
      try {
        const info = await stat(path, { bigint: true });
        return [info.ino, info.mtimeNs, info.size].join("/");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "";
      }
    }),
  );
  return files.join(":");
}

export async function readCodexConfig(env: NodeJS.ProcessEnv, cwd: string) {
  const directory = codexHome(env, cwd);
  const content = await readConfig(join(directory, "config.toml")).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
  if (content === undefined) throw new Error("Codex 配置过大");
  try {
    const overrides = object(JSON.parse(env["CODEX_CONFIG"] ?? "{}"));
    const native = codexConfig(content, overrides);
    return {
      ...native,
      directory,
      content,
      overrides,
      id: text(env["MODEL_PROVIDER"]) ?? native.id,
    };
  } catch {
    throw new AcpStartupError("CODEX_CONFIG_INVALID", undefined);
  }
}

export async function codexApiKey(directory: string, environment: NodeJS.ProcessEnv) {
  const authText = await read(join(directory, "auth.json"));
  const auth = object(authText ? JSON.parse(authText) : {});
  return (
    text(environment["CODEX_API_KEY"]) ??
    text(environment["OPENAI_API_KEY"]) ??
    text(auth["OPENAI_API_KEY"])
  );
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
      const { effective, providers, id } = codexConfig(content ?? "");
      const provider = object(providers[id]);
      const envKey = text(provider["env_key"]);
      const headers = object(provider["http_headers"]);
      const authorization = Object.entries(headers).find(
        ([name]) => name.toLowerCase() === "authorization",
      )?.[1];
      const key = envKey
        ? text(environment[envKey])
        : (text(provider["experimental_bearer_token"]) ??
          text(authorization)?.replace(/^Bearer /iu, "") ??
          (provider["requires_openai_auth"] === true || id === "openai"
            ? await codexApiKey(directory, environment)
            : undefined));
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
    const directory = claudeHome(environment, home);
    const content = await read(join(directory, "settings.json"));
    const env = { ...environment, ...object(object(content ? JSON.parse(content) : {})["env"]) };
    return claudeConnection(env);
  } catch {
    return;
  }
}

export const claudeAddress = {
  anthropic: "ANTHROPIC_BASE_URL",
  bedrock: "ANTHROPIC_BEDROCK_BASE_URL",
  vertex: "ANTHROPIC_VERTEX_BASE_URL",
};

export function claudeProvider(id: string, apiType?: string) {
  return (
    (id === "main" || id === "anthropic") && (!apiType || Object.hasOwn(claudeAddress, apiType))
  );
}

export function claudeHome(env: NodeJS.ProcessEnv, home = homedir()) {
  return text(env["CLAUDE_CONFIG_DIR"]) ?? join(home, ".claude");
}

export function claudeConnection(env: Record<string, unknown>): NativeConnection | undefined {
  const active = (name: string) => /^(1|true)$/iu.test(text(env[name]) ?? "");
  const apiType = active("CLAUDE_CODE_USE_BEDROCK")
    ? "bedrock"
    : active("CLAUDE_CODE_USE_VERTEX")
      ? "vertex"
      : "anthropic";
  const address = env[claudeAddress[apiType]];
  const baseUrl = endpoint(address);
  if (!baseUrl && address !== undefined) return;
  const headers: Record<string, string> = {};
  for (const line of text(env["ANTHROPIC_CUSTOM_HEADERS"])?.split(/\r?\n/u) ?? []) {
    const separator = line.indexOf(":");
    if (separator > 0) headers[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  const apiKey = apiType === "anthropic" && text(env["ANTHROPIC_API_KEY"]);
  const token =
    apiType === "anthropic"
      ? text(env["ANTHROPIC_AUTH_TOKEN"])
      : apiType === "bedrock"
        ? text(env["AWS_BEARER_TOKEN_BEDROCK"])
        : undefined;
  if (token) headers["Authorization"] = "Bearer " + token;
  else if (apiKey) headers["x-api-key"] = apiKey;
  return { ...(baseUrl ? { baseUrl } : {}), apiType, headers };
}
