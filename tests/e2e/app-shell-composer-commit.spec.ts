import { useGroupedFileChanges } from "./fixtures/conversation-display.js";
import {
  taskSnapshotRoute,
  expect,
  parseRequestRecord,
  projectGitStatus,
  taskSnapshot,
  taskSnapshotResponse,
  test,
} from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

test("opens project review while showing Git stats in the Inspector project tree", async ({
  page,
}) => {
  await useGroupedFileChanges(page);
  const consoleErrors: string[] = [];
  const failedResources: string[] = [];
  const reviewListChange = {
    diff: `+export const reviewList = "${"wide-diff-content-".repeat(40)}";`,
    kind: "create" as const,
    path: "apps/web/src/review-list.tsx",
  };
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshot,
          turns: taskSnapshot.turns.map((turn) => ({
            ...turn,
            items: turn.items.map((item) =>
              item.type === "file_change"
                ? { ...item, changes: [...(item.changes ?? []), reviewListChange] }
                : item,
            ),
          })),
        },
      },
    });
  });
  await page.route("**/v1/projects/codexly/git/status*", async (route) => {
    // 此用例使用两个不同目录的文件，覆盖紧凑树路径与四方向导航，避免改变全局 Fixture。
    const detailedStatus = {
      ...projectGitStatus,
      unstaged: [...projectGitStatus.unstaged, reviewListChange],
    };
    const query = new URL(route.request().url()).searchParams;
    const path = query.get("diffPath");
    const metadata = query.get("paged") === "true";
    await route.fulfill({
      json: {
        ...detailedStatus,
        ...(metadata ? { totalChanges: 2, stats: { additions: 2, removals: 1 } } : {}),
        unstaged: path
          ? detailedStatus.unstaged.filter((change) => change.path === path)
          : detailedStatus.unstaged.map((change, i) => ({
              ...change,
              diff: "",
              ...(metadata ? { stats: { additions: 1, removals: i === 0 ? 1 : 0 } } : {}),
            })),
      },
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      failedResources.push(response.url());
    }
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();

  const inspector = page.getByRole("complementary", { name: "运行环境" });
  const contextTab = inspector.getByRole("tab", { name: "上下文" });
  const changesTab = inspector.getByRole("tab", { name: "变更" });
  const projectTab = inspector.getByRole("tab", { name: "项目" });
  await expect(projectTab).toHaveAttribute("aria-selected", "true");

  await expect(page.getByRole("region", { name: "本次修改了 2 个文件" })).toHaveCSS(
    "margin-top",
    "12px",
  );
  await page.getByRole("button", { name: /已编辑 package\.json.*打开 Diff/ }).click();
  const timelineDiffPanel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: "package.json" });
  await expect(
    page.locator("[data-document-workspace]").getByRole("tab", { name: "Diff: package.json" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(timelineDiffPanel.locator(".file-diff-renderer")).toContainText("pnpm run dev");
  await expect(timelineDiffPanel.locator(".file-diff-renderer")).toContainText(
    "node ./dist/cli.js",
  );
  await expect(page.getByRole("dialog", { name: "package.json" })).toHaveCount(0);
  await page
    .locator(".document-workspace-tab[data-active=true] .document-workspace-tab-close")
    .click();
  await contextTab.click();

  await expect(inspector.getByRole("region", { name: "未提交变更" })).toHaveCount(0);
  await projectTab.click();
  const gitChanges = inspector.getByRole("region", { name: "未提交变更" });
  const reviewButton = gitChanges.getByRole("button", { name: "审核 2 个未提交变更" });
  const commitButton = gitChanges.getByRole("button", { name: "提交 2 个未提交变更" });
  const changeCount = gitChanges.locator("[data-git-change-count]");
  const changeStats = gitChanges.locator("[data-git-change-stats]");
  await expect(reviewButton).toHaveText("审核");
  await expect(commitButton).toHaveText("提交");
  await expect
    .poll(() => reviewButton.evaluate((element) => getComputedStyle(element).backgroundColor))
    .not.toBe("rgba(0, 0, 0, 0)");
  await expect(changeCount).toHaveText("2 个文件");
  await expect(changeStats).toHaveText("+2-1");
  await expect(gitChanges.locator("svg")).toHaveCount(0);
  await expect(gitChanges.getByRole("tree", { name: "变更文件导航" })).toHaveCount(0);
  await expect(gitChanges.getByText("package.json", { exact: true })).toHaveCount(0);
  await expect(
    inspector
      .getByRole("tree", { name: "项目文件" })
      .getByLabel("package.json，新增 1 行，删除 1 行"),
  ).toHaveCount(1);
  const [countBox, statsBox, commitBox] = await Promise.all([
    changeCount.boundingBox(),
    changeStats.boundingBox(),
    commitButton.boundingBox(),
  ]);
  const countCenter = (countBox?.y ?? 0) + (countBox?.height ?? 0) / 2;
  const statsCenter = (statsBox?.y ?? 0) + (statsBox?.height ?? 0) / 2;
  expect(Math.abs(countCenter - statsCenter)).toBeLessThanOrEqual(2);
  expect(countBox?.x).toBeLessThan(commitBox?.x ?? 0);
  expect(statsBox?.x).toBeLessThan(commitBox?.x ?? 0);
  await reviewButton.click();
  const reviewPanel = page
    .locator("[data-document-workspace]")
    .getByRole("tabpanel", { name: "文件审核" });
  const reviewContent = reviewPanel.getByRole("region", { name: "审核文件内容" });
  const reviewNavigation = reviewPanel.getByRole("complementary", { name: "变更文件导航" });
  await reviewPanel.getByRole("button", { name: "展开变更文件导航" }).click();
  await expect(reviewNavigation).toBeVisible();
  await expect(reviewPanel.getByRole("button", { name: "收起变更文件导航" })).toBeVisible();
  const changedFileTree = reviewPanel.getByRole("tree", { name: "变更文件导航" });
  const packageFileTreeItem = changedFileTree.getByRole("treeitem", {
    name: "package.json，新增 1 行，删除 1 行",
  });
  const reviewFileTreeItem = changedFileTree.getByRole("treeitem", {
    name: "apps/web/src/review-list.tsx，新增 1 行，删除 0 行",
  });
  await expect(reviewPanel.getByRole("heading", { name: "package.json" })).toBeVisible();
  await expect(
    changedFileTree.getByRole("button", { name: "收起文件夹 apps/web/src", exact: true }),
  ).toBeVisible();
  await expect(packageFileTreeItem).toHaveAttribute("aria-selected", "true");
  await expect(reviewFileTreeItem).toBeVisible();
  const [reviewContentBox, reviewNavigationBox] = await Promise.all([
    reviewContent.boundingBox(),
    reviewNavigation.boundingBox(),
  ]);
  expect(reviewNavigationBox?.x).toBeGreaterThan(reviewContentBox?.x ?? 0);
  expect((reviewNavigationBox?.x ?? 0) + (reviewNavigationBox?.width ?? 0)).toBeLessThanOrEqual(
    (reviewContentBox?.x ?? 0) + (reviewContentBox?.width ?? 0),
  );
  await reviewContent.evaluate((element) => {
    // 模拟长 Diff，确保左侧审核区产生真实滚动距离。
    const spacer = document.createElement("div");
    spacer.setAttribute("aria-hidden", "true");
    spacer.style.height = "2000px";
    element.append(spacer);
  });
  await reviewContent.evaluate((element) => {
    element.scrollTop = 320;
  });
  await expect
    .poll(() => reviewContent.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await reviewFileTreeItem.click();
  await expect(reviewPanel.getByRole("heading", { name: "review-list.tsx" })).toBeVisible();
  await expect.poll(() => reviewContent.evaluate((element) => element.scrollTop)).toBe(0);
  await packageFileTreeItem.click();
  await expect(reviewPanel.getByRole("heading", { name: "package.json" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(reviewPanel.getByRole("heading", { name: "review-list.tsx" })).toBeVisible();
  const horizontalDiffScroller = reviewContent.locator("[data-code]");
  await expect
    .poll(() =>
      horizontalDiffScroller.evaluate((element) => element.scrollWidth > element.clientWidth),
    )
    .toBe(true);
  await reviewPanel.getByRole("button", { name: "收起变更文件导航" }).click();
  await horizontalDiffScroller.hover();
  await page.mouse.wheel(240, 0);
  await expect
    .poll(() => horizontalDiffScroller.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(0);
  await expect(reviewContent.locator(".file-diff-renderer")).toContainText(
    "export const reviewList",
  );
  await reviewPanel.getByRole("button", { name: "展开变更文件导航" }).click();
  await expect(reviewFileTreeItem).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await expect(reviewPanel.getByRole("heading", { name: "package.json" })).toBeVisible();
  await reviewPanel.getByRole("button", { name: "切换为文件列表" }).click();
  const changedFileList = reviewPanel.getByRole("listbox", { name: "变更文件导航" });
  await expect(changedFileList).toBeVisible();
  await expect(
    changedFileList.getByRole("option", {
      name: "apps/web/src/review-list.tsx，新增 1 行，删除 0 行",
    }),
  ).toBeVisible();
  await expect(reviewPanel.getByRole("tree", { name: "变更文件导航" })).toHaveCount(0);
  await reviewPanel.getByRole("button", { name: "关闭文件审核" }).click();
  await expect(reviewPanel).not.toBeAttached();
  await commitButton.click();
  await expect(changesTab).toHaveAttribute("aria-selected", "true");
  await expect(inspector.getByRole("button", { name: "切换为文件列表" })).toBeVisible();

  // 刷新后右栏仍保持树，审核标签独立恢复列表偏好。
  await page.reload();
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await inspector.getByRole("tab", { name: "变更" }).click();
  await expect(inspector.getByRole("button", { name: "切换为文件列表" })).toBeVisible();
  await inspector.getByRole("tab", { name: "项目" }).click();
  await inspector.getByRole("button", { name: "审核 2 个未提交变更" }).click();
  await reviewPanel.getByRole("button", { name: "展开变更文件导航" }).click();
  await expect(reviewPanel.getByRole("listbox", { name: "变更文件导航" })).toBeVisible();
  await expect(reviewPanel.getByRole("button", { name: "切换为文件树" })).toBeVisible();
  await reviewPanel.getByRole("button", { name: "关闭文件审核" }).click();
  expect({ consoleErrors, failedResources }).toEqual({ consoleErrors: [], failedResources: [] });
});

test("hides Git controls for a project containing only child repositories", async ({ page }) => {
  const aggregateSnapshot = "a".repeat(64);
  const requestedRepositories: string[] = [];
  await page.route("**/v1/projects/codexly/git/status*", async (route) => {
    const repository = new URL(route.request().url()).searchParams.get("repository");
    if (repository !== null) requestedRepositories.push(repository);
    const status = {
      baseBranches: [],
      branch: null,
      branches: [],
      repositoryMode: "none",
      snapshot: aggregateSnapshot,
      staged: [],
      unstaged: [],
    };
    await route.fulfill({ contentType: "application/json", json: status });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await page.getByRole("tab", { name: "项目" }).click();
  const inspector = page.locator(".workbench-inspector");
  await expect(inspector.getByRole("tree", { name: "项目文件" })).toBeVisible();
  await expect(inspector.getByRole("region", { name: "未提交变更" })).toHaveCount(0);
  await expect(inspector.getByRole("tab", { name: "变更" })).toHaveCount(0);
  await expect(inspector.getByRole("tab", { name: "历史" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /切换分支，当前分支/u })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Git 项目" })).toHaveCount(0);
  expect(requestedRepositories).toEqual([]);
});

for (const scenario of [
  { actionName: "提交", pushStatus: "not_requested", toastMessage: "提交成功" },
  { actionName: "提交并推送", pushStatus: "pushed", toastMessage: "提交并推送成功" },
] as const) {
  test(`${scenario.actionName}成功后保留变更标签并显示推送状态`, async ({ page }) => {
    let gitStatus = projectGitStatus;
    let commitRequest: Record<string, unknown> | undefined;
    const pushRequests: Record<string, unknown>[] = [];
    const commitSha = "0123456789abcdef0123456789abcdef01234567";
    let pushed = false;
    await page.route("**/v1/projects/codexly/git/status*", async (route) => {
      await route.fulfill({ contentType: "application/json", json: gitStatus });
    });
    await page.route("**/v1/projects/codexly/git/commits?*", async (route) => {
      commitRequest = parseRequestRecord(route.request().postData());
      // 模拟提交后的权威快照，后续状态读取也返回干净工作区，避免刷新恢复旧变更。
      gitStatus = { ...projectGitStatus, snapshot: "d".repeat(64), staged: [], unstaged: [] };
      pushed = scenario.pushStatus === "pushed";
      await route.fulfill({
        contentType: "application/json",
        json: {
          branch: "feat/review-targets",
          commitSha,
          message: commitRequest["message"],
          pushError: null,
          pushStatus: scenario.pushStatus,
          status: gitStatus,
          history: {
            branch: "feat/review-targets",
            commits: [],
            nextCursor: null,
            repositories: [],
            repository: null,
            repositoryMode: "root",
          },
        },
        status: 201,
      });
    });
    await page.route("**/v1/projects/codexly/git/push?*", async (route) => {
      const request = parseRequestRecord(route.request().postData());
      if (request["action"] !== "inspect") {
        pushRequests.push(request);
        pushed = true;
      }
      await route.fulfill({
        contentType: "application/json",
        json: {
          branch: gitStatus.branch,
          pushStatus: request["action"] === "inspect" ? "checked" : "pushed",
          pushError: null,
          remoteState: {
            head: gitStatus === projectGitStatus ? "f".repeat(40) : commitSha,
            upstream: `origin/${gitStatus.branch}`,
            remote: "origin",
            targetBranch: gitStatus.branch,
            remotes: [{ name: "origin", url: "https://example.com/repo.git" }],
            ahead: pushed ? 0 : 1,
            behind: 0,
            checkedAt: "2026-10-14T00:00:00Z",
            operation: "none",
            conflicts: [],
          },
        },
      });
    });
    await page.goto("/p/codexly/t/task-1");
    await page.getByRole("button", { name: "展开上下文面板" }).click();
    await page.getByRole("tab", { name: "项目" }).click();
    await page.getByRole("button", { name: /提交 \d+ 个未提交变更/u }).click();
    const inspector = page.locator(".workbench-inspector");
    const panel = inspector.locator('[data-slot="commit-changes-panel"]');
    await panel.getByRole("textbox", { name: "提交信息" }).fill("fix(git): 验证提交成功反馈");
    if (scenario.actionName === "提交并推送") {
      await panel.getByRole("button", { name: "更多 Git 操作" }).click();
      await page.getByRole("menuitem", { name: "提交并推送" }).click();
    } else {
      await panel.getByRole("button", { name: scenario.actionName, exact: true }).click();
    }

    await expect(inspector.getByRole("tab", { name: "变更" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(panel).toBeVisible();
    await expect(panel.getByText("暂无未提交变更", { exact: true })).toHaveCount(0);
    await expect(panel.getByRole("textbox", { name: "提交信息" })).toHaveCount(0);
    await expect(panel.getByRole("tree")).toHaveCount(0);
    await expect(panel.locator('[data-slot="git-remote-status"]')).not.toContainText("0123456");
    expect(commitRequest).toEqual({
      action: scenario.actionName === "提交" ? "commit" : "commit_and_push",
      expectedSnapshot: projectGitStatus.snapshot,
      message: "fix(git): 验证提交成功反馈",
      paths: ["package.json"],
    });
    expect(pushRequests).toEqual([]);
    await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0);
    const toaster = page.locator('[data-slot="toast-viewport"]');
    await expect(toaster).toBeAttached();
    const toastBounds = await toaster.boundingBox();
    const viewport = page.viewportSize();
    if (!toastBounds || !viewport) throw new Error("Toast 缺少布局边界");
    expect(Math.abs(toastBounds.y + toastBounds.height - (viewport.height - 16))).toBeLessThan(1);
    expect(Math.abs(toastBounds.x + toastBounds.width - (viewport.width - 16))).toBeLessThan(1);
    const successToast = page.getByRole("dialog", { name: scenario.toastMessage, exact: true });
    await expect(successToast).toBeVisible();
    await expect(successToast).toHaveText(scenario.toastMessage);
    await successToast.hover();
    await expect(successToast.getByRole("button", { name: "关闭通知" })).toHaveCount(1);
    await page.mouse.move(0, 0);
    await expect(successToast).not.toBeAttached({ timeout: 7_000 });

    if (scenario.actionName === "提交") {
      await expect(
        panel.getByRole("button", { name: "待推送 1 个提交", exact: true }),
      ).toBeVisible();
      const pushButton = panel.getByRole("button", { name: "推送", exact: true });
      await expect(pushButton).toBeEnabled();
      // 提交后使用新快照单独推送，不再要求提交信息或文件选择。
      await pushButton.click();
      await expect(page.getByRole("dialog", { name: "推送成功", exact: true })).toBeVisible();
      expect(pushRequests).toEqual([
        {
          action: "push",
          expectedSnapshot: gitStatus.snapshot,
          expectedHead: commitSha,
          expectedBranch: gitStatus.branch,
        },
      ]);
    }
    await expect(panel.getByRole("status")).toContainText("已同步");
    await expect(panel.getByRole("button", { name: "获取远端更新", exact: true })).toBeEnabled();
    await panel.getByRole("button", { name: "更多远端操作" }).click();
    await page.getByRole("menuitem", { name: "远端信息", exact: true }).click();
    const remoteInfo = page.getByRole("dialog", { name: "远端信息", exact: true });
    await expect(remoteInfo).toContainText(commitSha);
    await remoteInfo.locator('[data-slot="dialog-close"]').click();
  });
}

test("大批 Git 变更完整显示并按需读取最后一个文件", async ({ page }) => {
  const files = Array.from({ length: 500 }, (_, i) => ({
    path: "file-" + String(i).padStart(3, "0") + ".ts",
    kind: "update",
    diff: "",
  }));
  const previews: string[] = [];
  await page.route("**/v1/projects/codexly/git/status*", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.has("includeDiff")).toBe(false);
    const path = query.get("diffPath");
    const metadata = query.has("paged");
    const cursor = query.get("cursor");
    if (path && cursor) {
      return route.fulfill({
        json: {
          ...projectGitStatus,
          unstaged: [
            { path, kind: "update", diff: cursor === "0" ? "第一页正文" : "后续补丁正文" },
          ],
          nextCursor: cursor === "0" ? projectGitStatus.snapshot + ":131072" : null,
        },
      });
    }
    if (path) {
      expect(query.get("diffStaged")).toBe("false");
      previews.push(path);
    }
    await route.fulfill({
      json: {
        ...projectGitStatus,
        ...(metadata ? { totalChanges: 500, stats: { additions: 450000, removals: 500 } } : {}),
        unstaged: path
          ? [
              {
                path,
                kind: "update",
                diff: "@@ -1 +1 @@\n-before\n+preview-" + path,
                truncated: true,
              },
            ]
          : metadata
            ? files.map((change) => ({ ...change, stats: { additions: 900, removals: 1 } }))
            : files,
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await expect(page.locator("[data-git-change-stats]")).toHaveText("+450000-500");
  await expect(page.locator("[data-git-change-count]")).toHaveText("500 个文件");
  expect(previews).toEqual([]);
  await page.getByRole("button", { name: "审核 500 个未提交变更" }).click();
  const review = page.getByRole("tabpanel", { name: "文件审核" });
  const content = review.getByRole("region", { name: "审核文件内容" });
  await expect(content).toContainText("preview-file-000.ts");
  await review.getByRole("button", { name: "展开变更文件导航" }).click();
  await review.getByRole("treeitem", { name: /file-499\.ts/ }).click();
  await expect(content).toContainText("preview-file-499.ts");
  await expect(content.getByRole("status")).toBeVisible();
  expect(previews).toEqual(["file-000.ts", "file-499.ts"]);
  await content.getByRole("button", { name: "分页查看完整差异" }).click();
  const dialog = page.getByRole("dialog", { name: "file-499.ts" });
  await expect(dialog).toContainText("第一页正文");
  await dialog.getByRole("button", { name: "下一页" }).click();
  await expect(dialog).toContainText("后续补丁正文");
  await expect(dialog.getByRole("button", { name: "下一页" })).toBeDisabled();
  await dialog.getByRole("button", { name: "上一页" }).click();
  await expect(dialog).toContainText("第一页正文");
});
