import { join } from "node:path";
import type { AcpProviderConfig } from "@codexly/protocol";
import {
  claudeAddress,
  claudeConnection,
  claudeHome,
  endpoint,
  object,
  readConfig,
} from "./native-connection.js";
import { replaceNativeConfig } from "./native-config-file.js";
import type { AcpSettingsStore } from "./settings-store.js";

export function claudeProvider(id: string, apiType?: string) {
  return (
    (id === "main" || id === "anthropic") && (!apiType || Object.hasOwn(claudeAddress, apiType))
  );
}

const fields = [
  ...Object.values(claudeAddress),
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "AWS_BEARER_TOKEN_BEDROCK",
];

/** 在 ACP 验证前捕获原文，验证通过后才写回。绝不把继承的环境密钥复制到文件。 */
export async function prepareClaudeProvider(store: AcpSettingsStore, input?: AcpProviderConfig) {
  const environment = await store.nativeEnvironment("claude");
  const directory = claudeHome(environment);
  const content = await readConfig(join(directory, "settings.json")).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
  if (content === undefined) throw new Error("Claude 配置过大");
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(content || "{}");
    config = object(parsed);
    if (config !== parsed || ("env" in config && object(config["env"]) !== config["env"]))
      throw new Error();
  } catch {
    throw new Error("Claude 配置无效，请检查 settings.json");
  }
  const env = object(config["env"]);
  if (!input && !fields.some((key) => Object.hasOwn(env, key))) return () => Promise.resolve();
  if (
    fields.some((key) => environment[key]?.trim()) ||
    (input &&
      (config["apiKeyHelper"] ||
        environment["CLAUDE_CODE_OAUTH_TOKEN"] ||
        env["CLAUDE_CODE_OAUTH_TOKEN"]))
  )
    throw new Error("Claude 使用外部认证或路由，请先在原配置来源修改");
  if (input && !input.headers) {
    const source = claudeConnection(env);
    input.headers =
      source?.apiType === input.apiType && source.baseUrl === input.baseUrl ? source.headers : {};
  }
  for (const field of fields) Reflect.deleteProperty(env, field);
  if (input) {
    if (!endpoint(input.baseUrl)) throw new Error("Claude 供应商地址无效");
    const type = input.apiType as keyof typeof claudeAddress;
    env[claudeAddress[type]] = input.baseUrl;
    if (type === "bedrock") env["CLAUDE_CODE_USE_BEDROCK"] = "1";
    if (type === "vertex") env["CLAUDE_CODE_USE_VERTEX"] = "1";
    const custom: string[] = [];
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      const header = name.toLowerCase();
      const bearer = header === "authorization" && /^Bearer (.+)$/iu.exec(value)?.[1];
      if (type === "anthropic" && header === "x-api-key") env["ANTHROPIC_API_KEY"] = value;
      else if (bearer && type !== "vertex")
        env[type === "bedrock" ? "AWS_BEARER_TOKEN_BEDROCK" : "ANTHROPIC_AUTH_TOKEN"] = bearer;
      else custom.push(name + ": " + value);
    }
    if (type === "anthropic" && env["ANTHROPIC_API_KEY"] && env["ANTHROPIC_AUTH_TOKEN"])
      throw new Error("Claude 认证方式冲突");
    if (custom.length) env["ANTHROPIC_CUSTOM_HEADERS"] = custom.join("\n");
    if (type === "anthropic" && !env["ANTHROPIC_API_KEY"] && !env["ANTHROPIC_AUTH_TOKEN"]) {
      // 显式网关使用自定义头或免密时，沿用 Claude ACP 的占位值，避免回退到个人账号。
      env["ANTHROPIC_AUTH_TOKEN"] = " ";
    }
  }
  if (Object.keys(env).length) config["env"] = env;
  else delete config["env"];
  const text = JSON.stringify(config, null, 2) + "\n";
  return () => replaceNativeConfig(store, directory, "settings.json", content, text);
}
