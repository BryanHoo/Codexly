import { configureClipboardWriter } from "@codexly/frontend-core/clipboard";
import { copyText } from "../../src/platform/tauri/clipboard.js";
import { clearMocks, mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { encodeMessageClipboard } from "@codexly/frontend-core/message-clipboard";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { expect, test, vi } from "vitest";
import { render } from "./render-component.js";
import { TaskSnapshotTimeline as DesktopTimeline } from "../../src/features/workbench/components/task-timeline.js";
import { i18n } from "../../src/i18n/i18n.js";
import { conversation as desktopConversation } from "../../src/i18n/locales/zh-CN/conversation.js";
import { nativeClient } from "../../src/features/projects/project-query-contracts.js";
import {
  PromptInput,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@codexly/workbench/views/prompt-input";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

function paste(editor: Element, text: string) {
  const clipboard = new DataTransfer();
  clipboard.setData("text/plain", text);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
  );
}

function copiedFile(id: string) {
  return encodeMessageClipboard({
    projectId: "project",
    taskId: "source",
    text: id,
    attachments: [{ id, name: id + ".txt", kind: "file", mediaType: "text/plain", size: 1 }],
  });
}

test("连续粘贴立即插入两段文字，等附件按顺序恢复完再发送", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const fetchAttachment = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const submit = vi.fn();
  try {
    await using screen = await render(
      <PromptInput multiple copiedAttachmentUrl={(_, __, id) => id} onSubmit={submit}>
        <PromptInputTextarea name="message" aria-label="草稿" />
        <PromptInputSubmit aria-label="发送" status="idle" />
      </PromptInput>,
    );
    const editor = screen.getByRole("textbox", { name: "草稿" });
    const send = screen.getByRole("button", { name: "发送" });
    paste(editor.element(), copiedFile("A"));
    paste(editor.element(), copiedFile("B"));
    await expect.element(editor).toHaveValue("AB");
    first.resolve(new Response("1"));
    await expect.poll(() => fetchAttachment.mock.calls.length).toBe(2);
    await expect.element(send).toBeDisabled();
    second.resolve(new Response("2"));
    await expect.element(send).toBeEnabled();
    await send.click();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      text: "AB",
      files: [{ name: "A.txt" }, { name: "B.txt" }],
    });
  } finally {
    fetchAttachment.mockRestore();
  }
});

test("换任务会取消正在读取与等待中的附件，迟到的响应不会影响新草稿", async () => {
  const slow = Promise.withResolvers<Response>();
  const fetchAttachment = vi.spyOn(globalThis, "fetch")
    .mockReturnValueOnce(slow.promise)
    .mockImplementation(() => Promise.resolve(new Response("3")));
  const submit = vi.fn();
  const failed = vi.fn();
  const view = (scope: string) => (
    <PromptInput multiple resetKey={scope} copiedAttachmentUrl={(_, __, id) => id} onSubmit={submit} onCopiedAttachmentError={failed}>
      <PromptInputTextarea key={scope} aria-label="草稿" />
      <PromptInputSubmit aria-label="发送" status="idle" />
    </PromptInput>
  );
  try {
    await using screen = await render(view("old"));
    const editor = screen.getByRole("textbox", { name: "草稿" });
    paste(editor.element(), copiedFile("A"));
    paste(editor.element(), copiedFile("B"));
    const signal = fetchAttachment.mock.calls[0]?.[1]?.signal;
    await screen.rerender(view("new"));
    expect(signal?.aborted).toBe(true);
    slow.resolve(new Response("1"));
    paste(editor.element(), copiedFile("C"));
    const send = screen.getByRole("button", { name: "发送" });
    await expect.element(send).toBeEnabled();
    await send.click();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({ text: "C", files: [{ name: "C.txt" }] });
    expect(fetchAttachment.mock.calls.map(([url]) => url)).toEqual(["A", "C"]);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    fetchAttachment.mockRestore();
  }
});

test("桌面复制仅含附件的用户消息，通过来源任务读取后粘贴到另一任务", async () => {
  await i18n.changeLanguage("zh-CN");
  i18n.addResourceBundle("zh-CN", "conversation", desktopConversation, true, true);
  const attachment = {
    id: "history-file",
    kind: "file",
    mediaType: "text/plain",
    name: "notes.txt",
    size: 5,
  } as const;
  const source = {
    id: "task",
    projectId: "project",
    title: "来源任务",
    pinned: false,
    updatedAt: "2026-11-02T00:00:00Z",
    status: "idle",
    pendingRequests: [],
    turnsNextCursor: null,
    contextUsage: null,
    goal: null,
    plan: null,
    settings: {
      model: "model",
      reasoningEffort: "high",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "workspace-write",
    },
    turns: [
      {
        id: "turn",
        status: "completed",
        startedAt: null,
        completedAt: null,
        error: null,
        items: [
          { id: "message", type: "message", role: "user", text: "", attachments: [attachment] },
        ],
      },
    ],
  } as const;
  let copiedText = "";
  mockConvertFileSrc("macos");
  configureClipboardWriter(copyText);
  mockIPC((command, args) => {
    if (command === "plugin:clipboard-manager|write_text")
      copiedText = (args as { text: string }).text;
  });
  const response = Promise.withResolvers<Response>();
  const fetchAttachment = vi.spyOn(globalThis, "fetch").mockReturnValue(response.promise);
  const submit = vi.fn();
  try {
    await using screen = await render(
      <TooltipProvider>
        <div style={{ height: 300 }}>
          <DesktopTimeline snapshot={source} />
        </div>
        <PromptInput
          copiedAttachmentUrl={(project,task,id)=>nativeClient.getTaskAttachmentUrl(project,task,id)}
          resetKey="target-task"
          onSubmit={submit}
        >
          <PromptInputTextarea aria-label="目标任务输入" />
          <PromptInputSubmit aria-label="发送到目标任务" status="idle" />
        </PromptInput>
      </TooltipProvider>,
    );
    await screen.getByRole("button", { name: "复制 Markdown" }).click();
    await expect.poll(() => copiedText).not.toBe("");
    const editor = screen.getByRole("textbox", { name: "目标任务输入" });
    paste(editor.element(), copiedText);
    const send = screen.getByRole("button", { name: "发送到目标任务" });
    await expect.element(send).toBeDisabled();
    expect(fetchAttachment).toHaveBeenCalledWith(
      "task-attachment://localhost/v1/projects/project/tasks/task/attachments/history-file",
      { signal: expect.any(AbortSignal) },
    );
    response.resolve(new Response("hello", { headers: { "Content-Type": "text/plain" } }));
    await expect.element(send).toBeEnabled();
    await send.click();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      text: "",
      files: [{ name: "notes.txt", kind: "file" }],
    });
    await expect(submit.mock.calls[0]?.[0].files[0].file.text()).resolves.toBe("hello");
  } finally {
    fetchAttachment.mockRestore();
    configureClipboardWriter(undefined);
    clearMocks();
  }
});
