import type { PendingRequest } from "@/protocol/index.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";

import { I18nextProvider, i18n } from "../../../i18n/i18n.js";
import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";
import { configureExternalUrlOpener } from "@codexly/frontend-core/external-url";
import { openExternalUrl } from "../../../platform/tauri/external-url.js";
import { configureDevicePreferences } from "@codexly/frontend-core/device-preferences";
import { appPreferenceStorage, initializeAppStorage, resetAppStorageForTest } from "../../../platform/tauri/app-storage.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { PendingRequestCard } from "@codexly/workbench/views/pending-request";

vi.mock("../../../platform/tauri/external-url.js", () => ({
  openExternalUrl: vi.fn(),
}));

configureExternalUrlOpener(openExternalUrl);

const urlRequest = {
  createdAt: "2026-08-30T01:00:00.000Z",
  expiresAt: null,
  itemId: "mcp-elicitation:request-1",
  message: "完成账户授权",
  mode: "url",
  projectId: "codeagent",
  requestId: "request-1",
  serverName: "docs",
  status: "pending",
  taskId: "task-1",
  turnId: "turn-1",
  type: "mcp_elicitation",
  url: "https://auth.example.com/oauth/authorize?client_id=codeagent",
} as const satisfies PendingRequest;

function TestProviders({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{children}</TooltipProvider>
    </I18nextProvider>
  );
}

describe("MCP URL elicitation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays the destination and resolves only after the system browser opens", async () => {
    await i18n.changeLanguage("zh-CN");
    let finishOpen: (() => void) | undefined;
    vi.mocked(openExternalUrl).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOpen = resolve;
        }),
    );
    const onResolve = vi.fn().mockResolvedValue(undefined);
    await using screen = await render(
      <TestProviders>
        <PendingRequestCard
          interactive
          onResolve={onResolve}
          request={{ ...urlRequest, acp: true }}
        />
      </TestProviders>,
    );

    await expect.element(screen.getByText("docs 请求用户交互")).toBeVisible();
    await expect.element(screen.getByText("auth.example.com", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(urlRequest.url, { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "同意并打开链接" }).click();

    expect(openExternalUrl).toHaveBeenCalledWith(urlRequest.url);
    expect(onResolve).not.toHaveBeenCalled();
    finishOpen?.();
    await vi.waitFor(() => {
      expect(onResolve).toHaveBeenCalledOnce();
    });
    expect(onResolve.mock.calls[0]?.[1]).toEqual({ action: "accept", content: {} });
  });

  it("does not resolve when opening the system browser fails", async () => {
    await i18n.changeLanguage("zh-CN");
    vi.mocked(openExternalUrl).mockRejectedValueOnce(new Error("open failed"));
    const onResolve = vi.fn().mockResolvedValue(undefined);
    await using screen = await render(
      <TestProviders>
        <PendingRequestCard
          interactive
          onResolve={onResolve}
          request={urlRequest}
        />
      </TestProviders>,
    );

    await screen.getByRole("button", { name: "同意并打开链接" }).click();
    await vi.waitFor(() => {
      expect(openExternalUrl).toHaveBeenCalledWith(urlRequest.url);
    });
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("disables navigation for non-Web URL protocols", async () => {
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(
      <TestProviders>
        <PendingRequestCard
          interactive
          onResolve={vi.fn().mockResolvedValue(undefined)}
          request={{ ...urlRequest, url: "javascript:alert(document.domain)" }}
        />
      </TestProviders>,
    );

    await expect.element(screen.getByText("URL 无效，无法打开")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "同意并打开链接" })).toBeDisabled();
  });
});

