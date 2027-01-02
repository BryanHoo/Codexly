import { browser } from "@wdio/globals";

import { waitForWebviewBridge } from "./bridge-readiness.mjs";
import {
  approvalRequest,
  connectedProvider,
  gitStatus,
  modelPage,
  projectDefaults,
  projects,
  settings,
  tasks,
} from "./fixtures.js";

// WebView 夹具只提供关于页使用的版本显示样本。

type CommandMock = Readonly<{
  mockResolvedValue: (value: unknown) => Promise<void>;
}>;

export type WebviewMocks = Readonly<{
  listQueue: CommandMock;
  readTask: CommandMock;
}>;

function commandMock(command: string): CommandMock {
  return {
    mockResolvedValue: async (value) => {
      await browser.execute(
        (input) => {
          const bridge = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__;
          if (bridge === undefined) throw new Error("WebView test bridge is unavailable");
          bridge.defaults[input.command] = input.value;
        },
        { command, value },
      );
    },
  };
}

export async function prepareWebview(): Promise<void> {
  // macOS WKWebView 可能先建立会话，再异步完成底层执行通道和应用测试桥接。
  await waitForWebviewBridge(async () => {
    const ready = await browser.execute(
      () => window.__CODEAGENT_WEBVIEW_TEST_INVOKE__ !== undefined,
    );
    if (!ready) throw new Error("WebView test bridge is unavailable");
  });

  // 驱动会在多个文件间复用窗口。已挂载工作台的 SDK 可能持有模拟订阅，必须先重载再透传真实请求。
  if (await browser.execute(() => window.__CODEAGENT_WEBVIEW_TEST_READY__ === true)) {
    await browser.refresh();
    await waitForWebviewBridge(async () => {
      const ready = await browser.execute(
        () =>
          window.__CODEAGENT_WEBVIEW_TEST_INVOKE__ !== undefined &&
          window.__CODEAGENT_WEBVIEW_TEST_READY__ !== true,
      );
      if (!ready) throw new Error("Fresh WebView test bridge is unavailable");
    });
  }
}

