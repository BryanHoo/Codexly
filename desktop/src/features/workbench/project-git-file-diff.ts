import { readGitFileDiff, readGitFilePage } from "@codexly/frontend-core/project-git-file-diff";
import type { ProjectGitStatus } from "@/protocol/index.js";
import type { QueryClient } from "@tanstack/react-query";

import type { AgentFileChange } from "../diff/file-change.js";
import { type NativeGitStatusClient } from "../projects/project-queries.js";

const loadedDiffs = new WeakSet<AgentFileChange>();

export async function loadProjectGitFileDiff(
  queryClient: QueryClient,
  client: NativeGitStatusClient,
  projectId: string,
  rootPath: string,
  summary: ProjectGitStatus | undefined,
  change: AgentFileChange,
  repository: string | null = null,
): Promise<AgentFileChange> {
  if (summary === undefined || loadedDiffs.has(change)) return change;
  if (change.diff !== "" && change.stagedDiff !== "") return change;

  // 只有审阅列表会合并两侧。提交面板传入单侧条目，同路径始终按已暂存优先。
  const { path } = change;
  const side = change.stagedDiff !== undefined
    ? "both"
    : summary.staged.some((entry) => entry.path === path)
      ? "staged"
      : "unstaged";
  const read = (diffStaged: boolean, signal: AbortSignal, cursor?: string) =>
    client.getProjectGitStatus(projectId, {
      rootPath, diffPath: path, diffStaged,
      ...(cursor === undefined ? {} : { cursor }),
      ...(repository === null ? {} : { repository }),
    }, { signal });
  const loaded = await queryClient.fetchQuery({
    queryKey: ["projects", projectId, rootPath, "git-file-diff", repository, summary.snapshot, side, path],
    queryFn: ({ signal }) => readGitFileDiff(path, side, (staged) => read(staged, signal)),
    staleTime: 30_000,
    gcTime: 30_000,
    retry: false,
  });
  const result: AgentFileChange = {
    ...change,
    ...loaded,
    ...(loaded.truncated ? {
      readPage: (cursor: string, signal: AbortSignal) =>
        readGitFilePage(path, side, cursor, (staged, offset) => read(staged, signal, offset)),
    } : {}),
  };
  loadedDiffs.add(result);
  // 每侧单独占用一份 512 KiB 预算，合并审阅不能让原有 16 份补丁的缓存翻倍。
  const cached = queryClient
    .getQueryCache()
    .findAll({
      predicate: (query) =>
        query.queryKey[3] === "git-file-diff" &&
        query.state.data !== undefined &&
        !query.isActive(),
    })
    .sort((left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt);
  let remaining = 16;
  for (const query of cached) {
    remaining -= query.queryKey[6] === "both" ? 2 : 1;
    if (remaining < 0) queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
  }
  return result;
}