it("在窄屏使用原问答卡片填写 Codex ACP 异步问题", async () => {
  await i18n.changeLanguage("zh-CN");
  await page.viewport(390, 720);
  configureDevicePreferences(appPreferenceStorage);
  const preferences: Record<string, string> = {};
  const initializePreferences = () => initializeAppStorage({
    readLegacyBackgrounds: async () => [],
    invoke: async (command, args) => {
      if (command === "update_app_preferences") {
        Object.assign(preferences, args?.["updates"]);
      }
      return { ...preferences };
    },
  });
  resetAppStorageForTest();
  await initializePreferences();
  const { url: _url, ...identity } = urlRequest;
  const request = {
    ...identity,
    acp: true,
    codexAsyncQuestion: true,
    serverName: "Codex",
    message: "Codex keeps working while you answer.",
    mode: "form",
    fields: [{
      id: "question_0", type: "string", title: "哪个任务失败了？", required: false,
      description: null, defaultValue: null, format: null, maxLength: null, minLength: null,
    }],
  } satisfies PendingRequest;
  let rejectAnswer: ((error: Error) => void) | undefined;
  const onResolve = vi.fn().mockImplementationOnce(() =>
    new Promise<void>((_, reject) => { rejectAnswer = reject; }),
  ).mockRejectedValueOnce(new Error("cancel failed"));
  await using screen = await render(
    <TestProviders>
      <PendingRequestCard request={request} interactive onResolve={onResolve} />
    </TestProviders>,
  );

  await expect.element(screen.getByRole("region", { name: "待回答问题" })).toBeVisible();
  await expect.element(screen.getByText(request.message)).not.toBeInTheDocument();
  const send = screen.getByRole("button", { name: "发送回答" });
  await expect.element(send).toBeDisabled();
  await screen.getByRole("textbox", { name: "回答：哪个任务失败了？" }).fill("昨晚的任务");
  await send.click();
  await vi.waitFor(() => {
    expect(onResolve).toHaveBeenCalledWith(
      request, { action: "accept", content: { question_0: "昨晚的任务" } }, expect.any(String),
    );
  });
  const close = screen.getByRole("button", { name: "关闭问题" });
  await expect.element(close).toBeEnabled();
  await close.click();
  await expect.element(screen.getByRole("region", { name: "待回答问题" })).not.toBeInTheDocument();
  expect(onResolve).toHaveBeenCalledOnce();
  rejectAnswer?.(new Error("answer failed"));
  await vi.waitFor(() => {
    expect(onResolve).toHaveBeenLastCalledWith(request, { action: "cancel", content: null }, expect.any(String));
  });
  await screen.unmount();
  resetAppStorageForTest();
  await initializePreferences();
  await using restored = await render(
    <TestProviders>
      <PendingRequestCard request={request} interactive onResolve={onResolve} />
      <PendingRequestCard request={{ ...request, requestId: "new-question" }} interactive onResolve={onResolve} />
    </TestProviders>,
  );
  await expect.element(restored.getByRole("region", { name: "待回答问题" })).toBeVisible();
  expect(onResolve).toHaveBeenCalledTimes(2);
  resetAppStorageForTest();
});

it.each([true,false])("Codex 自由回答属于原题，保留原生选项（旧 ACP 表单 %s）", async (acp) => {
  await i18n.changeLanguage("zh-CN");
  await page.viewport(390, 720);
  const { url: _url, ...identity } = urlRequest;
  const request = {
    ...identity,
    ...(acp ? { acp: true as const } : {}),
    codexAsyncQuestion: true,
    serverName: "Codex",
    message: "要试用修复版吗？",
    formDescription: "Codex keeps working while you answer. Your answer continues the conversation.",
    mode: "form",
    fields: [
      {
        id: "question_0", type: "select", title: "要试用修复版吗？",
        required: false, description: null, defaultValue: null,
        options: [
          { label: "试用", value: "试用" }, { label: "保留原版", value: "保留原版" },
          ...(!acp ? [{ label: "None of the above", value: "None of the above" }] : []),
        ],
      },
      {
        id: "question_0_note", type: "string", title: "Additional answer or note",
        required: false, description: null, defaultValue: null, format: null,
        maxLength: null, minLength: null,
      },
    ],
  } satisfies PendingRequest;
  const onResolve = vi.fn().mockResolvedValue(undefined);
  await using screen = await render(
    <TestProviders>
      <PendingRequestCard request={request} interactive onResolve={onResolve} />
    </TestProviders>,
  );

  await expect.element(screen.getByRole("button", { name: "下一题" })).not.toBeInTheDocument();
  await expect.element(screen.getByText(request.formDescription)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("radio", { name: acp ? "保留原版" : "None of the above" })).toBeVisible();
  await screen.getByRole("textbox", { name: "回答：要试用修复版吗？" }).fill("先备份");
  await screen.getByRole("button", { name: "发送回答" }).click();
  expect(onResolve).toHaveBeenCalledWith(
    request, { action: "accept", content: { question_0_note: "先备份" } }, expect.any(String),
  );
});

