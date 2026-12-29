import { expect, it, vi } from "vitest";
import { readAcpDraftEngine, saveAcpDraftEngine } from "./acp-draft-engine.js";

it("导入旧引擎选择但不改写旧偏好，新选择只保存到 ACP 私有键", () => {
  const values = new Map([["codexly:engine-draft:v1:scope", "acp-fixture"]]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
  };
  expect(readAcpDraftEngine(storage, "scope", ["codex", "acp-fixture"])).toBe("acp-fixture");
  saveAcpDraftEngine(storage, "scope", "codex");
  expect(values.get("codexly:engine-draft:v1:scope")).toBe("acp-fixture");
  expect(readAcpDraftEngine(storage, "scope", ["codex", "acp-fixture"])).toBe("codex");
  expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(
    "codexly:acp-engine-draft:v1:scope",
    "codex",
  );
});
it("单引擎跳过记忆读取，损坏或已禁用的选择回退到已启用引擎", () => {
  const storage = { getItem: vi.fn(() => "unknown"), setItem: vi.fn() };
  expect(readAcpDraftEngine(storage, "scope", ["acp-fixture"])).toBe("acp-fixture");
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(readAcpDraftEngine(storage, "scope", ["acp-fixture", "codex"])).toBe("codex");
});

it("未选择时优先 Codex；保留明确选择，且不使用已禁用的 Codex", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: vi.fn() };
  const engines = ["acp-antigravity-acp", "acp-fixture", "codex", "acp-codefree-o"] as const;
  expect(readAcpDraftEngine(storage, "new", engines)).toBe("codex");
  values.set("codexly:acp-engine-draft:v1:new", "acp-codefree-o");
  expect(readAcpDraftEngine(storage, "new", engines)).toBe("acp-codefree-o");
  expect(readAcpDraftEngine(storage, "empty", ["acp-fixture", "acp-codefree-o"])).toBe(
    "acp-fixture",
  );
});
