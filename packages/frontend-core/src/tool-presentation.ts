import type { AgentItem, AgentTurn } from "@codexly/protocol";
import { formatDisplayPath } from "./display-path.js";

export type EmbeddedSubagentReference = Readonly<{ parentTaskId: string; itemId: string }>;
type ToolItem = Extract<AgentItem, { type: "tool" }>;
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 只读取小型标量参数生成标题，避免序列化工具输出或扫描文件正文。 */
export function getToolTitle(item: ToolItem): string {
  const input = record(item.input);
  const scalar = (key: string) =>
    typeof input[key] === "string" ? input[key].slice(0, 240).replace(/\s+/gu, " ").trim() : "";
  // Antigravity 用整条命令作为标题，简短说明放在参数中，完整命令仍可在详情查看。
  if (item.name === input["CommandLine"]) {
    const summary = scalar("toolSummary");
    if (summary) return summary;
  }
  const pathScalar = (key: string) => formatDisplayPath(scalar(key));
  const command = scalar("command");
  const file = pathScalar("filePath");
  // CodeFree O 原生标题通常已使用命令或相对路径，详情仍保留完整原始参数。
  const title = item.name.slice(0, 250);
  if (
    item.name === input["command"] ||
    (file && (file === item.name || file.replaceAll("\\", "/").endsWith("/" + item.name)))
  )
    return title;
  const detail =
    scalar("description") ||
    (item.name === "Grep"
      ? [scalar("pattern"), pathScalar("path")].filter(Boolean).join(" · ")
      : "") ||
    pathScalar("file_path") ||
    file ||
    pathScalar("notebook_path") ||
    command ||
    scalar("pattern") ||
    scalar("query") ||
    scalar("url") ||
    pathScalar("path") ||
    scalar("skill");
  return detail && detail !== item.name ? `${item.name} · ${detail}`.slice(0, 250) : title;
}

export function getEmbeddedSubagentReference(
  item: ToolItem,
): EmbeddedSubagentReference | undefined {
  const output = record(item.output);
  return item.name === "agent/spawn" &&
    typeof output["parentTaskId"] === "string" &&
    Array.isArray(record(output["turn"])["items"])
    ? { parentTaskId: output["parentTaskId"], itemId: item.id }
    : undefined;
}

export function getEmbeddedSubagentTurn(value: unknown): AgentTurn | undefined {
  const item = value as AgentItem | undefined;
  if (item?.type !== "tool" || !getEmbeddedSubagentReference(item)) return undefined;
  const turn = record(record(item.output)["turn"]);
  return typeof turn["id"] === "string" && Array.isArray(turn["items"])
    ? (turn as AgentTurn)
    : undefined;
}
