import { expect, test } from "vitest";

import { applicationPreferencesFromLegacy, generateApplicationText } from "@codexly/core";

import { cases } from "./cases.js";

const model = process.env["CODEXLY_EVAL_MODEL"]?.trim();

async function generateLocally(
  model: string,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  // Ollama 只接收合成素材和生产 Prompt。保持自由输出，才能测出模型是否遵守 JSON 约定。
  const result = await fetch("http://127.0.0.1:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      options: { temperature: 0 },
    }),
    signal,
  });
  if (!result.ok) throw new Error(`Ollama ${model} 返回 HTTP ${String(result.status)}`);
  const body = (await result.json()) as {
    message?: { content?: unknown; tool_calls?: unknown[] };
  };
  if (typeof body.message?.content !== "string" || body.message.tool_calls?.length)
    throw new Error("本地模型必须返回文本且不能调用工具");
  return body.message.content;
}

for (const scenario of cases) {
  test(scenario.id, { timeout: 130_000 }, async ({ task }) => {
    let output = "";
    const result = await generateApplicationText(
      { ...applicationPreferencesFromLegacy(undefined), promptOptimizationEnabled: true },
      "/workspace",
      scenario.request,
      new AbortController().signal,
      async (_engine, _cwd, prompt, _defaultModel, signal) => {
        for (const fragment of scenario.promptIncludes) {
          if (typeof fragment === "string") expect(prompt).toContain(fragment);
          else expect(prompt).toMatch(fragment);
        }
        for (const fragment of scenario.promptExcludes ?? [])
          expect(prompt).not.toContain(fragment);
        output = model ? await generateLocally(model, prompt, signal) : scenario.fixture;
        if (model) {
          const sample = { id: scenario.id, model, output };
          Object.assign(task.meta, sample);
          console.info(JSON.stringify(sample));
        }
        return output;
      },
    );

    // 生产解析会修整标题。额外检查原始输出才能检出超长、多行或带包裹符号的回答。
    const key = scenario.request.purpose === "title" ? "title" : "message";
    const fields = JSON.parse(output) as Record<string, string>;
    expect(Object.keys(fields)).toEqual([key]);
    if (scenario.request.purpose === "title") {
      const title = fields[key] ?? "";
      expect(title).toMatch(/^[^"'“”`\r\n]+$/u);
      expect(Array.from(title)).toHaveLength(Array.from(result).length);
      expect(Array.from(title).length).toBeLessThanOrEqual(36);
    } else if (scenario.request.purpose === "commit") {
      const [subject = "", ...body] = result.split(/\r?\n/u);
      expect(Array.from(subject).length).toBeLessThanOrEqual(72);
      const bullets = body.filter(Boolean);
      expect(bullets.length).toBeLessThanOrEqual(3);
      for (const bullet of bullets) expect(bullet).toMatch(/^- \S/u);
    }
    for (const expected of scenario.expected) expect(result).toMatch(expected);
    for (const forbidden of scenario.forbidden ?? []) expect(result).not.toMatch(forbidden);
  });
}
