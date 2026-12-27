import { readGitFileDiff } from "@codexly/frontend-core/project-git-file-diff";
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
    queryFn: ({ signal }) =>
      readGitFileDiff(path, side, (diffStaged) =>
        client.getProjectGitStatus(projectId, { rootPath, diffPath: path, diffStaged }, { signal }),
      ),
  });
}
