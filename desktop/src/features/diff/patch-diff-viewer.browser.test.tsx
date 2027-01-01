import { expect, it, vi } from "vitest";
import { render } from "../../../tests/browser/render-component.js";
import PatchDiffViewer from "@codexly/workbench/views/patch-diff-viewer";
import { i18n } from "@codexly/workbench/i18n";

vi.mock("@pierre/diffs", async () => ({
  ...await vi.importActual<typeof import("@pierre/diffs")>("@pierre/diffs"),
  getFiletypeFromFileName: () => "text",
  preloadHighlighter: async () => undefined,
  setCustomExtension: () => undefined,
}));
vi.mock("@pierre/diffs/react", async () => ({
  ...await vi.importActual<typeof import("@pierre/diffs/react")>("@pierre/diffs/react"),
  FileDiff: ({ fileDiff }: { fileDiff: { additionLines: string[] } }) => <pre data-testid="native-patch">{fileDiff.additionLines.join("")}</pre>,
}));

it("Modern 解析原生补丁后保留正文尾部空格和换行", async () => {
  const diff = "--- /dev/null\n+++ b/sample.txt\n@@ -0,0 +1,1 @@\n+last  \n";
  await using _rendered1 = await render(<PatchDiffViewer change={{ path: "sample.txt", kind: "create", diff, stats: { additions: 1, removals: 0 } }} />);
  await expect.poll(() => document.querySelector('[data-testid="native-patch"]')?.textContent).toBe("last  \n");
});

it.each(["", "--- a/acp-routes.ts\n+++ b/acp-routes.ts\n"])("空补丁显示无文本差异提示：%s", async (diff) => {
  await i18n.changeLanguage("zh-CN");
  await using screen = await render(<PatchDiffViewer change={{ path: "acp-routes.ts", kind: "update", diff, stats: { additions: 0, removals: 0 } }} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("本次操作没有文本差异");
});
