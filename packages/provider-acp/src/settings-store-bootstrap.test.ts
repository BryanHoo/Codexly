import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AcpSettingsStore } from "./settings-store.js";
it("首次读取并发合并旧来源，原始 false 与未知值私有保存，新选择及重启不被覆盖", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-legacy-store-"));
  const legacy = {
    model: "old",
    permissionMode: "future",
    flag: false,
    unknown: { nested: true },
  };
  const source = vi.fn(() => Promise.resolve({ settings: legacy, policy: "migrate" as const }));
  try {
    const store = new AcpSettingsStore(root, source);
    const [a, b] = await Promise.all([store.read("codex"), store.read("codex")]);
    expect(a.legacy).toEqual(legacy);
    expect(b).toEqual(a);
    expect(source).toHaveBeenCalledTimes(1);
    await store.update("codex", (current) => ({
      ...current,
      configured: true,
      values: { model: "new", flag: false },
    }));
    const reopened = new AcpSettingsStore(
      root,
      vi.fn(() => Promise.reject(Error("must not read old source"))),
    );
    expect(await reopened.read("codex")).toMatchObject({
      configured: true,
      values: { model: "new", flag: false },
      legacy: { model: "old" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("来源失败不保存空快照，后续读取可以重试且没有源配置写入", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-legacy-retry-"));
  const source = vi
    .fn()
    .mockRejectedValueOnce(Error("source unreadable"))
    .mockResolvedValue({ settings: { flag: false }, policy: "migrate" as const });
  try {
    const store = new AcpSettingsStore(root, source);
    await expect(store.read("claude")).rejects.toThrow("source unreadable");
    await expect(readFile(join(root, "claude.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await store.read("claude")).legacy).toEqual({ flag: false });
    expect(source).toHaveBeenCalledTimes(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("已经明确保存的 ACP 设置不依赖旧来源仍可读取，不因旧文件损坏而报错", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-legacy-configured-"));
  try {
    await new AcpSettingsStore(root).update("codex", (current) => ({
      ...current,
      configured: true,
      values: { model: "new", flag: false },
    }));
    const source = vi.fn(() => Promise.reject(Error("old file invalid")));
    await expect(new AcpSettingsStore(root, source).read("codex")).resolves.toMatchObject({
      configured: true,
      values: { model: "new", flag: false },
    });
    expect(source).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("来源读取期间另一宿主保存的新选择优先，旧快照导入不覆盖它", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-legacy-concurrent-"));
  let release!: (value: { settings: Record<string, unknown>; policy: "preserve" }) => void;
  const source = vi.fn(
    () =>
      new Promise<{ settings: Record<string, unknown>; policy: "preserve" }>((resolve) => {
        release = resolve;
      }),
  );
  const store = new AcpSettingsStore(root, source);
  try {
    const pending = store.read("codex");
    await vi.waitFor(() => {
      expect(source).toHaveBeenCalledOnce();
    });
    await new AcpSettingsStore(root).update("codex", (current) => ({
      ...current,
      configured: true,
      values: { model: "new", flag: false },
    }));
    release({ settings: { model: "old" }, policy: "preserve" });
    expect(await pending).toMatchObject({
      configured: true,
      values: { model: "new", flag: false },
      legacy: { model: "old" },
      legacyPolicy: "preserve",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
