import type { ProjectGitStatus } from "@codexly/protocol";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import type { CodexlyGitStatusClient } from "../projects/project-queries.js";
import { projectGitFileDiffQueryOptions } from "@codexly/workbench/project-git-file-diff";

const summaryChange = { diff: "", kind: "update" as const, path: "src/index.ts" };
const summary: ProjectGitStatus = {
  baseBranches: ["origin/main"],
  branch: "main",
  branches: ["main"],
  repositoryMode: "root",
  snapshot: "a".repeat(64),
  staged: [],
  unstaged: [summaryChange],
};

describe("projectGitFileDiffQueryOptions", () => {
  it("loads just the requested side and path, preserving truncation", async () => {
    const getProjectGitStatus = vi.fn<CodexlyGitStatusClient["getProjectGitStatus"]>(() =>
      Promise.resolve({
        ...summary,
        unstaged: [{ ...summaryChange, diff: "+new", truncated: true }],
      }),
    );
    const options = projectGitFileDiffQueryOptions(
      { getProjectGitStatus },
      "project-1",
      "/workspace/Codexly",
      summaryChange.path,
      { side: "unstaged", snapshot: summary.snapshot },
    );
    await expect(new QueryClient().fetchQuery(options)).resolves.toMatchObject({
      diff: "+new",
      truncated: true,
    });
    expect(getProjectGitStatus.mock.calls[0]?.[1]).toEqual({
      diffPath: summaryChange.path,
      diffStaged: false,
      rootPath: "/workspace/Codexly",
    });
    expect(getProjectGitStatus.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("同一路径的两个 Git 补丁独立交给单文件预览，缺失任一侧都报告不可用", async () => {
    const getProjectGitStatus = vi.fn<CodexlyGitStatusClient["getProjectGitStatus"]>(
      (_, { diffStaged }) =>
        Promise.resolve({
          ...summary,
          staged: diffStaged ? [{ ...summaryChange, diff: "+index" }] : [],
          unstaged: diffStaged ? [] : [{ ...summaryChange, diff: "+working" }],
        }),
    );
    const options = projectGitFileDiffQueryOptions(
      { getProjectGitStatus },
      "project",
      "/root",
      summaryChange.path,
      { side: "both", snapshot: summary.snapshot },
    );
    const client = new QueryClient();
    await expect(client.fetchQuery(options)).resolves.toEqual({
      diff: "+working",
      stagedDiff: "+index",
      truncated: false,
    });
    await client.invalidateQueries({ queryKey: options.queryKey });
    getProjectGitStatus.mockResolvedValueOnce({
      ...summary,
      snapshot: "b".repeat(64),
      unstaged: [{ ...summaryChange, diff: "+other" }],
    });
    await expect(client.fetchQuery(options)).rejects.toThrow("Git diff changed");
    getProjectGitStatus.mockResolvedValueOnce({ ...summary, unstaged: [] });
    await expect(client.fetchQuery(options)).rejects.toThrow("Git diff is unavailable");
  });
});