it("在窄屏完整显示异步问答最后一题的输入框和焦点环", async () => {
  await i18n.changeLanguage("zh-CN");
  await page.viewport(390, 560);
  const { url: _url, ...identity } = urlRequest;
  const field = {
    type: "string",
    required: false,
    description: null,
    defaultValue: null,
    format: null,
    maxLength: null,
    minLength: null,
  } as const;
  const request = {
    ...identity,
    acp: true,
    serverName: "Codex",
    message: "Codex needs your input to continue.",
    mode: "form",
    fields: [
      { ...field, id: "question_0", title: "下一步做什么？" },
      { ...field, id: "question_0_note", title: "Additional answer or note" },
    ],
  } satisfies PendingRequest;
  await using screen = await render(
    <TestProviders>
      <PendingRequestCard request={request} interactive onResolve={vi.fn()} />
    </TestProviders>,
  );

  await screen.getByRole("button", { name: "下一题" }).click();
  const note = screen.getByRole("textbox", { name: "Additional answer or note" });
  await note.fill("补充说明");
  await expect.element(note).toHaveFocus();
  const input = note.element();
  const scrollArea = input.closest("fieldset")?.parentElement;
  if (!scrollArea) throw new Error("Missing questionnaire scroll area");
  const bounds = input.getBoundingClientRect();
  const clip = scrollArea.getBoundingClientRect();
  // 焦点环向外扩展 3px，仅检查输入框节点可见无法发现边缘被裁切。
  const clearance = Math.min(
    bounds.top - clip.top,
    bounds.left - clip.left,
    clip.right - bounds.right,
    clip.bottom - bounds.bottom,
  );
  expect(clearance).toBeGreaterThanOrEqual(3);
});

it("CodeFree O 在通用待回答卡片中逐题显示选项，并保留自定义答案", async () => {
  await i18n.changeLanguage("zh-CN");
  await page.viewport(390, 720);
  const { url: _url, ...identity } = urlRequest;
  const request = {
    ...identity,
    acp: true,
    serverName: "CodeFree O",
    message: "是否继续关联工作项？\n检查哪些内容？",
    mode: "form",
    fields: [
      {
        id: "question_0", type: "select", title: "是否继续关联工作项？",
        required: true, description: "工作项查询失败", defaultValue: null,
        options: [{ label: "跳过关联", value: "跳过关联", description: "直接提交" }],
      },
      {
        id: "question_1", type: "multi_select", title: "检查哪些内容？",
        required: false, description: null, defaultValue: [], minimum: null, maximum: null,
        options: [{ label: "源码", value: "源码" }],
      },
      {
        id: "question_1_note", type: "string", title: "question_1_note",
        required: false, description: null, defaultValue: null, format: null,
        maxLength: 4000, minLength: null,
      },
    ],
  } satisfies PendingRequest;
  const onResolve = vi.fn().mockResolvedValue(undefined);
  await using screen = await render(
    <TestProviders>
      <PendingRequestCard request={request} interactive onResolve={onResolve} />
    </TestProviders>,
  );

  await expect.element(screen.getByRole("region", { name: "待回答问题" })).toBeVisible();
  await screen.getByRole("button", { name: "收起问题" }).click();
  await expect.element(screen.getByRole("button", { name: "展开问题" })).toHaveAttribute("aria-expanded", "false");
  await screen.getByRole("button", { name: "展开问题" }).click();
  await screen.getByRole("radio", { name: /跳过关联/u }).click();
  await expect.element(screen.getByText("直接提交")).toBeVisible();
  await screen.getByRole("button", { name: "下一题" }).click();
  await screen.getByRole("checkbox", { name: "源码" }).click();
  await screen.getByRole("textbox", { name: "回答：检查哪些内容？" }).fill("文档");
  await screen.getByRole("button", { name: "发送回答" }).click();
  expect(onResolve.mock.calls[0]?.[1]).toEqual({
    action: "accept",
    content: { question_0: "跳过关联", question_1: ["源码"], question_1_note: "文档" },
  });
});

