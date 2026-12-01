import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { AgentItem } from "@codexly/protocol";
type Change = Extract<AgentItem, { type: "file_change" }>["changes"][number];
const MAX_PATCH_BYTES = 64 * 1024;
const PATCH_PATH_META = "codexly.dev/filePatchPath";
type TextDiff = Extract<ToolCallContent, { type: "diff" }>;

/** 原生适配器已有统一补丁时，随 ACP 工具内容传递，回放与实时投影使用同一入口。 */
export function acpFilePatch(path: string, patch: string): ToolCallContent {
  return {
    type: "content",
    content: { type: "text", text: patch },
    _meta: { [PATCH_PATH_META]: path },
  };
}

function appendHunkLines(patch: string[], text: string, prefix: "+" | "-"): number {
  if (!text) return 0;
  const lines = text.split("\n");
  const hasFinalNewline = text.endsWith("\n");
  // split 的末尾空元素只代表换行符，正文中的空行仍需携带增删前缀。
  if (hasFinalNewline) lines.pop();
  for (const line of lines) patch.push(prefix + line);
  if (!hasFinalNewline) patch.push("\\ No newline at end of file");
  return lines.length;
}

function textPatch(block: TextDiff, budget: number): string {
  const { path, newText } = block;
  const oldText = block.oldText ?? "";
  if (oldText === newText || budget <= 0) return "";

  // AGY 等 Agent 发送整份文件。先跳过相同的首尾完整行，按实际补丁大小分配预算。
  let start = 0;
  let precedingLines = 0;
  const length = Math.min(oldText.length, newText.length);
  for (let index = 0; index < length && oldText[index] === newText[index]; index++) {
    if (oldText[index] === "\n") {
      start = index + 1;
      precedingLines++;
    }
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  for (let offset = 1; offset <= length - start; offset++) {
    const oldIndex = oldText.length - offset;
    const newIndex = newText.length - offset;
    if (oldText[oldIndex] !== newText[newIndex]) break;
    if (
      (oldIndex === start || oldText[oldIndex - 1] === "\n") &&
      (newIndex === start || newText[newIndex - 1] === "\n")
    ) {
      oldEnd = oldIndex;
      newEnd = newIndex;
    }
  }
  if (oldEnd + newEnd - 2 * start > budget) return "";

  const patch: string[] = [];
  const removals = appendHunkLines(patch, oldText.slice(start, oldEnd), "-");
  const additions = appendHunkLines(patch, newText.slice(start, newEnd), "+");
  const before = block.oldText == null ? "/dev/null" : path;
  // Unified Diff 的零行范围指向变更前一行，文件开头的空侧从 0 起算。
  const oldRange = `${String(precedingLines + Number(removals > 0))},${String(removals)}`;
  const newRange = `${String(precedingLines + Number(additions > 0))},${String(additions)}`;
  return `--- ${before}\n+++ ${path}\n@@ -${oldRange} +${newRange} @@\n${patch.join("\n")}\n`;
}

/** v1 Diff 提供修改前后正文。空 newText 可能是清空文件，不能推断为删除。 */
export function projectAcpFileChanges(content: ToolCallContent[] | null, budget: number): Change[] {
  const changes = new Map<string, Change>();
  for (const block of content ?? []) {
    const path = block.type === "diff" ? block.path : block._meta?.[PATCH_PATH_META];
    if (typeof path !== "string" || !path || path.length > 4096) continue;
    if (!changes.has(path) && changes.size >= 128) continue;
    const limit = Math.min(budget, MAX_PATCH_BYTES);
    const candidate =
      block.type === "diff"
        ? textPatch(block, limit)
        : block.type === "content" && block.content.type === "text"
          ? block.content.text
          : "";
    const kind = block.type === "diff" && block.oldText == null ? "create" : "update";
    const bytes = candidate.length > limit ? Infinity : Buffer.byteLength(candidate);
    const diff = bytes <= limit ? candidate : "";
    budget -= diff ? bytes : 0;
    changes.set(path, { path, diff, kind });
  }
  return [...changes.values()];
}
