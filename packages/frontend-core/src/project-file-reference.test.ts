import { expect, it, vi } from "vitest";
import { resolveChatFilePath } from "./project-file-reference.js";

it("优先打开根目录的精确文件，仅在目标唯一时展开缩写", async () => {
  const entry = (path: string) => ({ path, name: "index.vue", rootId: "root", rootPath: "/work" });
  const search = vi.fn().mockResolvedValue({
    data: [entry("src/library/index.vue"), entry("other/index.vue")],
  });
  await expect(resolveChatFilePath("library/index.vue", "/work", search)).resolves.toBe(
    "src/library/index.vue",
  );
  await expect(resolveChatFilePath("index.vue", "/work", search)).resolves.toBe("index.vue");
  await expect(
    resolveChatFilePath("index.vue", "/work", search, () => [
      { type: "tool", input: { filePath: "/work/src/library/index.vue" } },
    ]),
  ).resolves.toBe("src/library/index.vue");
  search.mockResolvedValueOnce({ data: [entry("src/library/index.vue"), entry("index.vue")] });
  await expect(resolveChatFilePath("index.vue", "/work", search)).resolves.toBe("index.vue");
  expect(search).toHaveBeenCalledTimes(4);
});