describe("plugin install suggestion", () => {
  it("keeps approval inline and opens supplemental details on the right", async () => {
    await i18n.changeLanguage("zh-CN");
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const request = {
      connectorCount: 1,
      createdAt: "2026-09-06T01:00:00.000Z",
      expiresAt: null,
      installUrl: null,
      itemId: "plugin-install:request-2",
      pluginName: "GitHub",
      projectId: "codeagent",
      remoteMarketplaceName: "openai-curated-remote",
      remotePluginId: "plugins~Plugin_github",
      requestId: "request-2",
      status: "pending",
      suggestReason: "读取仓库和 Pull Request",
      suggestionId: "request_plugin_install_call-2",
      taskId: "task-1",
      toolId: "github@openai-curated-remote",
      toolType: "plugin",
      turnId: "turn-1",
      type: "plugin_install_suggestion",
    } as const satisfies PendingRequest;
    await using screen = await render(
      <TestProviders>
        <PendingRequestCard interactive onResolve={onResolve} request={request} />
      </TestProviders>,
    );

    await expect.element(screen.getByText("Codex 建议安装 GitHub")).toBeVisible();
    await expect.element(screen.getByText("1 个连接器")).toBeVisible();
    await screen.getByRole("button", { name: "查看详情" }).click();
    await expect.element(screen.getByRole("dialog", { name: "GitHub" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );
    const sheetActions = [...document.querySelectorAll(
      ".plugin-install-suggestion__sheet-footer button",
    )];
    expect(sheetActions).toHaveLength(2);
    await vi.waitFor(() => {
      for (const action of sheetActions) {
        const bounds = action.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
      }
    });
    await screen.getByRole("button", { name: "关闭" }).click();
    // 抽屉退出期间仍会隔离底层内容，等其卸载后再打开卡片菜单。
    await expect.element(screen.getByRole("dialog", { name: "GitHub" })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "更多操作" }).click();
    await screen.getByRole("menuitem", { name: "不再推荐" }).click();
    await vi.waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith(
        request,
        { action: "decline", suppressFuture: true },
        expect.any(String),
      );
    });
  });

  it("waits for connector setup confirmation before accepting", async () => {
    await i18n.changeLanguage("zh-CN");
    vi.mocked(openExternalUrl).mockResolvedValueOnce(undefined);
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const request = {
      connectorCount: 1,
      createdAt: "2026-09-06T01:00:00.000Z",
      expiresAt: null,
      installUrl: "https://example.test/install",
      itemId: "plugin-install:request-3",
      pluginName: "Google Calendar",
      projectId: "codeagent",
      remoteMarketplaceName: "openai-curated-remote",
      remotePluginId: null,
      requestId: "request-3",
      status: "pending",
      suggestReason: "读取日历事件",
      suggestionId: "request_plugin_install_call-3",
      taskId: "task-1",
      toolId: "connector_google_calendar",
      toolType: "connector",
      turnId: "turn-1",
      type: "plugin_install_suggestion",
    } as const satisfies PendingRequest;
    await using screen = await render(
      <TestProviders>
        <PendingRequestCard interactive onResolve={onResolve} request={request} />
      </TestProviders>,
    );

    await screen.getByRole("button", { name: "打开安装页" }).click();
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.test/install");
    expect(onResolve).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "已完成，继续" }).click();
    await vi.waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith(
        request,
        { action: "accept" },
        expect.any(String),
      );
    });
  });
});
