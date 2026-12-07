import { clearMocks, mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { expect, test, vi } from "vitest";
import { render } from "./render-component.js";
import { TaskSnapshotTimeline as DesktopTimeline } from "../../src/features/workbench/components/task-timeline.js";
import { i18n } from "../../src/i18n/i18n.js";
import { conversation as desktopConversation } from "../../src/i18n/locales/zh-CN/conversation.js";
import { buildAuthorizedTaskAttachmentUrl } from "../../src/platform/native-asset-url.js";
import {
  PromptInput,
  PromptInputSubmit,
  PromptInputTextarea,
} from "../../src/shared/components/agent/prompt-input.js";
import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";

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
  mockIPC((command, args) => {
    if (command === "plugin:clipboard-manager|write_text")
      copiedText = (args as { text: string }).text;
  });
  const response = Promise.withResolvers<Response>();
  const fetchAttachment = vi.spyOn(globalThis, "fetch").mockReturnValue(response.promise);
  const submit = vi.fn();
  try {
    // oxlint-disable-next-line typescript/await-thenable -- 测试的 lint 类型环境缺少 ESNext.Disposable，渲染器在运行时提供异步释放。
    await using screen = await render(
      <TooltipProvider>
        <div style={{ height: 300 }}>
          <DesktopTimeline snapshot={source} />
        </div>
        <PromptInput
          copiedAttachmentUrl={buildAuthorizedTaskAttachmentUrl}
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
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", copiedText);
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
      );
    const send = screen.getByRole("button", { name: "发送到目标任务" });
    await expect.element(send).toBeDisabled();
    expect(fetchAttachment).toHaveBeenCalledWith(
      "task-attachment://localhost/read?projectId=project&taskId=task&attachmentId=history-file&acp=1",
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
    clearMocks();
  }
});
