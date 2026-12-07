import { Buffer } from "node:buffer";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createCodexlyServer } from "./app.js";
import {
  projectRootPath,
  encodedProjectRootPath,
  closeCallbacks,
  createProvider,
  createServerOptions,
} from "./app-all.test-support.js";

describe("server project files", () => {
  it("downloads a verified project file as a browser attachment", async () => {
    const { provider } = createProvider();
    const readProjectFileDownload = vi.fn(() =>
      Promise.resolve({
        content: Readable.from(Buffer.from("downloaded")),
        name: "报告.txt",
      }),
    );
    const app = await createCodexlyServer(
      createServerOptions(provider, { readProjectFileDownload }),
    );
    closeCallbacks.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/download?path=docs%2Freport.txt&rootPath=${encodedProjectRootPath}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["content-disposition"]).toContain(
      "filename*=UTF-8''%E6%8A%A5%E5%91%8A.txt",
    );
    expect(response.rawPayload).toEqual(Buffer.from("downloaded"));
    expect(readProjectFileDownload).toHaveBeenCalledWith(projectRootPath, "docs/report.txt");
  });

  it("downloads an absolute generated file through the public temporary route", async () => {
    const { provider } = createProvider();
    const readProjectFileDownload = vi.fn(() =>
      Promise.resolve({
        content: Readable.from(Buffer.from("temporary download")),
        name: "project-file-download.ts",
      }),
    );
    const app = await createCodexlyServer(
      createServerOptions(provider, { readProjectFileDownload }),
    );
    closeCallbacks.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: "/v1/temporary/files/download?path=%2FUsers%2Fbryanhu%2Fproject-file-download.ts",
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(Buffer.from("temporary download"));
    expect(readProjectFileDownload).toHaveBeenCalledWith(
      expect.any(String),
      "/Users/bryanhu/project-file-download.ts",
    );
  });

  it("serves paginated local source previews for the configured project", async () => {
    const { provider } = createProvider();
    const readProjectSourceFile = vi.fn((_projectRoot: string, _path: string, cursor = 0) =>
      Promise.resolve(
        cursor === 0
          ? {
              content: "### 11.7 认证\n",
              nextCursor: 24,
              path: "/home/test/reports/architecture-design.md",
            }
          : {
              content: "后续内容\n",
              nextCursor: null,
              path: "/home/test/reports/architecture-design.md",
            },
      ),
    );
    const app = await createCodexlyServer(createServerOptions(provider, { readProjectSourceFile }));
    closeCallbacks.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/source?path=%2Fhome%2Ftest%2Freports%2Farchitecture-design.md&rootPath=${encodedProjectRootPath}`,
    });
    const missingProjectResponse = await app.inject({
      method: "GET",
      url: `/v1/projects/other/files/source?path=docs%2Farchitecture-design.md&rootPath=${encodedProjectRootPath}`,
    });
    const nextPageResponse = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/source?cursor=24&path=%2Fhome%2Ftest%2Freports%2Farchitecture-design.md&rootPath=${encodedProjectRootPath}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      content: "### 11.7 认证\n",
      nextCursor: 24,
      path: "/home/test/reports/architecture-design.md",
    });
    expect(readProjectSourceFile).toHaveBeenCalledWith(
      projectRootPath,
      "/home/test/reports/architecture-design.md",
      0,
    );
    expect(missingProjectResponse.statusCode).toBe(404);
    expect(nextPageResponse.statusCode).toBe(200);
    expect(nextPageResponse.json()).toEqual({
      content: "后续内容\n",
      nextCursor: null,
      path: "/home/test/reports/architecture-design.md",
    });
    expect(readProjectSourceFile).toHaveBeenLastCalledWith(
      projectRootPath,
      "/home/test/reports/architecture-design.md",
      24,
    );
    expect(readProjectSourceFile).toHaveBeenCalledTimes(2);
  });

  it("returns a distinct source preview error for a missing file", async () => {
    const { provider } = createProvider();
    const readProjectSourceFile = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Private path"), { code: "ENOENT" }))
      .mockRejectedValueOnce(new TypeError("Source file is not valid UTF-8 text"));
    const app = await createCodexlyServer(createServerOptions(provider, { readProjectSourceFile }));
    closeCallbacks.push(() => app.close());
    const url = `/v1/projects/codexly/files/source?path=migration.sql&rootPath=${encodedProjectRootPath}`;

    const missing = await app.inject({ method: "GET", url });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      code: "PROJECT_FILE_NOT_FOUND",
      message: "Project file was not found",
      retryable: false,
    });
    const unsupported = await app.inject({ method: "GET", url });
    expect(unsupported.statusCode).toBe(404);
    expect(unsupported.json()).toMatchObject({ code: "SOURCE_FILE_NOT_FOUND" });
  });

  it("serves verified Project image previews without MIME sniffing", async () => {
    const { provider } = createProvider();
    const imageContent = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const readProjectImageFile = vi.fn(() =>
      Promise.resolve({
        content: imageContent,
        mediaType: "image/png" as const,
        path: "design/result.png",
      }),
    );
    const app = await createCodexlyServer(createServerOptions(provider, { readProjectImageFile }));
    closeCallbacks.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/image?path=%2Fworkspace%2FCodexly%2Fdesign%2Fresult.png&rootPath=${encodedProjectRootPath}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.rawPayload).toEqual(imageContent);
    expect(readProjectImageFile).toHaveBeenCalledWith(
      projectRootPath,
      "/workspace/Codexly/design/result.png",
    );
  });

  it("serves one file tree directory only for the configured project", async () => {
    const { provider } = createProvider();
    const readProjectFileTree = vi.fn(() =>
      Promise.resolve({
        entries: [{ path: "src/main.tsx", type: "file" as const }],
        path: "src",
      }),
    );
    const app = await createCodexlyServer(createServerOptions(provider, { readProjectFileTree }));
    closeCallbacks.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/tree?path=src&rootPath=${encodedProjectRootPath}`,
    });
    const missingProjectResponse = await app.inject({
      method: "GET",
      url: `/v1/projects/other/files/tree?rootPath=${encodedProjectRootPath}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      entries: [{ path: "src/main.tsx", type: "file" }],
      path: "src",
    });
    expect(readProjectFileTree).toHaveBeenCalledWith(projectRootPath, "src");
    expect(missingProjectResponse.statusCode).toBe(404);
    expect(readProjectFileTree).toHaveBeenCalledTimes(1);
  });

  it("renames and deletes project files through authorized idempotent mutations", async () => {
    const { provider } = createProvider();
    const renameProjectFile = vi.fn(() => Promise.resolve({ path: "src/app.ts" }));
    const deleteProjectFile = vi.fn(() =>
      Promise.resolve({ path: "generated", status: "deleted" as const }),
    );
    const readProjectFileTree = vi.fn((_rootPath: string, path?: string) =>
      Promise.resolve({
        entries: path === "src" ? [{ path: "src/app.ts", type: "file" as const }] : [],
        path: path ?? null,
      }),
    );
    const app = await createCodexlyServer(
      createServerOptions(provider, { deleteProjectFile, readProjectFileTree, renameProjectFile }),
    );
    closeCallbacks.push(() => app.close());

    const renameResponse = await app.inject({
      headers: { "idempotency-key": "rename-file-key" },
      method: "POST",
      payload: { name: "app.ts", path: "src/main.ts" },
      url: `/v1/projects/codexly/files/rename?rootPath=${encodedProjectRootPath}`,
    });
    const deleteResponse = await app.inject({
      headers: { "idempotency-key": "delete-file-key" },
      method: "POST",
      payload: { path: "generated" },
      url: `/v1/projects/codexly/files/delete?rootPath=${encodedProjectRootPath}`,
    });
    const missingKeyResponse = await app.inject({
      method: "POST",
      payload: { path: "generated" },
      url: `/v1/projects/codexly/files/delete?rootPath=${encodedProjectRootPath}`,
    });

    expect(renameResponse.statusCode).toBe(200);
    expect(renameResponse.json()).toEqual({
      path: "src/app.ts",
      tree: { entries: [{ path: "src/app.ts", type: "file" }], path: "src" },
    });
    expect(renameProjectFile).toHaveBeenCalledWith(projectRootPath, "src/main.ts", "app.ts");
    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({
      path: "generated",
      status: "deleted",
      tree: { entries: [], path: null },
    });
    expect(deleteProjectFile).toHaveBeenCalledWith(projectRootPath, "generated");
    expect(readProjectFileTree).toHaveBeenNthCalledWith(1, projectRootPath, "src");
    expect(readProjectFileTree).toHaveBeenNthCalledWith(2, projectRootPath, undefined);
    expect(missingKeyResponse.statusCode).toBe(400);
  });

  it("searches project files for path text references", async () => {
    const { provider } = createProvider();
    const searchProjectFiles = vi.fn(() => Promise.resolve({ data: [] }));
    const stopProjectFileSearch = vi.fn(() => Promise.resolve());
    const app = await createCodexlyServer(
      createServerOptions(provider, { searchProjectFiles, stopProjectFileSearch }),
    );
    closeCallbacks.push(() => app.close());

    const search = await app.inject({
      method: "GET",
      url: `/v1/projects/codexly/files/search?query=main&rootPath=${encodedProjectRootPath}&sessionId=search-1`,
    });
    expect(search.statusCode).toBe(200);
    expect(search.json()).toEqual({ data: [] });
    expect(searchProjectFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "codexly",
        query: "main",
        roots: [projectRootPath],
        sessionId: "search-1",
      }),
    );

    const stopped = await app.inject({
      headers: { "idempotency-key": "stop-search-1" },
      method: "POST",
      payload: { rootPath: projectRootPath, sessionId: "search-1" },
      url: "/v1/projects/codexly/files/search/stop",
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toEqual({});
    expect(stopProjectFileSearch).toHaveBeenCalledWith("codexly", "search-1");
  });
});

describe("PDF file delivery", () => {
  it("serves generated PDFs inline with byte ranges and rejects invalid files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codexly-pdf-"));
    closeCallbacks.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "报告.PDF");
    const content = Buffer.from("%PDF-1.7\nexample PDF content\n%%EOF");
    await writeFile(path, content);
    const { provider } = createProvider();
    const app = await createCodexlyServer(createServerOptions(provider));
    closeCallbacks.push(() => app.close());
    const url = `/v1/projects/codexly/files/pdf?path=${encodeURIComponent(path)}&rootPath=${encodedProjectRootPath}`;
    const full = await app.inject({ method: "GET", url });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("application/pdf");
    expect(full.headers["content-disposition"]).toMatch(/^inline;/);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(full.rawPayload).toEqual(content);
    const partial = await app.inject({ method: "GET", url, headers: { range: "bytes=0-4" } });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe(`bytes 0-4/${String(content.length)}`);
    expect(partial.body).toBe("%PDF-");
    const suffix = await app.inject({ method: "GET", url, headers: { range: "bytes=-5" } });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.rawPayload).toEqual(content.subarray(-5));
    const tail = await app.inject({ method: "GET", url, headers: { range: "bytes=5-" } });
    expect(tail.rawPayload).toEqual(content.subarray(5));
    const head = await app.inject({ method: "HEAD", url });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe("");
    const temporary = await app.inject({
      method: "GET",
      url: `/v1/temporary/files/pdf?path=${encodeURIComponent(path)}`,
    });
    expect(temporary.statusCode).toBe(200);
    expect(temporary.rawPayload).toEqual(content);
    const invalidRange = await app.inject({
      method: "GET",
      url,
      headers: { range: "bytes=9999-" },
    });
    expect(invalidRange.statusCode).toBe(416);
    await writeFile(path, "<html>not PDF</html>");
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: url.replace("codexly/files", "other/files") }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: url.replace("projects/codexly", "temporary") }))
        .statusCode,
    ).toBe(404);
  });
});
