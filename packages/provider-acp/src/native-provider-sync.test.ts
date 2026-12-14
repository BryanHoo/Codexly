import { it, expect } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { AcpRuntime } from "./runtime.js";
import { AcpSettingsStore } from "./settings-store.js";
import { withStorageCatalog } from "./storage-catalog.test-support.js";

it.each(["codex", "claude"] as const)(
  "%s 启动时同步原生供应商，保留后续手动修改，拒绝损坏配置",
  async (engine) => {
    const root = await mkdtemp(join(tmpdir(), "acp-sync-"));
    const dir = join(root, "settings");
    const file = join(dir, engine + ".json");
    const store = new AcpSettingsStore(dir);
    const apiType = engine === "codex" ? "openai" : "anthropic";
    const override = {
      providerId: apiType,
      apiType,
      baseUrl: "https://manual.example",
      headers: { Authorization: "Bearer manual-key" },
    };
    const save = () =>
      store.update(engine, (s) => ({
        ...s,
        values: { model: "a" },
        providers: { [apiType]: override },
      }));
    const native = join(root, engine === "codex" ? "config.toml" : "settings.json");
    const write = (url: string) =>
      writeFile(
        native,
        engine === "codex"
          ? 'model_provider="custom"\n[model_providers.custom]\nbase_url="' +
              url +
              '"\nenv_key="MY_KEY"'
          : JSON.stringify({ env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "native-key" } }),
      );
    const catalog = withStorageCatalog({
      catalog: () => Promise.reject(new Error("unexpected operation")),
    });
    const boot = async () => {
      const runtime = new AcpRuntime(root, catalog, undefined, undefined, undefined, {
        CODEX_HOME: root,
        CLAUDE_CONFIG_DIR: root,
        MY_KEY: "native-key",
      });
      try {
        return await runtime.settings.inspect(engine);
      } finally {
        await runtime.close();
      }
    };
    try {
      await save();
      await write("https://first.example");
      const [synced, concurrent] = await Promise.all([boot(), boot()]);
      expect(concurrent).toEqual(synced);
      expect(synced.providers?.[apiType]).toBeUndefined();
      expect(synced.values).toEqual({ model: "a" });
      if (engine === "codex") {
        // 全局配置是唯一来源。旧应用密钥在外部配置损坏或被删除时也不能重新生效。
        await save();
        await writeFile(native, "[invalid");
        expect((await boot()).providers).toBeUndefined();
        await rm(native);
        expect((await boot()).providers).toBeUndefined();
        return;
      }
      expect(await readFile(file, "utf8")).toContain("https://first.example");
      expect(await readFile(file, "utf8")).not.toContain("native-key");
      await save();
      expect((await boot()).providers?.[apiType]).toEqual(override);
      await writeFile(native, "[invalid");
      expect((await boot()).providers?.[apiType]).toEqual(override);
      await write("https://second.example");
      expect((await boot()).providers?.[apiType]).toBeUndefined();
      expect(await readFile(file, "utf8")).toContain("https://second.example");
      await save();
      await writeFile(native, "{}");
      const reset = await boot();
      expect(reset.providers?.[apiType]).toBeUndefined();
      expect(reset.nativeProvider?.baseUrl).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
