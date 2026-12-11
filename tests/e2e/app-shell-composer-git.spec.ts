import {
  taskSnapshotRoute,
  expect,
  parseRequestRecord,
  projectGitStatus,
  taskSnapshotResponse,
  tasks,
  test,
} from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

test("switches branches from the composer footer", async ({ page }) => {
  let switchRequest: Record<string, unknown> | undefined;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/v1/projects/codexly/git/branch") {
      switchRequest = parseRequestRecord(request.postData());
    }
  });
  await page.goto("/p/codexly/t/task-1");

  const trigger = page.getByRole("button", {
    name: "切换分支，当前分支 feat/review-targets",
  });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const branchMenu = page.getByRole("dialog", { name: "选择工作树或分支" });
  await expect(branchMenu.getByRole("tab").first()).toHaveText(/分支/u);
  await expect(branchMenu.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
  await expect(
    branchMenu.getByRole("option", { name: "feat/review-targets", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const mainBranch = branchMenu.getByRole("option", { name: "main", exact: true });
  await expect(mainBranch).toBeEnabled();
  await mainBranch.click();

  await expect(page.getByRole("button", { name: "切换分支，当前分支 main" })).toBeVisible();
  expect(switchRequest).toEqual({
    branch: "main",
    expectedSnapshot: projectGitStatus.snapshot,
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const viewportMetrics = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
  }));
  expect(viewportMetrics.documentWidth).toBeLessThanOrEqual(viewportMetrics.viewportWidth);
});

test("creates and switches to a branch from the composer footer", async ({ page }) => {
  let createRequest: Record<string, unknown> | undefined;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/v1/projects/codexly/git/branches") {
      createRequest = parseRequestRecord(request.postData());
    }
  });
  await page.goto("/p/codexly/t/task-1");

  await page.getByRole("button", { name: "切换分支，当前分支 feat/review-targets" }).click();
  await page.getByRole("tab", { name: /^分支/u }).click();
  const createBranchItem = page.getByRole("button", { name: "新建分支", exact: true });
  await createBranchItem.click();
  const dialog = page.getByRole("dialog", { name: "新建分支" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("从当前分支创建新分支，并在当前工作目录切换到它。");
  await dialog.getByRole("textbox", { name: "分支名称" }).fill("feat/composer-create");
  await dialog.getByRole("button", { name: "创建并切换" }).click();

  await expect(
    page.getByRole("button", { name: "切换分支，当前分支 feat/composer-create" }),
  ).toBeVisible();
  await expect(dialog).toBeHidden();
  expect(createRequest).toEqual({
    branch: "feat/composer-create",
    expectedSnapshot: projectGitStatus.snapshot,
  });
});

test("manages worktrees in the composer footer without a sidebar task action", async ({ page }) => {
  await page.goto("/p/codexly/t/task-1");
  await expect(page.getByRole("button", { name: "在 Codexly 中创建 worktree 任务" })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "切换分支，当前分支 feat/review-targets" }).click();
  await page.getByRole("tab", { name: /^工作树/u }).click();
  await page.getByRole("button", { name: "创建 worktree", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "创建 worktree", exact: true });
  await expect(dialog.getByRole("textbox", { name: "分支名称" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "执行引擎" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "创建并选择 worktree" })).toBeDisabled();
});

test("creates a worktree independently and uses it only when the first message is sent", async ({
  page,
}) => {
  const worktreePath = "/workspace/Codexly/.worktree/composer-worktree";
  const task = { ...tasks[0], id: "worktree-task-1", title: "新任务", workspacePath: worktreePath };
  let worktreeRequest: Record<string, unknown> | undefined;
  let taskRequest: Record<string, unknown> | undefined;
  await page.route("**/v1/projects/codexly/git/task-worktrees?*", async (route) => {
    worktreeRequest = parseRequestRecord(route.request().postData());
    await route.fulfill({
      contentType: "application/json",
      json: { worktree: { branch: "feat/composer-worktree", current: false, path: worktreePath } },
    });
  });
  await page.route("**/v1/projects/codexly/submissions", async (route) => {
    taskRequest = parseRequestRecord(route.request().postData());
    await route.fulfill({
      contentType: "application/json",
      json: {
        createdTask: task,
        taskId: task.id,
        checkpoint: { sequence: 0, sessionId: "worktree-session" },
        turn: {
          id: "worktree-turn",
          items: [],
          status: "running",
          startedAt: "2026-07-29T00:00:00.000Z",
          completedAt: null,
          error: null,
        },
      },
    });
  });
  await page.route(taskSnapshotRoute(task.id), async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: { ...taskSnapshotResponse, snapshot: { ...taskSnapshotResponse.snapshot, ...task } },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "切换分支，当前分支 feat/review-targets" }).click();
  await page.getByRole("tab", { name: /^工作树/u }).click();
  await page.getByRole("button", { name: "创建 worktree", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "创建 worktree", exact: true });
  await dialog.getByRole("textbox", { name: "分支名称" }).fill("feat/composer-worktree");
  await dialog.getByRole("button", { name: "创建并选择 worktree" }).click();
  await expect(dialog).toBeHidden();
  expect(worktreeRequest).toEqual({
    branch: "feat/composer-worktree",
    expectedSnapshot: projectGitStatus.snapshot,
  });
  expect(taskRequest).toBeUndefined();
  // 创建检出只打开新草稿，用户仍可调整输入框配置，首次发送才创建任务。
  await page.getByRole("textbox", { name: "任务输入" }).fill("在选择的工作树中处理需求");
  await page.getByRole("button", { name: "提交", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/codexly\/t\/worktree-task-1$/u);
  expect(taskRequest).toMatchObject({ type: "prompt", workspacePath: worktreePath });
  expect(taskRequest?.["taskId"]).toBeUndefined();
});

