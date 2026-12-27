type PatchKind = "create" | "delete" | "update";

const properHunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
const fragmentHunk = /^@@(?: (?![-+@])([^\r\n]+))?\r?$/u;
const noNewlineMarker = /^\\ No newline at end of file\r?$/u;
const legacyAcpEmptyBefore = /^--- ([^\r\n]+)\n\+\+\+ \1\n@@ -1,0 \+1,(\d+) @@\n\n(?=\+)/u;

export const INLINE_PATCH_LINES = 200;

/** 只裁剪已规范化的行内预览。完整审阅、复制和统计仍使用原始补丁。 */
export function limitInlinePatch(patch: string): string {
  let shown = 0;
  let oldLines = 0;
  let newLines = 0;
  let header = "";
  let start = 0;
  let firstHunk = true;
  let changed = false;
  // 不拆分整份大补丁。达到预算后只需修正当前块的行数，前面所有块原样保留。
  for (const match of patch.matchAll(/[^\n]+/gu)) {
    const line = match[0];
    if (line.startsWith("@@ ")) {
      if (!properHunk.test(line)) return patch;
      firstHunk = header === "";
      header = line;
      start = match.index;
      oldLines = newLines = 0;
      changed = false;
      continue;
    }
    if (!header || noNewlineMarker.test(line)) continue;
    // 去掉开头的补丁标记和可选的回车后，超长代码行直接留给完整视图。
    const length = line.length - (line.endsWith("\r") ? 2 : 1);
    if (shown === INLINE_PATCH_LINES || length > 4_000) {
      if (!changed) return firstHunk ? "" : patch.slice(0, start);
      const body = start + header.length + 1;
      const adjusted = header.replace(
        properHunk,
        `@@ -$1,${String(oldLines)} +$2,${String(newLines)} @@`,
      );
      return patch.slice(0, start) + adjusted + "\n" + patch.slice(body, match.index);
    }
    if (!/^[+ -]/u.test(line)) return patch;
    if (!line.startsWith("+")) oldLines++;
    if (!line.startsWith("-")) newLines++;
    if (!line.startsWith(" ")) changed = true;
    shown++;
  }
  return patch;
}

function normalizeFragment(lines: readonly string[]): string {
  const patch: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let context = "";
  let body: string[] = [];
  let oldCount = 0;
  let newCount = 0;

  function flushHunk() {
    if (oldCount + newCount === 0) return;
    // 流式片段没有原文件行号，按片段顺序生成局部行号以供预览。
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine;
    const newStart = newCount === 0 ? newLine - 1 : newLine;
    patch.push(
      `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@${context}`,
      body.join("\n"),
    );
    oldLine += oldCount;
    newLine += newCount;
    oldCount = 0;
    newCount = 0;
    body = [];
  }

  for (const line of lines) {
    const marker = fragmentHunk.exec(line);
    if (marker !== null) {
      flushHunk();
      context = marker[1] === undefined ? "" : ` ${marker[1]}`;
    } else if (line !== "*** End of File" && line !== "*** End of File\r") {
      if (noNewlineMarker.test(line)) {
        body.push(line);
        continue;
      }
      if (!line.startsWith("+")) oldCount += 1;
      if (!line.startsWith("-")) newCount += 1;
      body.push(/^[+\- ]/u.test(line) ? line : ` ${line}`);
    }
  }
  flushHunk();
  return patch.join("\n");
}

export function normalizeFileChangePatch({
  diff,
  kind,
  path,
}: Readonly<{ diff: string; kind: PatchKind; path: string }>): string {
  if (diff.length === 0 || /^(?:Binary files .* differ|GIT binary patch)\r?$/mu.test(diff)) {
    return diff;
  }

  if (kind !== "delete") {
    // 旧 ACP 生成器处理新建文件或修改空文件时，在首个新增行前留下无前缀空行。
    // 只修复这一种历史格式，保留实际新增的「+」空行和正文。
    const before = kind === "create" ? "/dev/null" : "$1";
    const repaired = diff.replace(
      legacyAcpEmptyBefore,
      `--- ${before}\n+++ $1\n@@ -0,0 +1,$2 @@\n`,
    );
    if (repaired !== diff) return repaired;
  }

  const firstHunkIndex = diff.search(/^@@(?: |\r?$)/mu);
  const header = firstHunkIndex === -1 ? diff : diff.slice(0, firstHunkIndex);
  // 文件头必须相邻且出现在 hunk 前，正文中的 ---/+++ 仍然属于代码。
  const hasHeaders = /^--- [^\n]+\n\+\+\+ [^\n]+/mu.test(header);
  if (hasHeaders && (firstHunkIndex === -1 || properHunk.test(diff.slice(firstHunkIndex)))) {
    // ACP 的 Codex 适配器用绝对路径生成 diff --git，Pierre 只接受 a/、b/ 前缀。
    // 单文件正文已有完整 Unified Diff 文件头，直接从该处解析也兼容已保存的历史。
    if (
      diff.startsWith("diff --git ") &&
      !/^diff --git (?:a\/[^\n]+|"a\/[^\n]+") (?:b\/[^\n]+|"b\/[^\n]+")\r?$/mu.test(header)
    ) {
      return diff.slice(diff.search(/^--- /mu));
    }
    return diff;
  }
  if (firstHunkIndex === -1 && diff.startsWith("diff --git ")) return diff;

  const normalizedPath = path
    .replace(/^[/\\]+/u, "")
    .replaceAll("\\", "/")
    .replace(/[\r\n\t]/gu, "_");
  const before = kind === "create" ? "/dev/null" : `a/${normalizedPath}`;
  const after = kind === "delete" ? "/dev/null" : `b/${normalizedPath}`;
  const fileHeaders = `--- ${before}\n+++ ${after}\n`;
  const body = firstHunkIndex === -1 ? diff : diff.slice(firstHunkIndex);
  if (properHunk.test(body)) return fileHeaders + body;

  // 完整 Unified Diff 交给渲染器验证；仅补齐已知的逐行和 apply_patch 预览格式。
  if (firstHunkIndex !== -1 && !fragmentHunk.test(body.split("\n", 1)[0] ?? "")) return diff;
  if (!/^[+-]/mu.test(body)) return diff;
  const lines = body.split("\n");
  // 只去掉末尾换行产生的空数组项，保留 hunk 中的空白上下文和尾部空格。
  if (body.endsWith("\n")) lines.pop();
  return (hasHeaders ? header : fileHeaders) + normalizeFragment(lines);
}
