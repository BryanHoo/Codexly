import "@codexly/workbench/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { InspectorGitChangesSection } from "@codexly/workbench/views/workbench-inspector-git-changes";
import { deriveInspectorGitChangeState } from "@codexly/ui/core/inspector-git-status";

const appChange = {
  diff: "--- a/apps/web/src/app.tsx\n+++ b/apps/web/src/app.tsx\n@@ -1 +1,2 @@\n-old\n+new\n+next",
  kind: "update" as const,
  path: "apps/web/src/app.tsx",
};
const changes = [
  appChange,
  {
    diff: "--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+hello",
    kind: "create" as const,
    path: "README.md",
  },
];

describe("InspectorGitChangesSection", () => {
  it("renders only the aggregate summary without a file tree or panel background", () => {
    const markup = renderToStaticMarkup(
      <InspectorGitChangesSection
        changeCount={changes.length}
        changeStats={{ additions: 3, removals: 1 }}
        onCommitChanges={() => undefined}
        onReviewChanges={() => undefined}
      />,
    );

    expect(markup).toContain('aria-label="未提交变更"');
    expect(markup).toContain('data-git-change-count=""');
    expect(markup).toContain("2 个文件");
    expect(markup).toContain('data-git-change-stats=""');
    expect(markup).toContain("+3");
    expect(markup).toContain("-1");
    expect(markup).toContain('aria-label="提交 2 个未提交变更"');
    expect(markup).toContain('aria-label="审核 2 个未提交变更"');
    expect(markup.match(/data-variant="secondary"/gu)).toHaveLength(2);
    expect(markup).not.toContain('aria-label="变更文件导航"');
    expect(markup).not.toContain("apps/web/src/app.tsx");
    expect(markup).not.toContain("README.md");
    expect(markup).not.toContain("<svg");
    expect(markup).not.toContain('data-open-inspector-changes=""');
    expect(markup).toContain("hover:bg-control-hover");
    expect(markup).not.toContain(">未提交变更<");
    expect(markup).toContain('class="flex h-8 items-center justify-between gap-2"');
    expect(markup).not.toContain("min-h-12");
    expect(markup).toMatch(
      /class="[^"]*flex[^"]*items-center[^"]*"[^>]*><span[^>]*data-git-change-count="">2 个文件<\/span><div[^>]*data-git-change-stats="">/u,
    );
  });

  it("keeps the file count while detailed statistics resolve", () => {
    const markup = renderToStaticMarkup(
      <InspectorGitChangesSection
        changeCount={changes.length}
        changeStats={undefined}
        onCommitChanges={() => undefined}
        onReviewChanges={() => undefined}
      />,
    );

    expect(markup).toContain("2 个文件");
    expect(markup).not.toContain("新增 0 行");
    expect(markup).not.toContain("+0");
    expect(markup).not.toContain('aria-label="变更文件导航"');
  });

  it("merges staged and unstaged patches for the same file", () => {
    const state = deriveInspectorGitChangeState(
      {
        baseBranches: ["origin/main"],
        branch: "feat/context",
        branches: ["feat/context"],
        repositoryMode: "root",
        snapshot: "a".repeat(64),
        staged: [{ ...appChange, diff: "" }],
        unstaged: [{ ...appChange, diff: "" }],
      },
      {
        baseBranches: ["origin/main"],
        branch: "feat/context",
        branches: ["feat/context"],
        repositoryMode: "root",
        snapshot: "a".repeat(64),
        staged: [appChange],
        unstaged: [{ ...appChange, diff: "@@ -3 +3 @@\n-before\n+after" }],
      },
    );

    expect(state.displayChanges).toHaveLength(1);
    expect(state.displayChanges[0]?.diff).toContain("before");
    expect(state.displayChanges[0]?.stagedDiff).toBe(appChange.diff);
    expect(state.changeStats).toEqual({ additions: 3, removals: 2 });
  });

  it("ignores detailed stats from an outdated Git snapshot", () => {
    const state = deriveInspectorGitChangeState(
      {
        baseBranches: [],
        branch: "main",
        branches: ["main"],
        repositoryMode: "root",
        snapshot: "b".repeat(64),
        staged: [],
        unstaged: [{ ...appChange, diff: "" }],
      },
      {
        baseBranches: [],
        branch: "main",
        branches: ["main"],
        repositoryMode: "root",
        snapshot: "c".repeat(64),
        staged: [],
        unstaged: [appChange],
      },
    );

    expect(state.changeStats).toBeUndefined();
    expect(state.displayChanges[0]?.diff).toBe("");
  });
});

it("从轻量状态和详情中同时过滤系统元数据及其行数", () => {
  const status = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root" as const,
    snapshot: "current",
    staged: [{ path: "nested/.DS_Store", kind: "create" as const, diff: "+metadata" }],
    unstaged: [appChange, { path: "Thumbs.db", kind: "create" as const, diff: "+metadata" }],
  };
  for (const details of [undefined, status]) {
    const result = deriveInspectorGitChangeState(status, details);
    expect(result.displayChanges).toEqual([appChange]);
    expect([...result.fileChangesByPath.keys()]).toEqual([appChange.path]);
    expect(result.changeStats).toEqual({ additions: 2, removals: 1 });
  }
});

it("保留未加载的 Git 摘要，已确认空更新不进入右栏变更和文件树标记", () => {
  const empty = {
    path: "main.ts",
    kind: "update" as const,
    diff: "",
    stats: { additions: 0, removals: 0 },
  };
  const status = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root" as const,
    snapshot: "current",
    staged: [],
    unstaged: [empty],
  };
  expect(deriveInspectorGitChangeState(status, undefined).displayChanges).toHaveLength(1);
  const result = deriveInspectorGitChangeState(status, status);
  expect(result.displayChanges).toEqual([]);
  expect(result.fileChangesByPath.size).toBe(0);
});

it("分页统计保留所有摘要路径和零行变更，合并同路径的两侧统计", () => {
  const change = { ...appChange, diff: "" };
  const status = {
    baseBranches: [],
    branch: "main",
    branches: ["main"],
    repositoryMode: "root" as const,
    snapshot: "a".repeat(64),
    staged: [change],
    unstaged: Array.from({ length: 500 }, (_, i) => ({
      ...change,
      path: i === 0 ? change.path : "file-" + String(i),
    })),
  };
  const result = deriveInspectorGitChangeState(status, {
    ...status,
    totalChanges: 501,
    staged: [{ ...change, stats: { additions: 1, removals: 1 } }],
    unstaged: status.unstaged.map((entry, i) => ({
      ...entry,
      stats: { additions: i === 499 ? 0 : 900, removals: i === 499 ? 0 : 1 },
    })),
  });
  expect(result.displayChanges).toHaveLength(500);
  expect(result.changeStats).toEqual({ additions: 449101, removals: 500 });
  expect(result.fileChangesByPath.get(change.path)).toMatchObject({
    stats: { additions: 901, removals: 2 },
    git: { side: "both" },
  });
  expect(result.fileChangesByPath.get("file-499")).toMatchObject({ git: { side: "unstaged" } });
});
