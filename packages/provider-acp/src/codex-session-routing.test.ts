import { RequestError } from "@agentclientprotocol/sdk";
import { parse } from "smol-toml";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";
import { codexResumeProvider, codexSessionCommand } from "./codex-session-routing.js";

it("新任务和同 ID 续聊使用原生 profile，跨 ID 兼容只传当前配置", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-profile-"));
  const path = join(cwd, "config.toml");
  const config = `profile = "work"
[profiles.work]
model_provider = "custom"
[model_providers.custom]
name = "relay"
base_url = "http://localhost:6781"
wire_api = "responses"
experimental_bearer_token = "private-token"
http_headers = { X-Test = "private-header" }`;
  const command = {
    command: "codex-acp",
    args: [],
    cwd,
    env: { CODEX_HOME: cwd, CODEX_CONFIG: '{"model":"example"}' },
  };
  try {
    await writeFile(path, config);
    expect(await codexSessionCommand(command, {})).toBe(command);
    expect(await codexSessionCommand(command, { previous: "custom" })).toBe(command);
    const session = await codexSessionCommand(command, { previous: "OpenAI" });
    expect(session.env?.["MODEL_PROVIDER"]).toBe("OpenAI");
    const json = session.env?.["CODEX_CONFIG"] ?? "";
    expect(json).not.toContain("private-");
    const overrides = JSON.parse(json) as {
      model_providers: { OpenAI: { env_key: string; env_http_headers: { "X-Test": string } } };
    };
    expect(overrides).toMatchObject({
      model: "example",
      model_provider: "OpenAI",
      model_providers: { OpenAI: { base_url: "http://localhost:6781", wire_api: "responses" } },
    });
    const provider = overrides.model_providers.OpenAI;
    expect(session.env?.[provider.env_key]).toBe("private-token");
    expect(session.env?.[provider.env_http_headers["X-Test"]]).toBe("private-header");
    expect(await readFile(path, "utf8")).toBe(config);
    const removed = await codexSessionCommand(command, { previous: "removed" });
    expect(removed.env?.["MODEL_PROVIDER"]).toBe("removed");
    expect(removed.env?.["CODEX_CONFIG"]).toContain("localhost:6781");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("官方新任务保持原生路由，旧供应商同名表不能带回旧地址、密钥或请求头", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-routing-"));
  const command = { command: "codex-acp", args: [], cwd, env: { CODEX_HOME: cwd } };
  try {
    expect(await codexSessionCommand(command, {})).toMatchObject(command);
    const config = `model_provider = "current"
[model_providers.current]
name = "Current"
base_url = "https://new.example/v1"
env_key = "NEW_KEY"
[model_providers.old]
name = "Old"
base_url = "https://old.example/v1"
env_key = "OLD_KEY"
http_headers = { X-Legacy = "old-secret" }`;
    await writeFile(join(cwd, "config.toml"), config);
    await mkdir(join(cwd, "sessions"));
    await writeFile(join(cwd, "sessions", "history"), "existing");
    const session = await codexSessionCommand(
      { ...command, env: { ...command.env, NEW_KEY: "new-key" } },
      { previous: "old" },
    );
    const home = session.env?.["CODEX_HOME"] ?? "";
    try {
      expect(home).not.toBe(cwd);
      const text = await readFile(join(home, "config.toml"), "utf8");
      expect(text).not.toMatch(/old.example|OLD_KEY|old-secret/);
      expect(parse(text)).toMatchObject({
        model_provider: "old",
        model_providers: { old: { base_url: "https://new.example/v1", env_key: "NEW_KEY" } },
      });
      expect(await readFile(join(home, "sessions", "history"), "utf8")).toBe("existing");
    } finally {
      await session.cleanup?.();
    }
    expect(await readFile(join(cwd, "config.toml"), "utf8")).toBe(config);
    expect(await readFile(join(cwd, "sessions", "history"), "utf8")).toBe("existing");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("兼容 Codex 的新旧恢复错误，拒绝策略冲突、其他会话和非法 ID", () => {
  const legacy = (details: string) => new RequestError(-32603, "Internal error", { details });
  expect(
    codexResumeProvider(
      legacy("This chat uses model provider “OpenAI”, which is no longer configured."),
      "a",
    ),
  ).toBe("OpenAI");
  expect(
    codexResumeProvider(
      legacy("Cannot change this thread's model provider from `openai` to `custom` on resume."),
      "a",
    ),
  ).toBe("openai");
  const error = (reason: string, modelProvider = "custom-gateway") =>
    new RequestError(-32600, "Invalid request", { reason, sessionId: "a", modelProvider });
  expect(codexResumeProvider(error("model_provider_not_configured"), "a")).toBe("custom-gateway");
  expect(codexResumeProvider(error("model_provider_policy_conflict"), "a")).toBeUndefined();
  expect(codexResumeProvider(error("model_provider_mismatch"), "b")).toBeUndefined();
  expect(codexResumeProvider(error("model_provider_mismatch", "bad\nid"), "a")).toBeUndefined();
});

it("旧 openai 使用当前自定义密钥，隔离全局账号，关闭后移除临时凭据", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-builtin-"));
  const env = { CODEX_HOME: cwd, KEY: "current-key" };
  const command = { command: "codex-acp", args: [], cwd, env };
  try {
    const original = '{"OPENAI_API_KEY":"old-key"}';
    await writeFile(join(cwd, "auth.json"), original);
    await writeFile(
      join(cwd, "config.toml"),
      'model_provider="relay"\n[model_providers.relay]\nname="relay"\nbase_url="https://new.example"\nenv_key="KEY"',
    );
    const task = await codexSessionCommand(command, { previous: "openai" });
    const isolated = task.env?.["CODEX_HOME"] ?? "";
    try {
      expect(isolated).not.toBe(cwd);
      expect(JSON.parse(await readFile(join(isolated, "auth.json"), "utf8"))).toEqual({
        OPENAI_API_KEY: "current-key",
      });
      expect(parse(await readFile(join(isolated, "config.toml"), "utf8"))).toMatchObject({
        model_provider: "openai",
        openai_base_url: "https://new.example",
      });
    } finally {
      await task.cleanup?.();
    }
    expect(await readFile(join(cwd, "auth.json"), "utf8")).toBe(original);
    await expect(readFile(join(isolated, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(codexSessionCommand({ ...command, env: { CODEX_HOME: cwd } }, {})).rejects.toThrow(
      "密钥环境变量为空",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("OpenAI 使用 requires_openai_auth 时同 ID 沿用原目录，认证更新后仍由 Codex 读取", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-same-id-"));
  const command = { command: "codex-acp", args: [], cwd, env: { CODEX_HOME: cwd } };
  try {
    await writeFile(
      join(cwd, "config.toml"),
      `model_provider="OpenAI"
[model_providers.OpenAI]
name="relay"
base_url="https://new.example/v1"
requires_openai_auth=true`,
    );
    for (const key of ["first", "second"]) {
      await writeFile(join(cwd, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }));
      expect(await codexSessionCommand(command, {})).toBe(command);
      expect(await codexSessionCommand(command, { previous: "OpenAI" })).toBe(command);
      const legacy = await codexSessionCommand(command, { previous: "old" });
      expect(legacy.env?.["CODEX_HOME"]).toBe(cwd);
      expect(legacy.env?.["CODEXLY_PROVIDER_TOKEN"]).toBe(key);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
