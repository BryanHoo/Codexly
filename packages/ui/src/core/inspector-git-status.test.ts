import { expect, it } from "vitest";
import type { ProjectGitStatus } from "@codexly/protocol";
import { deriveInspectorGitChangeState } from "./inspector-git-status.js";

it("合并暂存和工作区统计，但拒绝其他快照的旧详情", () => {
  const status: ProjectGitStatus = {
    baseBranches: [],
    branch: "main",
    branches: ["main"],
    repositoryMode: "root",
    snapshot: "a".repeat(64),
    staged: [{ path: "a.txt", kind: "update", diff: "", stats: { additions: 0, removals: 0 } }],
    unstaged: [{ path: "a.txt", kind: "update", diff: "", stats: { additions: 0, removals: 0 } }],
  };
  const details: ProjectGitStatus = {
    ...status,
    staged: [
      { path: "a.txt", kind: "update", diff: "+staged", stats: { additions: 3, removals: 2 } },
    ],
    unstaged: [
      { path: "a.txt", kind: "update", diff: "+worktree", stats: { additions: 4, removals: 1 } },
    ],
  };
  const result = deriveInspectorGitChangeState(status, details);
  expect(result.changeStats).toEqual({ additions: 7, removals: 3 });
  expect(result.displayChanges).toHaveLength(1);
  expect(result.displayChanges[0]?.stats).toEqual({ additions: 7, removals: 3 });
  expect(
    deriveInspectorGitChangeState(status, { ...details, snapshot: "b".repeat(64) }).changeStats,
  ).toBeUndefined();
});

it("详情未加载或属于旧快照时，不向文件树输出占位零统计", () => {
  const status: ProjectGitStatus = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root",
    snapshot: "current",
    staged: [],
    unstaged: [{ path: "new.ts", kind: "create", diff: "", stats: { additions: 0, removals: 0 } }],
  };
  const details: ProjectGitStatus = {
    ...status,
    unstaged: [
      { path: "new.ts", kind: "create", diff: "+new", stats: { additions: 5, removals: 0 } },
    ],
  };
  expect(deriveInspectorGitChangeState(status, undefined).fileChangesByPath.size).toBe(1);
  expect(
    deriveInspectorGitChangeState(status, { ...details, snapshot: "old" }).fileChangesByPath.size,
  ).toBe(1);
  expect(
    deriveInspectorGitChangeState(status, details).fileChangesByPath.get("new.ts")?.stats,
  ).toEqual({ additions: 5, removals: 0 });
});

it("没有 Diff 正文也展示 numstat，分页汇总采用全仓总数", () => {
  const status = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root" as const,
    snapshot: "current",
    totalChanges: 1500,
    stats: { additions: 3000, removals: 1500 },
    staged: [],
    unstaged: [
      { path: "new.ts", kind: "create" as const, diff: "", stats: { additions: 2, removals: 0 } },
    ],
  };
  const result = deriveInspectorGitChangeState(status, undefined);
  expect(result.changeStats).toEqual({ additions: 3000, removals: 1500 });
  expect(result.fileChangesByPath.get("new.ts")?.stats).toEqual({ additions: 2, removals: 0 });
});

it("过滤暂存与工作区中的系统元数据", () => {
  const visible = {
    path: "main.ts",
    kind: "update" as const,
    diff: "+code",
    stats: { additions: 1, removals: 0 },
  };
  const hidden = {
    path: "nested/.DS_Store",
    kind: "create" as const,
    diff: "+metadata",
    stats: { additions: 5, removals: 0 },
  };
  const status = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root" as const,
    snapshot: "current",
    staged: [hidden],
    unstaged: [visible],
  };
  for (const details of [undefined, status]) {
    const result = deriveInspectorGitChangeState(status, details);
    expect(result.displayChanges).toEqual([visible]);
    expect(result.fileChangesByPath.has(hidden.path)).toBe(false);
    expect(result.changeStats).toEqual({ additions: 1, removals: 0 });
  }
});

it("分页全局行数扣除当前列表中的系统元数据", () => {
  const status = {
    baseBranches: [],
    branch: "main",
    branches: [],
    repositoryMode: "root" as const,
    snapshot: "current",
    stats: { additions: 6, removals: 2 },
    staged: [],
    unstaged: [
      {
        path: ".DS_Store",
        kind: "update" as const,
        diff: "",
        stats: { additions: 5, removals: 2 },
      },
      { path: "main.ts", kind: "update" as const, diff: "", stats: { additions: 1, removals: 0 } },
    ],
  };
  expect(deriveInspectorGitChangeState(status, undefined).changeStats).toEqual({
    additions: 1,
    removals: 0,
  });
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
