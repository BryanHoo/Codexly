import { expect, parseRequestRecord, projectGitStatus, test } from "./fixtures/app-shell.js";

test("reviews selected files, preserves AI drafts and recovers a failed push", async ({ page }) => {
  const initialSnapshot = "c".repeat(64);
  const snapshot = "b".repeat(64);
  const generatedMessage = "feat(git): 生成选中文件提交\n\n- 添加提交正文";
  const additionalChanges = Array.from({ length: 16 }, (_, index) => ({
    diff: `+export const generated${String(index + 1)} = true;`,
    kind: "create" as const,
    path: `apps/web/src/generated-${String(index + 1).padStart(2, "0")}.ts`,
  }));
  let status = {
    ...projectGitStatus,
    snapshot: initialSnapshot,
    unstaged: [...projectGitStatus.unstaged, ...additionalChanges],
  };
  let head = "f".repeat(40);
  let pushed = false;
  const remoteRequests: Record<string, unknown>[] = [];
  const messageRequests: Record<string, unknown>[] = [];
  let commitRequest: Record<string, unknown> | undefined;
  let commitIdempotencyKey: string | undefined;
  const remoteState = () => ({
    head,
    upstream: "origin/feat/review-targets",
    remote: "origin",
    targetBranch: "feat/review-targets",
    remotes: [{ name: "origin", url: "https://example.com/repo.git" }],
    ahead: pushed ? 0 : 1,
    behind: 0,
    checkedAt: "2026-10-14T00:00:00Z",
    operation: "none",
    conflicts: [],
  });
  await page.route("**/v1/projects/codexly/git/status*", async (route) => {
    await route.fulfill({ contentType: "application/json", json: status });
  });
  await page.route("**/v1/projects/codexly/git/commit-message?*", async (route) => {
    const request = parseRequestRecord(route.request().postData());
    messageRequests.push(request);
    if (request["expectedSnapshot"] === initialSnapshot) {
      // 面板打开后选中的文件再次编辑，Git 状态码和所选路径仍然相同。
      status = { ...status, snapshot };
      await route.fulfill({
        status: 409,
        json: {
          code: "GIT_STATUS_CHANGED",
          message: "Git changes changed before the request completed",
          retryable: false,
        },
      });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      json: { message: generatedMessage, snapshot },
    });
  });
  await page.route("**/v1/projects/codexly/git/push?*", async (route) => {
    const request =
      route.request().method() === "GET"
        ? { action: "inspect" }
        : parseRequestRecord(route.request().postData());
    remoteRequests.push(request);
    if (request["action"] === "push") pushed = true;
    await route.fulfill({
      contentType: "application/json",
      json: {
        branch: status.branch,
        pushStatus: pushed ? "pushed" : "checked",
        pushError: null,
        remoteState: remoteState(),
      },
    });
  });
  await page.route("**/v1/projects/codexly/git/commits?*", async (route) => {
    commitRequest = parseRequestRecord(route.request().postData());
    commitIdempotencyKey = route.request().headers()["idempotency-key"];
    head = "0123456789abcdef0123456789abcdef01234567";
    status = { ...status, snapshot: "d".repeat(64), unstaged: additionalChanges };
    await route.fulfill({
      contentType: "application/json",
      status: 201,
      json: {
        branch: status.branch,
        commitSha: head,
        message: commitRequest["message"],
        pushError: "[rejected] non-fast-forward",
        pushStatus: "failed",
        status,
        history: {
          branch: status.branch,
          commits: [],
          nextCursor: null,
          repositories: [],
          repository: null,
          repositoryMode: "root",
        },
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await page.getByRole("tab", { name: "项目" }).click();
  await page.getByRole("button", { name: "提交 17 个未提交变更" }).click();
  const inspector = page.locator(".workbench-inspector");
  const panel = inspector.locator('[data-slot="commit-changes-panel"]');
  const changesTab = inspector.getByRole("tab", { name: "变更" });
  const tree = panel.getByRole("tree", { name: "变更" });
  const all = tree.getByRole("checkbox", { name: "变更", exact: true });
  const generate = panel.getByRole("button", { name: "AI 生成" });
  const message = panel.getByRole("textbox", { name: "提交信息", exact: true });
  await expect(panel).toContainText("feat/review-targets");
  await expect(panel.getByRole("button", { name: "推送", exact: true })).toBeVisible();
  await expect(generate).toHaveText("AI 生成");
  await expect(all).toBeChecked();
  // 文件点击仅打开差异；返回后选择仍在，底部草稿不会重新初始化。
  await tree.getByRole("treeitem", { name: "package.json", exact: true }).click();
  await expect(
    page.locator("[data-document-workspace]").getByRole("tab", { name: "Diff: package.json" }),
  ).toHaveAttribute("aria-selected", "true");
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();
  await changesTab.click();
  await expect(all).toBeChecked();
  await all.uncheck();
  await tree.getByRole("checkbox", { name: "变更: package.json", exact: true }).check();
  await message.fill("保留当前提交草稿");
  await generate.click();
  await expect(
    page.locator('[data-slot="toast-title"]').getByText("Git 变更已更新，请刷新后重新生成"),
  ).toBeVisible();
  await expect(message).toHaveValue("保留当前提交草稿");
  expect(messageRequests).toEqual([{ expectedSnapshot: initialSnapshot, paths: ["package.json"] }]);
  await panel.getByRole("button", { name: "查看详情", exact: true }).click();
  const generationError = page.locator('[data-slot="dialog-content"]').filter({
    has: page.getByRole("heading", { name: "Git 变更已更新，请刷新后重新生成" }),
  });
  await expect(generationError).toContainText("点击「刷新变更」");
  await expect(generationError).toContainText("Git changes changed before the request completed");
  await generationError.locator('[data-slot="dialog-close"]').click();
  const changesRow = tree.getByRole("treeitem").filter({
    has: page.getByRole("checkbox", { name: "变更", exact: true }),
  });
  const refresh = changesRow.getByRole("button", { name: "刷新变更", exact: true });
  await expect(refresh).toBeVisible();
  await expect(refresh).toHaveText("");
  await refresh.hover();
  await expect(page.getByRole("tooltip", { name: "刷新变更" })).toBeVisible();
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(
    tree.getByRole("checkbox", { name: "变更: package.json", exact: true }),
  ).toBeChecked();
  await expect(message).toHaveValue("保留当前提交草稿");
  await generate.click();
  await expect(message).toHaveValue("feat(git): 生成选中文件提交\n\n- 添加提交正文");
  await expect(panel.getByRole("textbox", { name: "详细描述", exact: true })).toHaveCount(0);
  await message.fill("feat(git): 保留手写信息");
  await generate.click();
  await expect(message).toHaveValue("feat(git): 生成选中文件提交\n\n- 添加提交正文");
  await expect(panel.getByRole("button", { name: "采用建议", exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "撤销生成", exact: true }).click();
  await expect(message).toHaveValue("feat(git): 保留手写信息");
  await message.fill("feat(git): 提交选中文件");
  await page.getByRole("tab", { name: "项目", exact: true }).click();
  await changesTab.click();
  await expect(message).toHaveValue("feat(git): 提交选中文件");
  await expect(
    tree.getByRole("checkbox", { name: "变更: package.json", exact: true }),
  ).toBeChecked();
  // 重新进入变更默认全选，提交信息保留；本次提交的范围可重新取消和选择。
  await expect(all).toBeChecked();
  await expect(panel.getByRole("button", { name: "已审查", exact: true })).toHaveCount(0);
  await all.uncheck();
  await tree.getByRole("checkbox", { name: "变更: package.json", exact: true }).check();
  await panel.getByRole("button", { name: "更多 Git 操作" }).click();
  await expect(page.getByRole("menuitem", { name: /推送已有提交/u })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "提交并推送" }).click();
  await expect(
    page.locator('[data-slot="toast-title"]').filter({ hasText: "远端包含尚未整合的提交" }),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "获取远端更新", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "查看详情", exact: true }).click();
  const failureDetails = page
    .locator('[data-slot="dialog-content"]')
    .filter({ hasText: "远端包含尚未整合的提交" });
  await expect(failureDetails).toContainText("提交已保存到本地。");
  await expect(failureDetails).toContainText("[rejected] non-fast-forward");
  // 弹窗同时提供页脚和右上角关闭按钮，明确使用公共 Dialog 的标准关闭入口。
  await failureDetails.locator('[data-slot="dialog-close"]').click();
  await expect(message).toHaveValue("");
  expect(messageRequests).toEqual([
    { expectedSnapshot: initialSnapshot, paths: ["package.json"] },
    { expectedSnapshot: snapshot, paths: ["package.json"] },
    { expectedSnapshot: snapshot, paths: ["package.json"] },
  ]);
  expect(commitRequest).toEqual({
    action: "commit_and_push",
    expectedSnapshot: snapshot,
    message: "feat(git): 提交选中文件",
    paths: ["package.json"],
  });
  expect(commitIdempotencyKey).toBeTruthy();
  await panel.getByRole("button", { name: "获取远端更新", exact: true }).click();
  await panel.getByRole("button", { name: "推送", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("已同步");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(remoteRequests.filter((request) => request["action"] === "push")).toEqual([
    {
      action: "push",
      expectedSnapshot: status.snapshot,
      expectedHead: head,
      expectedBranch: status.branch,
    },
  ]);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
