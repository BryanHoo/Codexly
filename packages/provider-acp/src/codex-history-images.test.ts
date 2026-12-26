import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentTurn } from "@codexly/protocol";
import { AcpHistory } from "./history.js";
import { codexHistoryImageBlocks } from "./codex-history-images.js";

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

it("还原内嵌图片并保留前后的文字", () => {
  const data = png.toString("base64");
  expect(codexHistoryImageBlocks(`图片前[@image](data:image/png;base64,${data})图片后`)).toEqual([
    { type: "text", text: "图片前" },
    { type: "image", data, mimeType: "image/png" },
    { type: "text", text: "图片后" },
  ]);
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
