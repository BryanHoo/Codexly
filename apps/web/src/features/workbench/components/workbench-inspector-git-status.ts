import { isEmptyFileUpdate } from "@codexly/frontend-core/file-change-visibility";
import { isVisibleProjectPath } from "@codexly/frontend-core/project-file-visibility";
import type { ProjectGitStatus } from "@codexly/protocol";

import { countFileChangeLines, type AgentFileChange } from "../../diff/file-change.js";

export type InspectorGitChangeState = Readonly<{
  changeStats: Readonly<{ additions: number; removals: number }> | undefined;
  displayChanges: readonly AgentFileChange[];
  fileChangesByPath: ReadonlyMap<string, AgentFileChange>;
}>;

export function deriveInspectorGitChangeState(
  gitStatus: ProjectGitStatus | undefined,
  gitStatusDetails: ProjectGitStatus | undefined,
): InspectorGitChangeState {
  const fileChangesByPath = new Map<string, AgentFileChange>();
  if (!gitStatus) return { changeStats: undefined, displayChanges: [], fileChangesByPath };

  const details = gitStatusDetails?.snapshot === gitStatus.snapshot ? gitStatusDetails : undefined;
  let complete = true;
  let additions = 0;
  let removals = 0;
  // 摘要决定文件集合。分页只提供统计，空补丁可能是未加载、二进制或仅权限变化。
  for (const side of ["unstaged", "staged"] as const) {
    const byPath = details && new Map(details[side].map((entry) => [entry.path, entry]));
    for (const entry of gitStatus[side]) {
      if (!isVisibleProjectPath(entry.path)) continue;
      const detail = byPath?.get(entry.path);
      const change = detail ?? entry;
      // 仅兼容旧版已加载完整正文且明确报告零行的空更新。
      if (details?.totalChanges === undefined && detail?.stats && isEmptyFileUpdate(detail))
        continue;
      const needsDiff = change.diff === "" || change.truncated === true;
      if (needsDiff && !change.stats) complete = false;
      const stats = countFileChangeLines(change);
      additions += stats.additions;
      removals += stats.removals;
      const existing = fileChangesByPath.get(entry.path);
      if (!existing) {
        fileChangesByPath.set(
          entry.path,
          needsDiff ? { ...change, git: { snapshot: gitStatus.snapshot, side } } : change,
        );
        continue;
      }
      // 项目审核按路径合并两侧，预览时并行读取两个版本，提交面板则保留暂存优先语义。
      const previous = countFileChangeLines(existing);
      fileChangesByPath.set(entry.path, {
        path: entry.path,
        kind: existing.kind === change.kind ? existing.kind : "update",
        diff: [existing.diff, change.diff].filter(Boolean).join("\n"),
        stats: {
          additions: previous.additions + stats.additions,
          removals: previous.removals + stats.removals,
        },
        ...(existing.git || needsDiff
          ? { git: { snapshot: gitStatus.snapshot, side: "both" as const } }
          : {}),
      });
    }
  }
  return {
    changeStats: complete ? { additions, removals } : undefined,
    displayChanges: [...fileChangesByPath.values()],
    fileChangesByPath,
  };
}
