import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { ProjectGitStatus } from "@/protocol/index.js";
import {
  commitFilePreview,
  projectGitFileDiffQueryOptions,
} from "@codexly/workbench/project-git-file-diff";
import { deriveInspectorGitChangeState } from "@codexly/ui/core/inspector-git-status";

it("项目审阅保留两侧补丁和合计统计，提交预览仍只读已暂存内容", async () => {
  const file = {
    path: "sample.ts",
    kind: "update" as const,
    diff: "",
    stats: { additions: 1, removals: 1 },
  };
  const status: ProjectGitStatus = {
    branch: "main",
    baseBranches: [],
    branches: [],
    repositoryMode: "root",
    snapshot: "current",
    staged: [file],
    unstaged: [{ ...file }],
    stats: { additions: 2, removals: 2 },
  };
  const getProjectGitStatus = vi.fn(
    async (_project: string, { diffStaged }: { diffStaged?: boolean }) => ({
      ...status,
      staged: diffStaged ? [{ ...file, diff: "+index" }] : [],
      unstaged: diffStaged ? [] : [{ ...file, diff: "+working" }],
    }),
  );
  const queryClient = new QueryClient();
  try {
    const merged = deriveInspectorGitChangeState(status, undefined).displayChanges[0]!;
    const read = (target: typeof merged) =>
      queryClient.fetchQuery(
        projectGitFileDiffQueryOptions(
          { getProjectGitStatus },
          "p",
          "/repo",
          target.path,
          target.git!,
        ),
      );
    expect(await read(merged)).toMatchObject({
      diff: "+working",
      stagedDiff: "+index",
      stats: status.stats,
    });
    expect(await read(commitFilePreview(file, status))).toMatchObject({
      diff: "+index",
      stats: file.stats,
    });
  } finally {
    queryClient.clear();
  }
});

it("分页先读完工作区，再从零偏移读取暂存区，两侧游标独立", async () => {
  const file = {
    path: "large.ts",
    kind: "update" as const,
    diff: "",
    stats: { additions: 1, removals: 1 },
  };
  const status: ProjectGitStatus = {
    branch: "main",
    baseBranches: [],
    branches: [],
    repositoryMode: "root",
    snapshot: "current",
    staged: [file],
    unstaged: [file],
  };
  const getProjectGitStatus = async (
    _project: string,
    { diffStaged, cursor }: { diffStaged?: boolean; cursor?: string },
  ) => {
    const side = diffStaged ? "staged" : "unstaged";
    const change = {
      ...file,
      diff: side + "/" + (cursor ?? "preview"),
      truncated: !cursor,
      stats: { additions: 0, removals: 0 },
    };
    return { ...status, [side]: [change], nextCursor: cursor === "0" ? side + ":10" : null };
  };
  const queryClient = new QueryClient();
  try {
    const merged = deriveInspectorGitChangeState(status, undefined).displayChanges[0]!;
    const loaded = {
      ...merged,
      ...(await queryClient.fetchQuery(
        projectGitFileDiffQueryOptions(
          { getProjectGitStatus },
          "p",
          "/repo",
          merged.path,
          merged.git!,
        ),
      )),
    };
    expect(loaded.stats).toEqual({ additions: 2, removals: 2 });
    const signal = new AbortController().signal;
    let cursor: string | undefined = "0";
    for (const expected of ["unstaged/0", "unstaged/unstaged:10", "staged/0", "staged/staged:10"]) {
      const page: Awaited<ReturnType<NonNullable<typeof loaded.readPage>>> = await loaded.readPage!(
        cursor!,
        signal,
      );
      expect(page.diff).toBe(expected);
      expect(page.staged).toBe(expected.startsWith("staged/"));
      cursor = page.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
  } finally {
    queryClient.clear();
  }
});

it("只请求点击文件的工作区补丁，并复用同一快照的缓存", async () => {
  const change = {
    path: "last[1].txt",
    kind: "update" as const,
    diff: "",
    stats: { additions: 0, removals: 0 },
  };
  const status: ProjectGitStatus = {
    branch: "main",
    baseBranches: [],
    branches: [],
    repositoryMode: "root",
    snapshot: "a".repeat(64),
    staged: [],
    unstaged: [change],
  };
  const getProjectGitStatus = vi.fn(async () => ({
    ...status,
    unstaged: [{ ...change, diff: "+selected" }],
  }));
  const queryClient = new QueryClient();
  for (let n = 0; n < 2; n++) {
    expect(
      (
        await queryClient.fetchQuery(
          projectGitFileDiffQueryOptions(
            { getProjectGitStatus },
            "p",
            "/repo",
            change.path,
            commitFilePreview(change, status).git!,
          ),
        )
      ).diff,
    ).toBe("+selected");
  }
  expect(getProjectGitStatus).toHaveBeenCalledTimes(1);
  expect(getProjectGitStatus.mock.calls[0]).toEqual([
    "p",
    {
      rootPath: "/repo",
      diffPath: change.path,
      diffStaged: false,
    },
    { signal: expect.any(AbortSignal) },
  ]);
  queryClient.clear();
});
