import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentTurn } from "@codexly/protocol";
import { AcpHistory } from "./history.js";
import { AcpReplay } from "./replay.js";
import { routeAcpUpdate } from "./provider-session-events.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lVUAAAAASUVORK5CYII=",
  "base64",
);

async function historyFixture() {
  const directory = await mkdtemp(join(tmpdir(), "codex-replay-image-"));
  roots.push(directory);
  return new AcpHistory(directory);
}

it("Codex 回放在正文预算前还原内嵌图片并保留前后的文字", async () => {
  const history = await historyFixture();
  const replay = new AcpReplay(history, "task");
  await routeAcpUpdate(
    {
      sessionId: "session",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "native-user",
        content: {
          type: "text",
          text: `图片前[@image](data:image/png;base64,${png.toString("base64")})图片后`,
        },
      },
    },
    true,
    new Map(),
    new Map([["session", replay]]),
    new Map(),
    () => undefined,
  );
  await replay.complete();
  const cursor = await history.currentCursor("task");
  if (!cursor) throw new Error("缺少回放代际");
  const { task, generation } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
    task: string;
    generation: string;
  };
  // 直接检查落盘记录，防止读取旧记录的修复逻辑掩盖回放入口的退化。
  const saved = await readFile(join(history.directory, task, generation + ".jsonl"), "utf8");
  expect(saved).not.toContain("[@image]");
  expect(saved).not.toContain("回答续文");
  const message = (await history.read("task")).turns[0]?.items[0];
  expect(message).toMatchObject({
    role: "user",
    text: "图片前图片后",
    attachments: [{ kind: "image", mediaType: "image/png" }],
  });
});

it("读取已有分页时用续文重组图片，保留回合 ID 和附件正文", async () => {
  const history = await historyFixture();
  const image = Buffer.concat([png, Buffer.alloc(580 * 1024)]);
  const text = `文字[@image](data:image/png;base64,${image.toString("base64")})末尾`;
  const overflow = text.slice(87_381).match(/[\s\S]{1,262144}/gu) ?? [];
  const storage = history.cache.content("task");
  const attachments = await storage.prepare("task", {
    text: "",
    files: [],
    images: [],
    skills: [],
    textAttachments: overflow.map((text, index) => ({
      name: `回答续文-${String(index + 1)}.txt`,
      text,
    })),
  });
  const turn: AgentTurn = {
    id: "acp:history:legacy-image",
    startedAt: null,
    completedAt: null,
    status: "completed",
    error: null,
    items: [
      { id: "user-item", type: "message", role: "user", text: text.slice(0, 87_381), attachments },
    ],
  };
  await history.replace("task", [turn]);
  const reader = new AcpHistory(history.directory);
  const repaired = (await reader.read("task")).turns[0];
  expect(repaired).toMatchObject({
    id: turn.id,
    items: [{ id: "user-item", text: "文字末尾", attachments: [{ kind: "image" }] }],
  });
  const item = repaired?.items[0];
  const attachment = item?.type === "message" ? item.attachments?.[0] : undefined;
  expect(attachment && (await storage.read("task", attachment.id))?.content).toEqual(image);
});