export async function installWebviewMocks(): Promise<WebviewMocks> {
  const queuedSubmission = {
    attachments: [],
    clientUserMessageId: "queue-client-1",
    id: "queue-1",
    skills: [],
    status: "queued",
    text: "排队补充测试",
  };
  await prepareWebview();

  await browser.execute(
    (fixtures) => {
      const bridge = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__;
      if (bridge === undefined) throw new Error("WebView test bridge is unavailable");
      // 同一窗口可能已在启动 UI 前跑过真实 SDK 用例。清空透传，确保模拟请求留在测试桥内。
      bridge.passthrough.clear();
      Object.assign(bridge.defaults, fixtures.defaults);
      const session = { configOptions: [], availableCommands: [] };
      const model = {
        category: "model", id: "model", name: "模型", type: "select",
        currentValue: "gpt-5.6-sol", options: [{ value: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
      };
      let baseUrl = fixtures.connectedProvider.customBaseUrl as string;
      const profile = () => ({
        engine: "codex", protocolVersion: 2, providerConfiguration: true, authMethods: [],
        ...(baseUrl
          ? { connection: { source: "native", baseUrl, apiType: "openai", hasCredentials: true } }
          : {}),
      });
      const defaults = {
        configOptions: [model], defaults: { model: model.currentValue },
        unmappedLegacy: [], invalidDefaults: [],
      };
      const providers = () => ({
        providers: [{
          providerId: "openai", supported: ["openai"], required: false,
          ...(baseUrl ? { current: { apiType: "openai", baseUrl } } : {}),
        }],
        restartRequired: false,
      });
      // 测试只替换后台响应，仍经过桌面二进制帧、共享 Schema 校验和事件解码。
      bridge.handlers.daemon_request = (args, options) => {
        const headers = new Headers(options?.headers);
        const path = headers.get("x-request-path")!.split("?")[0]!;
        const method = headers.get("x-request-method")!;
        // 连接真实桌面入口，跳过按路由记录请求体的普通夹具，避免记录密钥。
        if (path === "/v1/web-access" || (method === "GET" && path === "/v1/capabilities")) {
          const core = (window as unknown as {__TAURI__:{core:typeof import("@tauri-apps/api/core")}}).__TAURI__.core;
          return core.invoke("daemon_request", args, options);
        }
        const body = JSON.parse(new TextDecoder().decode(args as Uint8Array<ArrayBuffer>) || "{}") as {baseUrl?:string};
        const route = method + " " + path;
        (bridge.calls[route] ??= []).push(body);
        const result = () => {
          if (path === "/v1/acp/registry") return { agents: [{
            detected: true, enabled: true, engine: "codex", environmentKeys: [],
            installed: true, name: "Codex", description: "",
          }] };
          if (path === "/v1/acp/registry/progress") return {operations:[]};
          if (path === "/v1/acp/agents/codex") return profile();
          if (path.endsWith("/settings-snapshot")) return { profile: profile(), ...(baseUrl ? { defaults } : {}) };
          if (path.endsWith("/logout")) { baseUrl = ""; return {}; }
          if (path.endsWith("/providers")) {
            if (method === "PUT") baseUrl = body.baseUrl ?? baseUrl;
            return providers();
          }
          if (path.endsWith("/config-cache") || path.endsWith("/preview")) return {configOptions:[model],values:{model:model.currentValue}};
          if (path === "/v1/acp/agents/codex/defaults") return defaults;
          if (path.endsWith("/acp/session")) return session;
          if (path.endsWith("/acp/config")) return [];
          if (path.endsWith("/unsubscribe")) return { status: "unsubscribed" };
          if (path.endsWith("/async-questions") || path.endsWith("/tasks/activity") || path.endsWith("/todos")) return { data: [] };
          if (path === "/v1/acp/plans") return {data:[],nextCursor:null};
          if (path.endsWith("/queue")) {
            const queue = bridge.defaults.list_queued_submissions;
            return method === "POST" ? {queue,queuedSubmission: fixtures.queuedSubmission} : queue;
          }
          if (path.endsWith("/tasks") || path.endsWith("/tasks/catalog")) {
            const data = fixtures.tasks.filter((task) => task.projectId === path.split("/")[3]);
            return path.endsWith("/catalog") ? {data} : {data,nextCursor:null};
          }
          if (/\/tasks\/[^/]+$/u.test(path)) {
            return bridge.defaults.read_task;
          }
          const key = path.replace(/^\/v1\/projects\/[^/]+/u, "").replace(/^.*\/pending-requests\/[^/]+\/resolve$/u, "/resolve");
          if (key in fixtures.responses) return fixtures.responses[key as keyof typeof fixtures.responses];
          throw new Error("Missing WebView route " + route);
        };
        const json = new TextEncoder().encode(JSON.stringify(result()));
        const frame = new Uint8Array(json.length + 2);
        frame[1] = 200;
        frame.set(json, 2);
        return frame.buffer;
      };
      let streamId = 0;
      const subscriptions = new Map<string,() => void>();
      bridge.handlers.cancel_native_request = (args) => subscriptions.get((args as {requestId:string}).requestId)?.();
      bridge.handlers.daemon_subscribe = (args) => {
        const { onEvent, path, requestId } = args as {
          onEvent: { onmessage: (value: unknown) => void }; path: string; requestId: string;
        };
        const id = ++streamId;
        let deliveryId = 0;
        const emit = (message: unknown) => onEvent.onmessage({streamId:id,deliveryId:deliveryId++,data:message===null ? null : JSON.stringify(message)});
        queueMicrotask(() => {
          emit(null);
          if (!path.includes("/events?afterSequence=")) return;
          const { checkpoint } = bridge.defaults.read_task as {checkpoint:{sessionId:string;sequence:number}};
          emit({type:"connection.ready", version:3, latestSequence:checkpoint.sequence, sessionId:checkpoint.sessionId});
          window.__CODEAGENT_RUNTIME_CHANNEL__ = { onmessage: (event) => emit({type:"events.batch",version:3,events:[event]}) };
        });
        return new Promise<number>((resolve) => {
          subscriptions.set(requestId, () => { subscriptions.delete(requestId); resolve(1000); });
        });
      };
    },
    {
      connectedProvider,
      tasks,
      queuedSubmission,
      defaults: {
        configure_desktop_pet: null,
        acknowledge_runtime_events: null,
        daemon_send: null,
        read_task: null,
        list_queued_submissions: {data:[]},
        get_app_info: {
          appVersion: "0.1.0",
          changelogUrl: "https://github.com/BryanHoo/Codexly/blob/main/desktop/CHANGELOG.md",
          latestVersion: null,
          releaseNotes: "## [0.1.0] - 2026-08-31",
          releaseNotesVersion: "0.1.0",
          repositoryUrl: "https://github.com/BryanHoo/Codexly",
          status: "current",
          updateAvailable: false,
        },
        initialize_app_storage: {
          "codeagent.language-preference": JSON.stringify({ language: "zh-CN", version: 1 }),
        },
      },
      responses: {
        "/v1/application-preferences": {
          defaultAgent: "codex", defaultModel: null, commitMessagePrompt: "", taskTitlePrompt: "",
          promptOptimizationPrompt: "", defaultOpenAppId: null, followUpBehavior: "queue",
          pet: { enabled: false, selectedPetId: null },
        },
        "/git/commits": {
          branch: "test/webview",
          commitSha: "b".repeat(40),
          message: "test(webview): 覆盖原生流程",
          pushError: null,
          pushStatus: "not_requested",
          indexSyncError: null,
          status: { ...gitStatus, unstaged: [] },
          history: {branch: gitStatus.branch, commits: [], nextCursor:null, repositories:[], repository:null, repositoryMode:"root"},
        },
        "/git/commit-message": {
          message: "test(webview): 覆盖原生流程",
          snapshot: gitStatus.snapshot,
        },
        "/v1/settings": { settings },
        "/defaults": { settings: projectDefaults },
        "/git/status": gitStatus,
        "/open-capabilities": {
          apps: [],
          platform: process.platform === "win32" ? "win32" : process.platform,
        },
        "/v1/provider-connection": connectedProvider,
        "/v1/models": modelPage,
        "/files/tree": { entries: [], path: null },
        "/v1/projects": { data: projects, nextCursor: null },
        "/skills": { data: [], nextCursor: null },
        "/v1/pets": { data: [] },
        "/resolve": {
          request: { ...approvalRequest, status: "resolved" },
        },
      },
    },
  );

  return {
    listQueue: commandMock("list_queued_submissions"),
    readTask: commandMock("read_task"),
  };
}

export async function releaseApplicationStartup(): Promise<void> {
  await browser.execute(() => {
    window.__CODEAGENT_WEBVIEW_TEST_READY__ = true;
  });
}

export async function connectMockProvider(apiKey?: string): Promise<void> {
  const settings = await $("aria/设置");
  await settings.waitForClickable();
  if (apiKey === undefined) return;
  await settings.click();
  await $('button=ACP').click();
  await $("aria/退出").click();
  const connection = await $("aria/连接方式");
  await connection.waitForEnabled();
  await connection.click();
  await $('//*[@role="option" and normalize-space(.)="自定义 API"]').click();
  const address = await $('[role="dialog"] input[type="url"]');
  await address.waitForEnabled();
  await address.setValue("https://gateway-updated.test/v1");
  await $('[role="dialog"] input[type="password"]').setValue(apiKey);
  await $("aria/保存连接").click();
  await browser.waitUntil(async () => browser.execute(() => {
    return !!window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__?.calls["PUT /v1/acp/agents/codex/providers"]?.length;
  }));
  await $("aria/退出").waitForDisplayed();
  await $('[role="dialog"][data-slot="dialog-content"]').$("aria/关闭").click();
  await settings.waitForClickable();
}

export async function passthroughNativeCommands(commands: readonly string[]): Promise<void> {
  await browser.execute((commandNames) => {
    const bridge = window.__CODEAGENT_WEBVIEW_TEST_BRIDGE__;
    if (bridge === undefined) throw new Error("WebView test bridge is unavailable");
    for (const command of commandNames) bridge.passthrough.add(command);
  }, commands);
}

export async function emitAgentEvent(event: Record<string, unknown>): Promise<void> {
  await browser.execute((payload) => {
    const channel = window.__CODEAGENT_RUNTIME_CHANNEL__;
    if (channel === undefined) throw new Error("Runtime channel is not connected");
    channel.onmessage(payload);
  }, event);
}
