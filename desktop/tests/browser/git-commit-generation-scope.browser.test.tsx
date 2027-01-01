import { useState } from "react";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { changeAppLanguage as webLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { CommitChangesPanel as Panel } from "@codexly/workbench/views/commit-changes-panel";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { appPreferenceStorage } from "../../src/platform/tauri/app-storage.js";
import { changeAppLanguage as desktopLanguage } from "../../src/i18n/i18n.js";
import { TooltipProvider } from "../../src/shared/components/core/tooltip.js";
import "../../src/shared/styles/globals.css";

it.each([
  ["Web", getDevicePreferenceStorage(), webLanguage, 390],
  ["桌面", appPreferenceStorage, desktopLanguage, 900],
] as const)(
  "%s AI 生成提交全部选中文件",
  async (platform, storage, setLanguage, width) => {
    await setLanguage("zh-CN");
    const paths = Array.from(
      { length: 501 },
      (_, index) => `src/file-${String(index).padStart(3, "0")}.ts`,
    );
    const snapshot = "a".repeat(64);
    const onGenerateMessage = vi.fn().mockResolvedValue("fix(git): 更新文件");
    await using screen = await render(
      <div style={{ height: 600, width }}>
        <TooltipProvider>
          <Panel storage={storage}
            draftScope={`git-generation-scope-${platform}`}
            gitStatus={{
              baseBranches: [],
              branches: [],
              branch: "main",
              repositoryMode: "root",
              snapshot,
              staged: [],
              // 反向提供 Git 状态，验证生成保留面板的选中顺序。
              unstaged: paths.toReversed().map((path) => ({
                path,
                diff: "",
                kind: "update",
                stats: { additions: 0, removals: 0 },
              })),
            }}
            onCommit={() => Promise.resolve()}
            onGenerateMessage={onGenerateMessage}
            onOpenFileDiff={() => undefined}
            onPush={() => Promise.resolve()}
          />
        </TooltipProvider>
      </div>,
    );
    await screen.getByRole("button", { name: "AI 生成", exact: true }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "提交信息", exact: true }))
      .toHaveValue("fix(git): 更新文件");
    expect(onGenerateMessage).toHaveBeenCalledExactlyOnceWith({
      expectedSnapshot: snapshot,
      paths,
    }, expect.any(AbortSignal));
  },
);

it.each([
  ["Web", getDevicePreferenceStorage(), webLanguage],
  ["桌面", appPreferenceStorage, desktopLanguage],
] as const)("%s 关闭提交信息生成会取消请求并保留手写内容", async (platform, storage, setLanguage) => {
  await setLanguage("zh-CN");
  const result = Promise.withResolvers<string>();
  const onGenerateMessage = vi.fn((_request: unknown, _signal: AbortSignal) => result.promise);
  function Changes() {
    const [enabled, setEnabled] = useState(true);
    return (
      <TooltipProvider>
        <button type="button" onClick={() => setEnabled(false)}>关闭生成</button>
        <Panel storage={storage}
          draftScope={`git-generation-disabled-${platform}`}
          gitStatus={{
            baseBranches: [], branches: [], branch: "main", repositoryMode: "root",
            snapshot: "a".repeat(64), staged: [], unstaged: [{ path: "test.ts", diff: "", kind: "update" }],
          }}
          onCommit={() => Promise.resolve()}
          onGenerateMessage={enabled ? onGenerateMessage : undefined}
          onOpenFileDiff={() => undefined}
          onPush={() => Promise.resolve()}
        />
      </TooltipProvider>
    );
  }
  await using screen = await render(<Changes />);
  const input = screen.getByRole("textbox", { name: "提交信息", exact: true });
  const generate = screen.getByRole("button", { name: "AI 生成", exact: true });
  await input.fill("手写提交信息");
  await generate.click();
  await screen.getByRole("button", { name: "关闭生成" }).click();
  await expect.element(generate).not.toBeInTheDocument();
  expect(onGenerateMessage.mock.calls[0]?.[1].aborted).toBe(true);
  result.resolve("迟到结果");
  await expect.element(input).toHaveValue("手写提交信息");
});
