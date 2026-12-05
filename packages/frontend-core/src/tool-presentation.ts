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

function antigravitySubagentDetails(name: string, input: Record<string, unknown>) {
  // 旧版 ACP 记录可能只保留启动标题。新版参数有单次和批量两种形状，批量共用一条启动回执。
  if (!/^(?:(?:Run|Running) )?(?:invoke|start)_subagent\??$/u.test(name)) return;
  const batch: unknown = input["Subagents"];
  const launches = (Array.isArray(batch) ? batch : [input]).flatMap((value: unknown) => {
    const entry = record(value);
    const role = entry["Role"];
    const type = entry["TypeName"];
    const prompt = entry["Prompt"];
    const nickname =
      (typeof role === "string" && role.trim()) || (typeof type === "string" && type.trim()) || "";
    return nickname || typeof prompt === "string"
      ? [{ nickname: nickname || name, prompt: typeof prompt === "string" ? prompt : "" }]
      : [];
  });
  return {
    nickname: launches.map((launch) => launch.nickname).join("、") || name,
    prompt:
      launches.length > 1
        ? launches.map((launch) => `${launch.nickname}\n${launch.prompt}`).join("\n\n")
        : launches[0]?.prompt,
  };
}

export function getAcpTaskSubagentOperation(
  item: Pick<ToolItem, "id" | "name" | "input" | "status">,
  parentTaskId: string,
) {
  if (!item.id.startsWith("acp:tool:")) return null;
  const input = record(item.input);
  let details = antigravitySubagentDetails(item.name, input);
  if (!details) {
    // OpenCode 2.x 的 subagent 用 agent 指定角色，旧版 OpenCode 和 CodeFree O 使用 subagent_type。
    const kind =
      item.name === "subagent"
        ? (input["agent"] ?? input["subagent_type"])
        : input["subagent_type"];
    const prompt = input["prompt"];
    const description = input["description"];
    // CodeFree O 的展示标题可能随工具更新变化，使用原生委派参数识别历史和实时条目。
    if (typeof kind !== "string" || !kind.trim() || typeof prompt !== "string") return null;
    details = {
      nickname: typeof description === "string" && description.trim() ? description.trim() : kind,
      prompt,
    };
  }
  return {
    name: "agent/spawn" as const,
    ...(details.prompt === undefined ? {} : { prompt: details.prompt }),
    agents: [
      {
        taskId: item.id,
        nickname: details.nickname,
        status: item.status,
        // 工具条目属于父任务，弹窗复用该条目的实时更新和原始输出。
        embedded: { parentTaskId, itemId: item.id },
      },
    ],
  };
}

export function getEmbeddedSubagentTurn(value: unknown): AgentTurn | undefined {
  const item = value as AgentItem | undefined;
  if (item?.type !== "tool" || !getEmbeddedSubagentReference(item)) return undefined;
  const turn = record(record(item.output)["turn"]);
  return typeof turn["id"] === "string" && Array.isArray(turn["items"])
    ? (turn as AgentTurn)
    : undefined;
}
