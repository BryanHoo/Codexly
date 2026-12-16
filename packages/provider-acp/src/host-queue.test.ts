import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";
import type { AgentProvider } from "@codexly/core";
import {
  AddAgentQueuedSubmissionResponseSchema,
  UpdateAgentQueuedSubmissionResponseSchema,
  ReorderAgentQueuedSubmissionsResponseSchema,
  StartAgentQueuedSubmissionResponseSchema,
  DeleteAgentQueuedSubmissionResponseSchema,
} from "@codexly/protocol";
import { AcpQueue } from "./queue.js";
import { dispatchAcpHost } from "./host-dispatch.js";
import type { AcpRuntime } from "./runtime.js";

it("宿主队列完整往返符合两端共享响应契约，非法排序不修改记录", async () => {
  const directory = await mkdtemp(join(tmpdir(), "acp-host-queue-"));
  try {
    let running = true;
    const turn = (id: string) => ({
      id,
      status: "running" as const,
      items: [],
      error: null,
      startedAt: null,
      completedAt: null,
    });
    const execute = vi.fn((_project: string, _task: string, _input: unknown) =>
      Promise.resolve(turn("turn")),
    );
    const steerTurn = vi.fn();
    const provider = {
      steerTurn,
      readTaskMetadata: () => Promise.resolve({ id: "t", engine: "codex" }),
      readTask: () =>
        Promise.resolve({
          turns: running ? [turn("active")] : [],
          acpSession: { canSteer: true },
        }),
    } as unknown as AgentProvider;
    const queue = new AcpQueue(directory, execute, () => undefined);
    const runtime = {
      directory,
      forScope: () => provider,
      store: { catalog: () => Promise.resolve({ projectId: "p" }) },
    } as unknown as AcpRuntime;
    const scope = {
      id: "p",
      kind: "project",
      rootPath: directory,
      runtimeWorkspaceRoots: [directory],
    };
    const send = (method: string, params: object = {}) =>
      dispatchAcpHost(
        runtime,
        { scope, method, params: { taskId: "t", ...params } },
        () => undefined,
        new AbortController().signal,
        () => undefined,
        queue,
      );
    const input = { text: "next", skills: [], images: [], files: [], textAttachments: [] };
    const directories = [{ name: "资料", path: join(directory, "资料") }];
    const added = await send("queue.add", { input, clientUserMessageId: "message" });
    expect(Value.Check(AddAgentQueuedSubmissionResponseSchema, added)).toBe(true);
    const id = (await queue.list(provider, "p", "t"))[0]?.id;
    const updated = await send("queue.update", {
      queuedSubmissionId: id,
      input: { ...input, text: "edited" },
      status: "editing",
    });
    expect(Value.Check(UpdateAgentQueuedSubmissionResponseSchema, updated)).toBe(true);
    const reordered = await send("queue.reorder", { queuedSubmissionIds: [id] });
    expect(Value.Check(ReorderAgentQueuedSubmissionsResponseSchema, reordered)).toBe(true);
    await expect(send("queue.reorder", { queuedSubmissionIds: [id, id] })).rejects.toThrow();
    expect((await queue.list(provider, "p", "t"))[0]?.text).toBe("edited");
    await send("queue.update", {
      queuedSubmissionId: id,
      input: { ...input, directories },
      status: "queued",
    });
    running = false;
    const started = await send("queue.start", { queuedSubmissionId: id });
    expect(Value.Check(StartAgentQueuedSubmissionResponseSchema, started)).toBe(true);
    const deleted = await send("queue.delete", { queuedSubmissionId: id });
    expect(Value.Check(DeleteAgentQueuedSubmissionResponseSchema, deleted)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[2]).toMatchObject({ directories });

    running = true;
    await send("queue.add", { input, clientUserMessageId: "bound" });
    const target = (await queue.list(provider, "p", "t"))[0]?.id;
    await expect(
      send("queue.start", { queuedSubmissionId: target, expectedTurnId: "previous" }),
    ).rejects.toMatchObject({ name: "TaskQueueBlockedError" });
    await expect(
      send("queue.start", { queuedSubmissionId: target, expectedTurnId: null }),
    ).rejects.toThrow("Invalid queue start");
    expect(steerTurn).not.toHaveBeenCalled();
    await expect(
      send("queue.start", { queuedSubmissionId: target, expectedTurnId: "active" }),
    ).resolves.toMatchObject({ turn: { id: "active" }, queue: { data: [] } });
    expect(steerTurn).toHaveBeenCalledExactlyOnceWith(
      "t",
      "active",
      expect.objectContaining({ text: input.text }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    const withAttachment = {
      ...input,
      textAttachments: [{ name: "proof.txt", text: "正文" }],
    };
    await send("queue.add", { input: withAttachment, clientUserMessageId: "delete" });
    await send("queue.add", { input: withAttachment, clientUserMessageId: "keep" });
    const [removed, kept] = await queue.list(provider, "p", "t");
    const attachmentId = removed?.attachments[0]?.id;
    const keptAttachmentId = kept?.attachments[0]?.id;
    if (!removed || !attachmentId || !keptAttachmentId) throw new Error("队列附件缺失");
    const exportAttachment = (id: string) =>
      send("attachment.export", { attachmentId: id }) as Promise<{ path: string }>;
    const { path } = await exportAttachment(attachmentId);
    expect(await readFile(path, "utf8")).toBe("正文");
    await send("queue.delete", { queuedSubmissionId: removed.id });
    await expect(exportAttachment(attachmentId)).rejects.toThrow();
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile((await exportAttachment(keptAttachmentId)).path, "utf8")).toBe("正文");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
