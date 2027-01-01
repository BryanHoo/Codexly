import { expect, test, vi } from "vitest";
import { createSavedPromptsSync } from "./saved-prompts-sync.js";

test("retains legacy data on failure and clears it only after a successful import", async () => {
  const prompt = { id: "old", name: "检查", content: "正文" };
  const clear = vi.fn();
  const publish = vi.fn();
  const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([prompt]);
  const sync = createSavedPromptsSync({
    request,
    readLegacy: () => [prompt],
    clearLegacy: clear,
    publish,
  });
  await expect(sync.refresh()).rejects.toThrow("offline");
  expect(clear).not.toHaveBeenCalled();
  await sync.refresh();
  expect(request).toHaveBeenNthCalledWith(2, { action: "import", prompts: [prompt] });
  expect(clear).toHaveBeenCalledOnce();
  await sync.refresh();
  expect(request).toHaveBeenLastCalledWith({ action: "list" });
});

test("coalesces concurrent refreshes and keeps a delayed read from overwriting a save", async () => {
  const old = { id: "id", name: "检查", content: "旧正文" };
  const updated = { ...old, content: "新正文" };
  let resolveRead: ((value: (typeof old)[]) => void) | undefined;
  const reading = new Promise<(typeof old)[]>((resolve) => {
    resolveRead = resolve;
  });
  const request = vi.fn().mockReturnValueOnce(reading).mockResolvedValue([updated]);
  const publish = vi.fn();
  const sync = createSavedPromptsSync({
    request,
    readLegacy: () => [],
    clearLegacy: vi.fn(),
    publish,
  });
  const first = sync.refresh();
  expect(sync.refresh()).toBe(first);
  const saving = sync.run({ action: "save", prompt: updated });
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledTimes(1);
  });
  resolveRead?.([old]);
  await Promise.all([first, saving]);
  expect(publish).toHaveBeenLastCalledWith([updated]);
  expect(request).toHaveBeenNthCalledWith(2, { action: "save", prompt: updated });
});

test("旧提示词含无权访问的项目时保留源数据，正常导入获准项目并加载共享列表", async () => {
  const common = { id: "common", name: "全局", content: "共用" };
  const own = { ...common, id: "mine", projectId: "visible" };
  const hidden = { ...common, id: "private", projectId: "outside" };
  const imported: (typeof common)[] = [];
  const clearLegacy = vi.fn();
  const publish = vi.fn();
  const sync = createSavedPromptsSync({
    request: (input) => {
      if (input.action === "import") {
        if (input.prompts.some((item) => item.projectId === "outside"))
          return Promise.reject(
            Object.assign(new Error("outside"), { code: "PROJECT_PATH_OUTSIDE_WORKSPACE" }),
          );
        imported.push(...input.prompts);
      }
      return Promise.resolve(imported);
    },
    readLegacy: () => [common, hidden, own],
    clearLegacy,
    publish,
  });
  await sync.refresh();
  expect(clearLegacy).not.toHaveBeenCalled();
  expect(publish).toHaveBeenLastCalledWith([common, own]);
});

test("读取时到达的连续通知只补读一次，不遗漏最后的修改", async () => {
  const latest = { id: "id", name: "检查", content: "更新后" };
  const first = Promise.withResolvers<(typeof latest)[]>();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([latest]);
  const publish = vi.fn();
  const sync = createSavedPromptsSync({
    request,
    readLegacy: () => [],
    clearLegacy: vi.fn(),
    publish,
  });
  const initial = sync.refresh();
  await vi.waitFor(() => {
    expect(request).toHaveBeenCalledOnce();
  });
  const changes = [sync.invalidate(), sync.invalidate()];
  first.resolve([]);
  await Promise.all([initial, ...changes]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith([latest]);
});
