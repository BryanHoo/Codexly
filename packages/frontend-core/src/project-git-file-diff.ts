import type { ProjectGitStatus } from "@codexly/protocol";

export type GitDiffSide = "staged" | "unstaged" | "both";
type FileStatus = Pick<ProjectGitStatus, "staged" | "unstaged" | "snapshot" | "nextCursor">;

export async function readGitFileDiff(
  path: string,
  side: GitDiffSide,
  read: (staged: boolean) => Promise<FileStatus>,
) {
  const load = async (location: "staged" | "unstaged") => {
    const status = await read(location === "staged");
    const change = status[location].find((item) => item.path === path);
    if (!change || (change.diff === "" && !change.stats && !change.truncated)) {
      throw new Error("Git diff is unavailable");
    }
    return { change, snapshot: status.snapshot };
  };
  // 两次修改可能彼此抵消。保留各自的行号和文件头，避免拼成单文件解析器无法识别的补丁。
  const [primary, staged] =
    side === "both" ? await Promise.all([load("unstaged"), load("staged")]) : [await load(side)];
  if (staged && staged.snapshot !== primary.snapshot) throw new Error("Git diff changed");
  const { change } = primary;
  // 截断内容只能统计首段，保留列表中已有的全文件统计。
  const truncated = change.truncated === true || staged?.change.truncated === true;
  const stats =
    change.stats && staged?.change.stats
      ? {
          additions: change.stats.additions + staged.change.stats.additions,
          removals: change.stats.removals + staged.change.stats.removals,
        }
      : staged
        ? undefined
        : change.stats;
  return {
    diff: change.diff,
    ...(staged ? { stagedDiff: staged.change.diff } : {}),
    ...(!truncated && stats ? { stats } : {}),
    truncated,
  };
}

export async function readGitFilePage(
  path: string,
  side: GitDiffSide,
  cursor: string,
  read: (staged: boolean, cursor: string) => Promise<FileStatus>,
) {
  // 只在界面游标记录切换点。两侧各自从 0 开始，由后端分别校验原始快照和偏移。
  const staged = side === "staged" || cursor.startsWith("staged/");
  const page = await read(staged, cursor.replace(/^staged\//u, ""));
  const entry = page[staged ? "staged" : "unstaged"].find((item) => item.path === path);
  if (!entry) throw new Error("Missing Git diff");
  const nextCursor = page.nextCursor
    ? (staged ? "staged/" : "") + page.nextCursor
    : side === "both" && !staged
      ? "staged/0"
      : undefined;
  return { diff: entry.diff, nextCursor, ...(side === "both" ? { staged } : {}) };
}
