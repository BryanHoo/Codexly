import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { it, expect } from "vitest";
import { createAcpPrompt } from "./turn-input.js";
import sharp from "sharp";
import { promptPart } from "../../codefree-o-acp/src/codefree-prompt-part.js";
const empty = { text: "正文", files: [], images: [], skills: [], textAttachments: [] };
it("文件使用持久副本的 ACP 资源链接，上传临时文件删除后仍可读取", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-input-"));
  try {
    const source = join(root, "source.txt");
    await writeFile(source, "中文内容");
    const prompt = await createAcpPrompt(
      { ...empty, files: [{ path: source, name: "文件.txt", mediaType: "text/plain" }] },
      {},
      join(root, "saved"),
    );
    await rm(source);
    const file = prompt.find((c) => c.type === "resource_link");
    if (file?.type !== "resource_link" || typeof file.uri !== "string") throw new Error("缺少链接");
    expect(await readFile(fileURLToPath(file.uri), "utf8")).toBe("中文内容");
    expect(file.name).toBe("文件.txt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("图片需协商能力，支持后发送标准 base64 image", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-image-"));
  try {
    const source = join(root, "a.png");
    await writeFile(source, Buffer.from([1, 2, 3]));
    const input = {
      ...empty,
      images: [{ path: source, mediaType: "image/png" as const, detail: "auto" as const }],
    };
    await expect(createAcpPrompt(input, {}, join(root, "saved"))).rejects.toThrow("图片");
    expect(await createAcpPrompt(input, { image: true }, join(root, "saved"))).toEqual([
      { type: "text", text: "正文" },
      { type: "image", mimeType: "image/png", data: "AQID" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("多图编码超过 ACP 单帧时保留原图和顺序，未提交时回收副本", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-images-"));
  try {
    const saved = join(root, "saved");
    const images = [4.2, 4.2, 5.6, 5.6, 5.6, 4.1].map((mb, i) => ({
      path: join(root, `${String(i)}.png`),
      size: Math.round(mb * 1024 * 1024),
      mediaType: "image/png" as const,
      detail: "auto" as const,
    }));
    for (const [i, image] of images.entries()) {
      const png = await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: i * 40, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();
      const data = Buffer.alloc(image.size, i);
      png.copy(data);
      await writeFile(image.path, data);
    }
    let rollback: (() => Promise<void>) | undefined;
    const prompt = await createAcpPrompt(
      { ...empty, images },
      { image: true },
      saved,
      (cleanup) => {
        rollback = cleanup;
      },
    );
    expect(Buffer.byteLength(JSON.stringify(prompt))).toBeLessThanOrEqual(
      32 * 1024 * 1024 - 512 * 1024,
    );
    const visuals = prompt.filter((block) => block.type === "image");
    expect(visuals).toHaveLength(images.length);
    expect(prompt[0]).toEqual({ type: "text", text: empty.text });
    expect(prompt[1]?.type).toBe("image");
    for (const [i, image] of images.entries()) {
      const block = visuals[i];
      if (!block) throw new Error("缺少图片");
      const data = Buffer.from(block.data, "base64");
      expect((await sharp(data).raw().toBuffer())[0]).toBe(i * 40);
      const original = await readFile(image.path);
      await rm(image.path);
      const link = prompt.find(
        (item) => item.type === "resource_link" && item.name === `image-${String(i + 1)}.png`,
      );
      const full = link?.type === "resource_link" ? await readFile(fileURLToPath(link.uri)) : data;
      expect(full.equals(original)).toBe(true);
    }
    await rollback?.();
    expect(await readdir(saved)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("资源链接不绕过原图总量限制，超限不写入副本", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-image-limit-"));
  try {
    const saved = join(root, "saved");
    const path = join(root, "large.png");
    await writeFile(path, Buffer.alloc(10 * 1024 * 1024));
    const image = { path, mediaType: "image/png", detail: "auto" } as const;
    const images = Array.from({ length: 26 }, () => image);
    await expect(createAcpPrompt({ ...empty, images }, { image: true }, saved)).rejects.toThrow(
      "图片总大小超过预算",
    );
    await expect(stat(saved)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("原生文件通道复用同一原图，保留两个图片位置且不内联", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-native-"));
  try {
    const saved = join(root, "saved");
    const path = join(root, "image.png");
    await writeFile(path, "original");
    const image = { path, mediaType: "image/png", detail: "auto" } as const;
    const prompt = await createAcpPrompt(
      { ...empty, text: "", images: [image, image] },
      { image: true },
      saved,
      undefined,
      true,
    );
    const parts = prompt.map(promptPart);
    expect(parts).toHaveLength(2);
    expect(await readdir(saved)).toHaveLength(1);
    for (const part of parts) {
      expect(part).toMatchObject({ type: "file", mime: "image/png" });
      expect(part.url).toMatch(/^file:/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("文本附件保留名称和正文，空输入不提交", async () => {
  expect(
    await createAcpPrompt(
      { ...empty, textAttachments: [{ name: "日志", text: "原始\n内容" }] },
      {},
      "/unused",
    ),
  ).toEqual([
    { type: "text", text: "正文" },
    { type: "text", text: "日志\n原始\n内容" },
  ]);
  await expect(createAcpPrompt({ ...empty, text: "" }, {}, "/unused")).rejects.toThrow("为空");
});
it("目录单独发送时引用原始目录，不创建附件副本", async () => {
  const root = await mkdtemp(join(tmpdir(), "acp-folder-"));
  try {
    const path = join(root, "资料 #1");
    await mkdir(path);
    const saved = join(root, "saved");
    const prompt = await createAcpPrompt(
      { ...empty, text: "", directories: [{ path, name: "资料 #1" }] },
      {},
      saved,
    );
    expect(prompt).toEqual([
      { type: "resource_link", name: "资料 #1", uri: pathToFileURL(path + sep).href },
    ]);
    await expect(stat(saved)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
