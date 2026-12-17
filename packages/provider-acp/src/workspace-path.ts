import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

// 历史目录可能已删除或离线。解析失败时不能把两个未知目录判为相同。
export async function workspaceRealpath(path: string) {
  if (!isAbsolute(path)) return undefined;
  return realpath(path).catch(() => undefined);
}

export async function sameWorkspace(left: string, right: string) {
  if (left === right) return true;
  const a = await workspaceRealpath(left);
  return a !== undefined && a === (await workspaceRealpath(right));
}
