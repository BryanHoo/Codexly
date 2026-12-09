import * as acp from "@agentclientprotocol/sdk/unstable";
import type { CodefreeServer } from "./codefree-server.js";

type Client = acp.AgentRequestContext<acp.PromptRequest>["client"];
export interface CodefreeQuestion {
  header: string;
  question: string;
  options: { label: string; description: string }[];
  multiple?: boolean;
  custom?: boolean;
}
/** 原生选项保留标签和说明，自定义答案与选项分开传输，最终按题目顺序回传。 */
export async function answerCodefreeQuestion(
  server: CodefreeServer,
  cwd: string,
  client: Client,
  sessionId: string,
  id: string,
  questions: CodefreeQuestion[],
  signal: AbortSignal,
) {
  const properties: NonNullable<acp.ElicitationSchema["properties"]> = {};
  const required: string[] = [];
  for (const [i, q] of questions.entries()) {
    const key = "question_" + String(i);
    const options = q.options.map(({ label, description }) => ({
      const: label,
      title: label,
      description,
    }));
    const common = {
      title: q.question || q.header,
      ...(q.header && q.header !== q.question ? { description: q.header } : {}),
    };
    if (options.length === 0) {
      properties[key] = { ...common, type: "string", minLength: 1 };
      required.push(key);
      continue;
    }
    properties[key] = q.multiple
      ? { ...common, type: "array", items: { type: "string", anyOf: options } }
      : { ...common, type: "string", oneOf: options };
    // 配对的自由回答与选项在同一道题显示，允许只填写自由回答。
    if (q.custom === false) required.push(key);
    else properties[key + "_note"] = { type: "string", maxLength: 4000 };
  }
  const result = await client.request(
    acp.methods.client.elicitation.create,
    {
      sessionId,
      mode: "form",
      message: questions.map((q) => q.question).join("\n"),
      requestedSchema: { type: "object", properties, required },
    },
    { cancellationSignal: signal, stopWaitingOnCancel: true },
  );
  const content = result.action === "accept" ? result.content : undefined;
  const path = "/question/" + encodeURIComponent(id);
  if (!content) {
    await server.json(path + "/reject", cwd, {}, signal);
    return;
  }
  const fields = content as Readonly<Record<string, unknown>>;
  const answers = questions.map((q, i) => {
    const key = "question_" + String(i);
    const value = fields[key];
    const note = fields[key + "_note"];
    const selected = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : typeof value === "string"
        ? q.multiple && q.options.length === 0
          ? value.split(/\r?\n/)
          : [value]
        : [];
    if (q.custom === false || typeof note !== "string" || !note.trim()) return selected;
    return q.multiple ? [...new Set([...selected, note.trim()])] : [note.trim()];
  });
  await server.json(path + "/reply", cwd, { answers }, signal);
}
