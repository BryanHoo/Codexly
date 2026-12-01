import { joinHostPath } from "@codexly/frontend-core/host-path";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import type { ProjectFileSearchEntry, ProjectOpenApp } from "@/protocol/index.js";

type ProjectOpenTargetType = "directory" | "file";

export type ProjectOpenContextMenuTarget = Readonly<{
  absolutePath: string;
  path: string;
  relativePath: string;
  reference?: ProjectFileSearchEntry;
  type: ProjectOpenTargetType;
}>;

export function getProjectOpenAppsForTarget(
  apps: readonly ProjectOpenApp[],
  targetType: ProjectOpenTargetType,
): readonly ProjectOpenApp[] {
  return targetType === "file" ? apps : apps.filter((app) => app.kind !== "system-default");
}

export function getProjectFileManagerApp(
  apps: readonly ProjectOpenApp[],
): ProjectOpenApp | undefined {
  return apps.find((app) => app.kind === "file-manager");
}

export function getProjectTargetName(path: string): string {
  return path.split(/[\\/]/u).at(-1) ?? path;
}

export function getProjectTargetAbsolutePath(projectRootPath: string, targetPath: string): string {
  return joinHostPath(projectRootPath, targetPath);
}

export function copyProjectTargetText(text: string): void {
  // 菜单关闭不应等待系统剪贴板，失败时保留当前文件树状态。
  void writeClipboardText(text).catch(() => undefined);
}
