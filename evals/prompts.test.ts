import { expect, test } from "vitest";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import preferences from "../packages/protocol/src/application-preferences-sql.json" with { type: "json" };
import { compiledAcpHost } from "../src/rust-web-server.js";

import { cases } from "./cases.js";

const model = process.env["CODEXLY_EVAL_MODEL"]?.trim();

// 通过两端实际使用的宿主组装提示词、解析模型输出。隔离目录只登记评测 Agent。
async function generate(root: string, scenario: (typeof cases)[number]) {
  const engine = "acp-eval";
  const dir = join(root, "agents");
  await mkdir(dir);
  const script = fileURLToPath(new URL("../tests/fixtures/fake-acp-agent.mjs", import.meta.url));
  await writeFile(
    join(dir, engine + ".json"),
    JSON.stringify({
      engine,
      name: "Eval",
      command: process.execPath,
      args: [script, engine, scenario.fixture],
      enabled: true,
      env: { CODEXLY_FIXTURE_CONTROL: root, CODEXLY_EVAL_MODEL: model },
    }),
  );
  const host = spawn(compiledAcpHost(), [root, root], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 127_000,
  });
  const closed = once(host, "close");
  try {
    host.stdin.write(
      JSON.stringify({
        id: 1,
        method: "application.generate",
        scope: {
          id: "temporary",
          kind: "temporary",
          rootPath: root,
          runtimeWorkspaceRoots: [root],
        },
        params: {
          preferences: {
            ...preferences.defaults,
            defaultAgent: engine,
            promptOptimizationEnabled: true,
          },
          request: scenario.request,
        },
      }) + "\n",
    );
    for await (const line of createInterface({ input: host.stdout })) {
      const frame = JSON.parse(line) as {
        catalogId?: number;
        operation?: string;
        result?: string;
        error?: string;
      };
      if (frame.catalogId !== undefined) {
        expect(frame.operation).toBe("acp.session.background");
        host.stdin.write(JSON.stringify({ catalogId: frame.catalogId, result: null }) + "\n");
        continue;
      }
      if (typeof frame.result !== "string") throw new Error(frame.error ?? "生成结果缺失");
      return frame.result;
    }
    throw new Error("评测宿主意外退出");
  } finally {
    host.stdin.end();
    await closed;
  }
}

for (const scenario of cases) {
  test(scenario.id, { timeout: 130_000 }, async ({ task, onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "codexly-eval-"));
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const result = await generate(root, scenario);
    const { prompt, output } = JSON.parse(await readFile(join(root, "sample.json"), "utf8")) as {
      prompt: string;
      output: string;
    };
    for (const fragment of scenario.promptIncludes) {
      if (typeof fragment === "string") expect(prompt).toContain(fragment);
      else expect(prompt).toMatch(fragment);
    }
    if (model) {
      const sample = { id: scenario.id, model, output };
      Object.assign(task.meta, sample);
      console.info(JSON.stringify(sample));
    }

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
