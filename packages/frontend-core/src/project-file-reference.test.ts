import { describe, expect, it, vi } from "vitest";
import {
  resolveChatFilePath,
  classifyMessageAttachment,
  classifyProjectFileReference,
} from "./project-file-reference.js";

it("优先打开根目录的精确文件，仅在目标唯一时展开缩写", async () => {
  const entry = (path: string) => ({ path, name: "index.vue", rootId: "root", rootPath: "/work" });
  const search = vi.fn().mockResolvedValue({
    data: [entry("src/library/index.vue"), entry("other/index.vue")],
  });
  await expect(resolveChatFilePath("library/index.vue", "/work", search)).resolves.toBe(
    "src/library/index.vue",
  );
  await expect(resolveChatFilePath("index.vue", "/work", search)).resolves.toBe("index.vue");
  await expect(
    resolveChatFilePath("index.vue", "/work", search, () => [
      { type: "tool", input: { filePath: "/work/src/library/index.vue" } },
    ]),
  ).resolves.toBe("src/library/index.vue");
  search.mockResolvedValueOnce({ data: [entry("src/library/index.vue"), entry("index.vue")] });
  await expect(resolveChatFilePath("index.vue", "/work", search)).resolves.toBe("index.vue");
  expect(search).toHaveBeenCalledTimes(4);
});

describe("classifyProjectFileReference", () => {
  it.each(["images/result.png", "/workspace/project/design.JPG", "C:\\project\\screen.webp"])(
    "classifies %s as an image preview",
    (path) => {
      expect(classifyProjectFileReference(path)).toBe("image");
    },
  );

  it.each([
    "report.doc",
    "report.docx",
    "slides.ppt",
    "slides.pptx",
    "table.xls",
    "table.xlsx",
    "archive.zip",
  ])("classifies %s for the system default application", (path) => {
    expect(classifyProjectFileReference(path)).toBe("system");
  });

  it.each(["src/main.ts", "docs/guide.md", "data/config.json", "notes.txt"])(
    "classifies %s as a source preview",
    (path) => {
      expect(classifyProjectFileReference(path)).toBe("source");
    },
  );
});

describe("classifyMessageAttachment", () => {
  const attachment = {
    id: "attachment-1",
    mediaType: "application/octet-stream",
    size: 1024,
  } as const;

  it("previews image, text, and source file attachments", () => {
    expect(
      classifyMessageAttachment({
        ...attachment,
        kind: "image",
        mediaType: "image/png",
        name: "layout.png",
      }),
    ).toBe("image");
    expect(
      classifyMessageAttachment({
        ...attachment,
        kind: "text",
        mediaType: "text/plain",
        name: "notes.txt",
      }),
    ).toBe("source");
    expect(classifyMessageAttachment({ ...attachment, kind: "file", name: "main.ts" })).toBe(
      "source",
    );
  });

  it("opens unsupported file attachments with the system application", () => {
    expect(
      classifyMessageAttachment({
        ...attachment,
        kind: "file",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        name: "report.docx",
      }),
    ).toBe("system");
  });

  it.each(["recording.webm", "music.m4a", "data.bin"])("opens large %s directly", (name) => {
    expect(
      classifyMessageAttachment({ ...attachment, kind: "file", name, size: 80 * 1024 * 1024 }),
    ).toBe("system");
  });

  it("keeps large source files available for paged preview", () => {
    expect(
      classifyMessageAttachment({
        ...attachment,
        kind: "file",
        name: "large.log",
        size: 1024 * 1024 + 1,
      }),
    ).toBe("source");
  });
});

describe("PDF previews", () => {
  it.each(["report.pdf", "/tmp/generated.PDF", "C:\\reports\\报告.pdf"])("previews %s", (path) => {
    expect(classifyProjectFileReference(path)).toBe("pdf");
  });
  it("previews large PDF attachments by MIME type or extension", () => {
    for (const [name, mediaType] of [
      ["report.PDF", "application/octet-stream"],
      ["report", "application/pdf"],
    ] as const) {
      expect(
        classifyMessageAttachment({
          id: "pdf",
          kind: "file",
          name,
          mediaType,
          size: 8 * 1024 * 1024,
        }),
      ).toBe("pdf");
    }
  });
});
