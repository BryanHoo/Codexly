import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";

export function getReasoningTitle(summary: string, firstLineOnly: boolean): string {
  // 输出期间只解析首个非空行，避免每次追加正文都重建整篇语法树。没有独立标题的终态保留完整摘要。
  const markdown = firstLineOnly ? (summary.trimStart().split("\n", 1)[0] ?? "") : summary;
  if (!markdown) return "";
  return fromMarkdown(markdown)
    .children.map((block) => toString(block, { includeHtml: false }))
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}
