import { createComposerDraftScope,createComposerDraftStore } from "@codexly/ui/core/composer-drafts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appPreferenceStorage,
  initializeAppStorage,
  resetAppStorageForTest,
} from "./app-storage.js";

const { daemonFetch } = vi.hoisted(() => ({ daemonFetch: vi.fn() }));
vi.mock("./daemon-transport.js", () => ({ daemonFetch }));

describe("native app storage", () => {
  beforeEach(() => {
    resetAppStorageForTest();
    daemonFetch.mockReset().mockImplementation(() => Promise.resolve(Response.json(true)));
  });
  afterEach(() => vi.useRealTimers());

  it("原生偏好已存在时不再受旧数据库故障影响", async () => {
    const readLegacyBackgrounds = vi.fn(async () => {
      throw new Error("blocked");
    });
    const invoke = vi.fn(async () => ({ "codeagent.theme-preference": "dark" }));
    await initializeAppStorage({ invoke, readLegacyBackgrounds });
    expect(appPreferenceStorage.getItem("codeagent.theme-preference")).toBe("dark");
    expect(readLegacyBackgrounds).not.toHaveBeenCalled();
  });

  it("共享草稿按旧桌面作用域恢复输入并在原键清理", async () => {
    const scope = createComposerDraftScope("project-a", "task-b");
    const key = "codeagent:composer-draft:v1:" + scope;
    const content = [{type: "text", text:"待发送草稿"}];
    const invoke = vi.fn(async () => ({ [key]: JSON.stringify({ content,attachments:[] }) }));
    await initializeAppStorage({invoke});
    const drafts = createComposerDraftStore(appPreferenceStorage);
    expect(drafts.read(scope).content).toEqual(content);
    expect(drafts.read(createComposerDraftScope("project-a", "task-c")).content).toEqual([]);
    drafts.clear(scope);
    expect(invoke).toHaveBeenLastCalledWith("update_app_preferences", {updates:{[key]:null}});
  });

  it("共享偏好读取、更新和清除沿用旧桌面键，原值不丢失", async () => {
    const invoke = vi.fn(async () => ({ "codeagent:project-sidebar:expanded-projects:v1": "saved" }));
    await initializeAppStorage({ invoke });
    const key = "codexly:project-sidebar:expanded-projects:v1";
    expect(appPreferenceStorage.getItem(key)).toBe("saved");
    appPreferenceStorage.setItem(key, "changed");
    expect(appPreferenceStorage.getItem("codeagent:project-sidebar:expanded-projects:v1")).toBe("changed");
    expect(invoke).toHaveBeenLastCalledWith("update_app_preferences", {
      updates: { "codeagent:project-sidebar:expanded-projects:v1": "changed" },
    });
    appPreferenceStorage.removeItem(key);
    expect(invoke).toHaveBeenLastCalledWith("update_app_preferences", {
      updates: { "codeagent:project-sidebar:expanded-projects:v1": null },
    });
  });

  it("首次迁移读取挂起时保留旧数据，迟到结果不能提交，重试后才清理", async () => {
    vi.useFakeTimers();
    const localStorage = {
      getItem: () => "dark",
      key: () => "codeagent.theme-preference",
      length: 1,
      removeItem: vi.fn(),
    };
    const invoke = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValue({ "codeagent.theme-preference": "dark" });
    let finishRead!: () => void;
    const attempt = initializeAppStorage({
      invoke,
      localStorage,
      readLegacyBackgrounds: () => new Promise((resolve) => {
        finishRead = () => resolve([]);
      }),
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt).toEqual(new Error("Legacy background read timed out"));
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(daemonFetch).not.toHaveBeenCalled();
    expect(localStorage.removeItem).not.toHaveBeenCalled();
    await initializeAppStorage({ invoke, localStorage, readLegacyBackgrounds: async () => [] });
    expect(appPreferenceStorage.getItem("codeagent.theme-preference")).toBe("dark");
    expect(localStorage.removeItem).toHaveBeenCalledWith("codeagent.theme-preference");
  });

  it("migrates Codexly localStorage values and clears them after native persistence", async () => {
    const legacy = new Map([
      ["codeagent.theme-preference", "dark"],
      ["unrelated", "keep"],
    ]);
    const localStorage = {
      getItem: (key: string) => legacy.get(key) ?? null,
      key: (index: number) => [...legacy.keys()][index] ?? null,
      get length() {
        return legacy.size;
      },
      removeItem: (key: string) => legacy.delete(key),
    };
    const invoke = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ "codeagent.theme-preference": "dark" });

    await initializeAppStorage({ invoke, localStorage, readLegacyBackgrounds: async () => [] });

    const [url, request] = daemonFetch.mock.calls[0]!;
    expect(url).toBe("http://localhost/v1/system/preferences");
    expect(request.body.get("preferences")).toBe(JSON.stringify({ "codeagent.theme-preference": "dark" }));
    expect(appPreferenceStorage.getItem("codeagent.theme-preference")).toBe("dark");
    expect(legacy.has("codeagent.theme-preference")).toBe(false);
    expect(legacy.get("unrelated")).toBe("keep");
  });

  it("keeps legacy data when initialization fails", async () => {
    const removeItem = vi.fn();
    const localStorage = {
      getItem: () => "dark",
      key: () => "codeagent.theme-preference",
      length: 1,
      removeItem,
    };

    await expect(
      initializeAppStorage({
        invoke: vi.fn().mockResolvedValueOnce(null).mockRejectedValue(new Error("native unavailable")),
        localStorage,
        readLegacyBackgrounds: async () => [],
      }),
    ).rejects.toThrow("native unavailable");
    expect(removeItem).not.toHaveBeenCalled();
  });

  it("mirrors writes immediately and delegates persistence to Rust", async () => {
    const invoke = vi.fn(async () => ({}));
    await initializeAppStorage({ invoke, readLegacyBackgrounds: async () => [] });

    appPreferenceStorage.setItem("codeagent.language-preference", "zh-CN");
    appPreferenceStorage.setItem("codeagent.language-preference", "en");
    appPreferenceStorage.setItem("codeagent.theme-preference", "dark");
    expect(appPreferenceStorage.getItem("codeagent.language-preference")).toBe("en");

    expect(invoke).toHaveBeenNthCalledWith(2, "update_app_preferences", {
      updates: { "codeagent.language-preference": "zh-CN" },
    });
    expect(invoke).toHaveBeenNthCalledWith(3, "update_app_preferences", {
      updates: { "codeagent.language-preference": "en" },
    });
    expect(invoke).toHaveBeenNthCalledWith(4, "update_app_preferences", {
      updates: { "codeagent.theme-preference": "dark" },
    });
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("其他窗口已迁移时读取新偏好并保留本地原件", async () => {
    daemonFetch.mockResolvedValueOnce(Response.json(false));
    const localStorage = { getItem: () => "dark", key: () => "codeagent.theme-preference", length: 1, removeItem: vi.fn() };
    const invoke = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ "codeagent.theme-preference": "light" });
    await initializeAppStorage({invoke,localStorage, readLegacyBackgrounds: () => Promise.resolve([])});
    expect(appPreferenceStorage.getItem("codeagent.theme-preference")).toBe("light");
    expect(localStorage.removeItem).not.toHaveBeenCalled();
  });
});
