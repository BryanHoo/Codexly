import { CreateWorktreeDialog } from "@codexly/ui/core/create-worktree-dialog";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { workbench } from "@codexly/workbench/locales/zh-CN/workbench";

const { actions, composer } = workbench;

// 分支与工作树由同一表单创建，菜单根据操作切换文案。
describe.each([
  [composer.createBranch, composer.createBranchDescription, composer.createAndSwitchBranch],
  [composer.createWorktree, composer.createWorktreeDescription, composer.createWorktreeConfirm],
])("%s", (title, description, create) => {
  const render = (isPending: boolean) =>
    renderToStaticMarkup(
      <CreateWorktreeDialog
        labels={{
          title,
          description,
          branch: composer.branchName,
          cancel: actions.cancel,
          close: actions.close,
          create,
        }}
        isPending={isPending}
        onClose={() => undefined}
        onCreate={() => Promise.resolve(true)}
      />,
    );

  it("渲染可访问的分支名称表单", () => {
    const markup = render(false);
    expect(markup).toContain('aria-labelledby="create-worktree-title"');
    expect(markup).toContain('data-slot="dialog-close"');
    expect(markup).toContain('aria-label="关闭"');
    expect(markup).toContain(title);
    expect(markup).toContain(description);
    expect(markup).toContain('for="create-worktree-branch"');
    expect(markup).toContain('name="branch"');
    expect(markup).toContain('placeholder="feat/my-feature"');
    expect(markup).toContain(create);
    expect(markup).not.toContain("执行引擎");
  });

  it("提交期间禁用输入与操作且不在弹窗内展示动作错误", () => {
    const markup = render(true);
    expect(markup).not.toContain('role="alert"');
    expect(markup.match(/disabled=""/gu)?.length).toBeGreaterThanOrEqual(3);
  });
});
