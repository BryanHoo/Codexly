import { resolve } from "node:path";
import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import { acpFilePatch } from "../../provider-acp/src/file-changes.js";

export interface CodefreeFileState {
  status: string;
  input?: Record<string, unknown>;
  metadata?: {
    filediff?: { file: string; before?: string | null; after?: string; patch?: string };
    filepath?: string;
    exists?: boolean;
  };
}

export function codefreeFileChange(
  tool: string,
  state: CodefreeFileState,
  cwd: string,
): ToolCallContent | undefined {
  if (state.status !== "completed") return;
  const metadata = state.metadata;
  const diff = metadata?.filediff;
  if (diff && typeof diff.file === "string" && diff.file) {
    const path = resolve(cwd, diff.file);
    // 新版原生工具直接提供 Unified Diff，跳过 Index 前导段并保留原始 hunk 行号。
    if (typeof diff.patch === "string") {
      const start = diff.patch.search(/^--- /mu);
      if (start >= 0) return acpFilePatch(path, diff.patch.slice(start));
    }
    if (typeof diff.after === "string")
      return { type: "diff", path, oldText: diff.before ?? null, newText: diff.after };
  }
  // write 明确报告文件原先不存在时，输入正文可直接作为新增内容。
  const input = state.input?.["content"];
  if (
    tool === "write" &&
    metadata?.exists === false &&
    typeof metadata.filepath === "string" &&
    metadata.filepath &&
    typeof input === "string"
  ) {
    return { type: "diff", path: resolve(cwd, metadata.filepath), newText: input };
  }
}
