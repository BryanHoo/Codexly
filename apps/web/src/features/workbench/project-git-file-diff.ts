import type { ProjectGitCommitFileDiff } from "@codexly/protocol";
import { queryOptions } from "@tanstack/react-query";

import type { AgentFileChange } from "../diff/file-change.js";
import type { CodexlyGitStatusClient } from "../projects/project-queries.js";

export function projectGitFileDiffQueryOptions(
  client: CodexlyGitStatusClient,
  projectId: string,
  rootPath: string,
  path: string,
  { side, snapshot }: NonNullable<AgentFileChange["git"]>,
) {
  return queryOptions({
    queryKey: ["projects", projectId, rootPath, "git-file-diff", snapshot, side, path] as const,
    // 补丁可能很大，切换文件后释放无订阅的正文，并取消仍在传输的请求。
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<ProjectGitCommitFileDiff> => {
      const read = async (location: "staged" | "unstaged") => {
        const status = await client.getProjectGitStatus(
          projectId,
          {
            rootPath,
            diffPath: path,
            diffStaged: location === "staged",
          },
          { signal },
        );
        const change = status[location].find((item) => item.path === path);
        if (!change || (change.diff === "" && !change.stats && !change.truncated)) {
          throw new Error("Git diff is unavailable");
        }
        return change;
      };
      const changes =
        side === "both"
          ? await Promise.all([read("unstaged"), read("staged")])
          : [await read(side)];
      return {
        diff: changes
          .map((change) => change.diff)
          .filter(Boolean)
          .join("\n"),
        truncated: changes.some((change) => change.truncated === true),
      };
    },
  });
}
