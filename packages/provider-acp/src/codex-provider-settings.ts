import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";
import type { AcpProviderConfig } from "@codexly/protocol";
import type { AcpSettingsStore } from "./settings-store.js";
import { object, readCodexConfig } from "./native-connection.js";

const name = "Codexly";
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** 保留无关表、注释和排版。只改选中配置的标量和应用管理的表，整份重解析验证后才落盘。 */
function renderConfig(
  content: string,
  config: Record<string, unknown>,
  active: Record<string, unknown>,
  slot: string | undefined,
) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  let section = "";
  let replaced = false;
  const selected =
    typeof config["profile"] === "string" ? "profiles." + config["profile"] : undefined;
  const result: string[] = [];
  const table = slot ? "model_providers." + slot : undefined;
  for (const line of content.split(/\r?\n/u)) {
    const heading = /^\s*\[([^\]]+)\]/u.exec(line);
    if (heading) section = heading[1]?.trim().replace(/["']/gu, "") ?? "";
    if (table && (section === table || section.startsWith(table + "."))) continue;
    if ((section === "" || section === selected) && /^\s*openai_base_url\s*=/u.test(line)) continue;
    if (section === (active === config ? "" : selected) && /^\s*model_provider\s*=/u.test(line)) {
      replaced = true;
      result.push(
        line.replace(/(=\s*)(?:"[^"]*"|'[^']*')/u, "$1" + JSON.stringify(active["model_provider"])),
      );
    } else result.push(line);
  }
  if (!replaced) result.unshift("model_provider = " + JSON.stringify(active["model_provider"]));
  const provider = slot && object(config["model_providers"])[slot];
  if (slot && provider)
    result.push(stringify({ model_providers: { [slot]: provider } }).replaceAll("\n", eol));
  return result.join(eol);
}

/** 自定义密钥由 Codex 原生配置持有，不能覆盖 auth.json 中的官方账号或外部密钥来源。 */
export async function saveCodexProvider(
  store: AcpSettingsStore,
  input?: AcpProviderConfig,
  expected?: string,
) {
  const env = store.environment ?? process.env;
  const { directory, content, id, effective } = await readCodexConfig(env, process.cwd());
  if (expected !== undefined && expected !== content)
    throw new Error("Codex 配置已更改，请重新检测");
  if (!input && id === "openai" && !effective["openai_base_url"]) return;
  const config: Record<string, unknown> = parse(content, { integersAsBigInt: true });
  const providers = object(config["model_providers"]);
  const profile = object(
    object(config["profiles"])[typeof config["profile"] === "string" ? config["profile"] : ""],
  );
  const active = Object.hasOwn(profile, "model_provider") ? profile : config;
  // 保留用户自己的同名表。全局槽位已被占用时，任务启动层仍会映射为 OpenAI。
  let slot: string | undefined;
  if (input) {
    slot = ["OpenAI", "Codexly"].find(
      (key) => !Object.hasOwn(providers, key) || object(providers[key])["name"] === name,
    );
    if (!slot) throw new Error("Codex 供应商名称冲突");
    const headers = { ...input.headers };
    const auth = Object.keys(headers).find((key) => key.toLowerCase() === "authorization");
    const token = auth ? /^Bearer (.+)$/iu.exec(headers[auth] ?? "")?.[1] : undefined;
    if (auth && token) Reflect.deleteProperty(headers, auth);
    providers[slot] = {
      name,
      base_url: input.baseUrl,
      wire_api: "responses",
      ...(token && { experimental_bearer_token: token }),
      ...(Object.keys(headers).length && { http_headers: headers }),
    };
    config["model_providers"] = providers;
    active["model_provider"] = slot;
  } else {
    if (object(providers[id])["name"] === name && ["OpenAI", "Codexly"].includes(id)) {
      slot = id;
      Reflect.deleteProperty(providers, id);
      if (!Object.keys(providers).length) delete config["model_providers"];
    }
    active["model_provider"] = "openai";
  }
  delete config["openai_base_url"];
  delete profile["openai_base_url"];
  const text = renderConfig(content, config, active, slot);
  if (
    Buffer.byteLength(text) > 1024 * 1024 ||
    !isDeepStrictEqual(
      structuredClone(parse(text, { integersAsBigInt: true })),
      structuredClone(config),
    )
  )
    throw new Error("无法安全保存 Codex 配置");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "config.toml");
  const temp = path + "." + randomUUID() + ".tmp";
  const release = await store.leases?.acquire("codex-config:" + path);
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    // 校验后原子替换。并发编辑或符号链接不能被静默覆盖。
    const info = await lstat(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if ((info && !info.isFile()) || (info ? await readFile(path, "utf8") : "") !== content)
      throw new Error("Codex 配置已更改，请重新检测");
    await rename(temp, path);
  } finally {
    try {
      await rm(temp, { force: true });
    } finally {
      await release?.();
    }
  }
}