test("opens current-branch Git history from the inspector tab", async ({ page }) => {
  const encodedRootPath = "%2Fworkspace%2FCodexly";
  const historyRequests: string[] = [];
  const commitFileRequests: string[] = [];
  const commitDiffRequests: string[] = [];
  await page.route("**/v1/projects/codexly/git/history*", async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get("cursor");
    historyRequests.push(url.search);
    const count = cursor === "20" ? 1 : 20;
    const start = cursor === "20" ? 20 : 0;
    await route.fulfill({
      contentType: "application/json",
      json: {
        branch: "feat/apps-web",
        commits: Array.from({ length: count }, (_, index) => ({
          authoredAt: "2026-08-06T08:30:00+08:00",
          authorEmail: "developer@example.com",
          authorName: "Developer",
          sha: (start + index).toString(16).padStart(40, "0"),
          title: `root commit ${String(start + index + 1)}`,
        })),
        nextCursor: cursor === null ? "20" : null,
        repositories: [],
        repository: null,
        repositoryMode: "root",
      },
    });
  });
  await page.route("**/v1/projects/codexly/git/commit-files*", async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get("cursor");
    commitFileRequests.push(url.search);
    const start = cursor === "100" ? 100 : 0;
    const count = cursor === "100" ? 1 : 100;
    await route.fulfill({
      contentType: "application/json",
      json: {
        files: Array.from({ length: count }, (_, index) => ({
          kind: index === 0 ? "update" : "create",
          path: `src/review-${String(start + index)}.ts`,
        })),
        nextCursor: cursor === null ? "100" : null,
      },
    });
  });
  await page.route("**/v1/projects/codexly/git/commit-diff*", async (route) => {
    const url = new URL(route.request().url());
    commitDiffRequests.push(url.search);
    const path = url.searchParams.get("path") ?? "src/review-0.ts";
    await route.fulfill({
      contentType: "application/json",
      json: {
        diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
        truncated: true,
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();

  const branchTrigger = page.getByRole("button", { name: /切换分支，当前分支/u });
  const inspector = page.locator(".workbench-inspector");
  const historyTab = inspector.getByRole("tab", { name: "历史" });
  await expect(page.getByRole("button", { name: "查看 Git 历史" })).toHaveCount(0);
  await expect(branchTrigger.locator("svg").first()).toHaveCSS("width", "12px");
  expect(historyRequests).toEqual([]);
  await historyTab.click();

  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveAttribute("aria-label", "运行环境");
  await expect(inspector.getByRole("tab", { name: "历史" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("dialog", { name: "Git 历史" })).toHaveCount(0);
  await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0);
  await expect(inspector.getByText("当前分支：feat/apps-web")).toBeVisible();
  await expect(inspector.getByRole("listitem")).toHaveCount(20);
  await expect(inspector.getByRole("tab", { name: "apps/web" })).toHaveCount(0);
  expect(historyRequests).toEqual([`?rootPath=${encodedRootPath}`]);

  await inspector.getByRole("button", { name: /^root commit 1 /u }).click();
  const reviewPanel = page
    .locator("[data-document-workspace]")
    .getByRole("tabpanel", { name: "root commit 1" });
  await expect(reviewPanel).toBeVisible();
  await expect(reviewPanel.getByText("Diff 过长，仅展示前 512 KiB")).toBeVisible();
  await expect(reviewPanel.locator(".file-diff-renderer")).toContainText("new");
  expect(commitFileRequests).toEqual([`?rootPath=${encodedRootPath}&sha=${"0".repeat(40)}`]);
  expect(commitDiffRequests).toEqual([
    `?path=src%2Freview-0.ts&rootPath=${encodedRootPath}&sha=${"0".repeat(40)}`,
  ]);
  await reviewPanel.getByRole("button", { name: "展开变更文件导航" }).click();
  await reviewPanel.getByRole("button", { name: "加载更多文件" }).click();
  await expect(reviewPanel.getByText("review-100.ts")).toBeAttached();
  expect(commitFileRequests).toEqual([
    `?rootPath=${encodedRootPath}&sha=${"0".repeat(40)}`,
    `?cursor=100&rootPath=${encodedRootPath}&sha=${"0".repeat(40)}`,
  ]);
  expect(commitDiffRequests).toHaveLength(1);
  await reviewPanel.getByRole("button", { name: "关闭文件审核" }).click();
  await expect(reviewPanel).not.toBeAttached();
  await historyTab.click();
  await expect(inspector.getByText("root commit 1", { exact: true })).toBeVisible();
  expect(historyRequests).toEqual([`?rootPath=${encodedRootPath}`]);

  await inspector.getByRole("tab", { name: "项目" }).click();
  await expect(inspector.locator('[data-slot="git-history-panel"]')).toHaveCount(0);
  await historyTab.click();
  await expect(inspector.getByRole("tab", { name: "历史" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await page.setViewportSize({ width: 320, height: 568 });
  await expect(inspector).not.toBeVisible();
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  expect(await inspector.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
  const touchControls = [
    inspector.getByRole("button", { name: "关闭上下文面板" }),
    historyTab,
    inspector.getByRole("button", { name: "加载更多" }),
  ];
  // 紧凑控件不再统一放大为 44px，但必须保持可见、可操作且不被窄屏裁切。
  for (const control of touchControls) {
    await expect(control).toBeVisible();
    await expect(control).toBeEnabled();
    await expect(control).toHaveCSS("touch-action", "manipulation");
    const box = await control.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(24);
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
  }
  await inspector.getByRole("button", { name: "加载更多" }).click();
  await expect(inspector.getByRole("listitem")).toHaveCount(21);
  expect(historyRequests).toEqual([
    `?rootPath=${encodedRootPath}`,
    `?cursor=20&rootPath=${encodedRootPath}`,
  ]);
});

test("paginates a single repository inside the history content", async ({ page }) => {
  await page.route("**/v1/projects/codexly/git/history*", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    const start = cursor === "20" ? 20 : 0;
    const count = cursor === "20" ? 1 : 20;
    await route.fulfill({
      contentType: "application/json",
      json: {
        branch: "main",
        commits: Array.from({ length: count }, (_, index) => ({
          authoredAt: "2026-08-06T08:30:00+08:00",
          authorEmail: "developer@example.com",
          authorName: "Developer",
          sha: (start + index).toString(16).padStart(40, "0"),
          title: `root commit ${String(start + index + 1)}`,
        })),
        nextCursor: cursor === null ? "20" : null,
        repositories: [],
        repository: null,
        repositoryMode: "root",
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "展开上下文面板" }).click();
  const inspector = page.locator(".workbench-inspector");
  await inspector.getByRole("tab", { name: "历史" }).click();
  const content = inspector.locator('[data-slot="git-history-content"]');
  const loadMore = content.getByRole("button", { name: "加载更多" });
  await expect(inspector.getByRole("tab", { name: "历史" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(inspector.getByRole("tab", { name: "apps/web" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Git 历史" })).toHaveCount(0);
  await expect(loadMore).toBeVisible();
  await expect(inspector.locator("footer")).toHaveCount(0);
  const loadMoreMetrics = await loadMore.evaluate((element) => {
    const container = element.parentElement;
    if (container === null) throw new Error("Load more container is unavailable");
    const containerStyle = getComputedStyle(container);
    return {
      height: element.getBoundingClientRect().height,
      parentContentWidth:
        container.clientWidth -
        Number.parseFloat(containerStyle.paddingLeft) -
        Number.parseFloat(containerStyle.paddingRight),
      width: element.getBoundingClientRect().width,
    };
  });
  expect(loadMoreMetrics.height).toBe(28);
  expect(Math.abs(loadMoreMetrics.width - loadMoreMetrics.parentContentWidth)).toBeLessThanOrEqual(
    1,
  );

  await loadMore.click();
  await expect(inspector.getByRole("listitem")).toHaveCount(21);
  await expect(content.getByText("已加载全部提交")).toBeVisible();
});
