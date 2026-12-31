import { isEmptyFileUpdate } from "@codexly/frontend-core/file-change-visibility";
import { isVisibleProjectPath } from "@codexly/frontend-core/project-file-visibility";
import type { ProjectGitStatus } from "@codexly/protocol";

import { countFileChangeLines, type AgentFileChange } from "./file-change.js";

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
  const total = details?.stats ?? gitStatus.stats;
  let hiddenAdditions = 0;
  let hiddenRemovals = 0;
  let complete = true;
  let additions = 0;
  let removals = 0;
  // 摘要决定文件集合。分页只提供统计，空补丁可能是未加载、二进制或仅权限变化。
  for (const side of ["unstaged", "staged"] as const) {
    const byPath = details && new Map(details[side].map((entry) => [entry.path, entry]));
    for (const entry of gitStatus[side]) {
      const detail = byPath?.get(entry.path);
      const change = detail ?? entry;
      if (!isVisibleProjectPath(entry.path)) {
        const hidden = countFileChangeLines(change);
        hiddenAdditions += hidden.additions;
        hiddenRemovals += hidden.removals;
        continue;
      }
      // 仅兼容旧版已加载完整正文且明确报告零行的空更新。
      if (details?.totalChanges === undefined && detail?.stats && isEmptyFileUpdate(detail))
        continue;
      const needsDiff = change.diff === "" || change.truncated === true;
      // 快速摘要可能含有占位的零行。分页统计或已加载的完整补丁才能确认零值。
      const statsAvailable =
        change.stats !== undefined &&
        (total !== undefined ||
          details?.totalChanges !== undefined ||
          change.stats.additions + change.stats.removals > 0 ||
          change.diff !== "");
      if (needsDiff && !statsAvailable) complete = false;
      const stats = countFileChangeLines(change);
      additions += stats.additions;
      removals += stats.removals;
      const existing = fileChangesByPath.get(entry.path);
      if (!existing) {
        fileChangesByPath.set(
          entry.path,
          needsDiff
            ? {
                ...change,
                ...(statsAvailable ? { statsAvailable } : {}),
                git: { snapshot: gitStatus.snapshot, side },
              }
            : change,
        );
        continue;
      }
      // 项目审核按路径合并两侧，预览时并行读取两个版本，提交面板则保留暂存优先语义。
      const previous = countFileChangeLines(existing);
      fileChangesByPath.set(entry.path, {
        path: entry.path,
        kind: existing.kind === change.kind ? existing.kind : "update",
        diff: existing.diff,
        stagedDiff: change.diff,
        stats: {
          additions: previous.additions + stats.additions,
          removals: previous.removals + stats.removals,
        },
        ...(statsAvailable && (existing.statsAvailable || existing.diff !== "")
          ? { statsAvailable: true }
          : {}),
        ...(existing.git || needsDiff
          ? { git: { snapshot: gitStatus.snapshot, side: "both" as const } }
          : {}),
      });
    }
  }
  return {
    changeStats: total
      ? {
          additions: Math.max(0, total.additions - hiddenAdditions),
          removals: Math.max(0, total.removals - hiddenRemovals),
        }
      : complete
        ? { additions, removals }
        : undefined,
    displayChanges: [...fileChangesByPath.values()],
    fileChangesByPath,
  };
}
