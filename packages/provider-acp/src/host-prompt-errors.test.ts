import { Writable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { AcpHost } from "./host.js";
import { launchCatalogAgent } from "./codefree-adapter.js";

it("Codex 握手失败时区分已删除的配置目录和损坏的配置，不公开原始内容", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "acp-startup-"));
  const home = join(cwd, "custom-home");
  const launch = () =>
    launchCatalogAgent("codex", {
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      cwd,
      env: { CODEX_HOME: home },
    });
  try {
    await expect(launch()).rejects.toMatchObject({ message: "CODEX_HOME_MISSING" });
    await mkdir(home);
    await writeFile(join(home, "config.toml"), 'secret = "private');
    await expect(launch()).rejects.toMatchObject({ message: "CODEX_CONFIG_INVALID" });
    await rm(join(home, "config.toml"));
    await expect(launch()).rejects.toMatchObject({ message: "ACP_AGENT_START_FAILED" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("配置后发送的路由拒绝通过固定错误码表明未提交，其他错误不宣称可重试", async () => {
  const directory = await mkdtemp(join(tmpdir(), "acp-prompt-error-"));
  const replies: Record<string, unknown>[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const message = JSON.parse(chunk.toString()) as Record<string, unknown>;
      if (typeof message["catalogId"] === "number")
        queueMicrotask(() => {
          host.receive(
            Buffer.from(`${JSON.stringify({ catalogId: message["catalogId"], result: null })}\n`),
          );
        });
      else replies.push(message);
      callback();
    },
  });
  const host = new AcpHost(
    directory,
    output,
    vi.fn(() => Promise.reject(new Error("不能启动模型"))),
  );
  const scope = {
    id: "p",
    kind: "project",
    rootPath: directory,
    runtimeWorkspaceRoots: [directory],
  };
  const input = { text: "继续", files: [], images: [], skills: [], textAttachments: [] };
  try {
    host.receive(
      Buffer.from(
        `${JSON.stringify({ id: 1, method: "prompt.start", scope, params: { taskId: "missing", input } })}\n`,
      ),
    );
    await vi.waitFor(() => {
      expect(replies).toContainEqual({ id: 1, error: "ACP_HOST_PROMPT_NOT_SUBMITTED" });
    });
    host.receive(
      Buffer.from(
        `${JSON.stringify({ id: 2, method: "prompt.start", scope, params: { taskId: "missing", input, options: { model: "old" } } })}\n`,
      ),
    );
    await vi.waitFor(() => {
      expect(replies).toContainEqual({ id: 2, error: "ACP_HOST_REQUEST_FAILED" });
    });
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});
