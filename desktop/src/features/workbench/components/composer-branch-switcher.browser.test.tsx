import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";
import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { ComposerBranchSwitcher } from "@codexly/workbench/views/composer-branch-switcher";
import "../../../shared/styles/globals.css";

it("shows branch options and creates a branch when no workspace client is provided", async () => {
  await i18n.changeLanguage("zh-CN");
  const change = vi.fn();
  const createBranch = vi.fn(async () => true);
  await using screen = await render(
    <I18nextProvider i18n={i18n}>
      <ComposerBranchSwitcher
        creatingBranch={undefined}
        switchingBranch={undefined}
        gitStatus={{
          baseBranches: ["main"],
          branch: "main",
          branches: ["main", "topic"],
          repositoryMode: "root",
          snapshot: "a".repeat(64),
          staged: [],
          unstaged: [],
        }}
        onBranchChange={change}
        onBranchCreate={createBranch}
      />
    </I18nextProvider>,
  );
  const trigger = screen.getByRole("button", { name: "切换分支，当前分支 main" });
  await expect
    .element(screen.getByRole("dialog", { name: "选择工作树或分支" }))
    .not.toBeInTheDocument();
  await trigger.click();
  await screen.getByRole("option", { name: "topic" }).click();
  expect(change).toHaveBeenCalledWith("topic");
  await trigger.click();
  await screen.getByRole("button", { name: "新建分支", exact: true }).click();
  await expect.element(screen.getByRole("dialog", { name: "新建分支" })).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "分支名称" })).toHaveFocus();
  await screen.getByRole("textbox", { name: "分支名称" }).fill("feature/terminal");
  await screen.getByRole("button", { name: "创建并切换" }).click();
  expect(createBranch).toHaveBeenCalledWith("feature/terminal");
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
  await trigger.click();
  await expect
    .element(screen.getByRole("button", { name: "创建 worktree", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("切换 worktree")).not.toBeInTheDocument();
});

it.each([
  { theme: "light", width: 360 },
  { theme: "dark", width: 1280 },
] as const)(
  "分支弹窗在明暗主题与宽窄屏下无溢出，支持 Escape 先清搜索且带出新建预览（%o）",
  async ({ theme, width }) => {
    await i18n.changeLanguage("zh-CN");
    await page.viewport(width, 720);
    const previous = document.documentElement.dataset["theme"];
    document.documentElement.dataset["theme"] = theme;
    document.documentElement.style.colorScheme = theme;
    try {
      await using screen = await render(
        <I18nextProvider i18n={i18n}>
          <div className="flex h-[560px] items-end bg-content p-4">
            <ComposerBranchSwitcher
              creatingBranch={undefined}
              switchingBranch={undefined}
              gitStatus={{
                baseBranches: ["main"],
                branch: "main",
                branches: ["main", "feat/ui-polish"],
                repositoryMode: "root",
                snapshot: "a".repeat(64),
                staged: [],
                unstaged: [],
              }}
              workspace={{
                projectId: "codexly",
                rootPath: "/workspace/Codexly",
                select: vi.fn(),
                client: {
                  listProjectWorktrees: vi.fn(() =>
                    Promise.resolve({
                      worktrees: [{ branch: "main", current: true, path: "/workspace/Codexly" }],
                    }),
                  ),
                  getProjectGitStatus: vi.fn(),
                  createTaskWorktree: vi.fn(),
                } as never,
              }}
              onBranchChange={vi.fn()}
              onBranchCreate={vi.fn(() => Promise.resolve(true))}
            />
          </div>
        </I18nextProvider>,
      );

      await screen.getByRole("button", { name: "切换分支，当前分支 main" }).click();
      const dialog = screen.getByRole("dialog", { name: "选择工作树或分支" });
      await expect.element(dialog).toBeVisible();
      expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);

      const selectedOption = dialog.getByRole("option", { name: "main", exact: true }).element();
      expect(getComputedStyle(selectedOption).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

      const search = dialog.getByRole("searchbox", { name: "搜索分支…" });
      await userEvent.click(search);
      await userEvent.type(search, "feat/new-branch");
      await expect.element(dialog.getByText("feat/new-branch", { exact: true })).toBeVisible();

      // 首次按 Escape 仅清空搜索框，保持分支浮层打开。
      await userEvent.keyboard("{Escape}");
      expect((search.element() as HTMLInputElement).value).toBe("");
      await expect.element(dialog).toBeVisible();
    } finally {
      if (previous === undefined) delete document.documentElement.dataset["theme"];
      else document.documentElement.dataset["theme"] = previous;
      document.documentElement.style.removeProperty("color-scheme");
    }
  },
);
