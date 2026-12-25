import { warmAcpPreviews, invalidateAcpPreviews, rememberAcpModelOptions } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { page, userEvent } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AcpModelSelector,
  AcpComposerLeading,
  AcpComposerReasoning,
} from "@codexly/ui/core/acp-model-selector";
import { AcpComposerSettingsContext } from "@codexly/ui/core/acp-composer-settings";
import { ComposerToolbar } from "@codexly/ui/core/composer-toolbar";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import type { AcpConfigOption, AcpConfigPreview, AcpConfigPreviewRequest, AgentEngine } from "@codexly/protocol";
import "../../src/shared/styles/globals.css";
const options: AcpConfigOption[] = [
  {
    id: "model",
    category: "model",
    name: "Model",
    type: "select",
    currentValue: "sol",
    options: [
      { value: "sol", name: "6.1 Sol" },
      { value: "luna", name: "5.6 Luna" },
    ],
  },
  {
    id: "thinking",
    category: "thought_level",
    name: "Thinking",
    type: "select",
    currentValue: "off",
    options: [
      { value: "off", name: "Off" },
      { value: "high", name: "High" },
    ],
  },
];
function Draft() {
  const draft = useAcpDraftComposer({
    projectId: "selector-proof",
    workspace: "/work",
    initialEngine: "codex",
    configurationLabel: "配置",
    engineLabel: "Agent",
    retryLabel: "重试",
  });
  return <div>{draft.controls}</div>;
}
const client = {
  previewAcpConfig: vi.fn(
    async (_project: string, engine: AgentEngine, request: AcpConfigPreviewRequest) => {
      const model =
        engine === "claude" ? "opus" : (request.change?.value ?? request.values.model ?? "sol");
      return {
        values: { model, thinking: "off" },
        configOptions:
          engine === "claude"
            ? [{ ...options[0]!, currentValue: "opus", options: [{ value: "opus", name: "Opus" }] }]
            : options.map((option) =>
                option.id === "model" ? { ...option, currentValue: model } : option,
              ),
      };
    },
  ),
};
it("首次切换模型后可选择新模型的思考强度，切回时复用配置并清除旧选择", async () => {
  const cache = new QueryClient();
  await warmAcpPreviews(cache, ["codex"], async () => ({ values: { model: "sol" }, configOptions: options }));
  const previewAcpConfig = vi.fn(async () => ({
    values: { model: "luna", thinking: "low" },
    configOptions: [
      { ...options[0]!, currentValue: "luna" },
      { ...options[1]!, currentValue: "low", options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
      ] },
    ],
  }));
  function Composer() {
    const draft = useAcpDraftComposer({
      client: { previewAcpConfig },
      projectId: "model-switch",
      workspace: "/work",
      initialEngine: "codex",
      configurationLabel: "配置",
      engineLabel: "Agent",
      retryLabel: "重试",
    });
    return <>{draft.controls}{draft.trailingControls}<output>{JSON.stringify(draft.preview.values)}</output></>;
  }
  await using screen = await render(
    <QueryClientProvider client={cache}><Composer /></QueryClientProvider>,
  );
  const select = async (name: string, target: RegExp) => {
    await screen.getByRole("button", { name, exact: true }).click();
    await screen.getByRole("option", { name: target }).click();
  };
  const thinking = screen.getByRole("button", { name: "思考强度", exact: true });
  await expect.element(thinking).toHaveTextContent("关闭");
  await select("6.1 Sol", /5.6 Luna/);
  await expect.element(thinking).toHaveTextContent("低");
  await thinking.click();
  await screen.getByRole("menuitemradio", { name: "中", exact: true }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent('{"model":"luna","thinking":"medium"}');
  await select("5.6 Luna", /6.1 Sol/);
  await expect.element(thinking).toHaveTextContent("关闭");
  await select("6.1 Sol", /5.6 Luna/);
  await expect.element(thinking).toHaveTextContent("低");
  await expect.element(screen.getByRole("status")).toHaveTextContent('{"model":"luna"}');
  expect(previewAcpConfig).toHaveBeenCalledExactlyOnceWith(
    "model-switch", "codex", { values: {}, change: { configId: "model", value: "luna" } }, expect.anything(),
  );
  await screen.unmount();
  cache.clear();
});

it("CodeFree O 模型未返回时仍可选择其他 Agent 的模型", async () => {
  const resolve = vi.fn();
  await using screen = await render(
    <AcpModelSelector
      engine="acp-codefree-o"
      engines={["acp-codefree-o", "codex"]}
      options={[]}
      disabled
      loadingCurrent
      label="CodeFree O / 选择模型"
      error={null}
      loadOptions={() => Promise.resolve(options)}
      onSelect={resolve}
    />,
  );
  await screen.getByRole("button", { name: "CodeFree O / 选择模型" }).click();
  await screen.getByRole("tab", { name: "Codex", exact: true }).click();
  const model = screen.getByRole("option", { name: /6\.1 Sol/ });
  await expect.element(model).toHaveAttribute("aria-disabled", "false");
  await model.click();
  expect(resolve).toHaveBeenCalledWith("codex", "model", "sol");
});

it("重开模型浮层并切回 CodeFree O 时跨工作区复用启动读取", async () => {
  const previewAcpConfig = vi.fn(async () => ({ values: { model: "sol" }, configOptions: options }));
  const cache = new QueryClient();
  function CachedDraft({workspace}: {workspace: string}) {
    return useAcpDraftComposer({
      projectId: "preview-cache", workspace,
      initialEngine: "codex", configurationLabel: "配置", engineLabel: "Agent", retryLabel: "重试",
    }).controls;
  }
  const view = (workspace: string) => (
    <QueryClientProvider client={cache}>
      <SelectedEnginesContext value={["codex", "acp-codefree-o"]}>
        <CachedDraft workspace={workspace} />
      </SelectedEnginesContext>
    </QueryClientProvider>
  );
  await warmAcpPreviews(cache, ["codex", "acp-codefree-o"], previewAcpConfig);
  await using screen = await render(view("/work/a"));
  const browse = async () => {
    await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
    await screen.getByRole("tab", { name: "codefree-o", exact: true }).click();
    await expect.element(screen.getByRole("option", { name: /6.1 Sol/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  };
  try {
    await browse();
    await browse();
    expect(previewAcpConfig).toHaveBeenCalledTimes(2);
    await screen.rerender(view("/work/b"));
    await browse();
    expect(previewAcpConfig).toHaveBeenCalledTimes(2);
    await screen.rerender(view("/work/a"));
    await browse();
    expect(previewAcpConfig).toHaveBeenCalledTimes(2);
    await invalidateAcpPreviews(cache, "acp-codefree-o");
    await browse();
    await expect.poll(() => previewAcpConfig.mock.calls.length).toBe(3);
  } finally {
    await screen.unmount();
    cache.clear();
  }
});
it("合并 Agent 与模型入口，保留原始模型值并支持搜索和收藏", async () => {
  sessionStorage.clear();
  localStorage.removeItem("codexly:acp-model-favorites:v1");
  const cache = new QueryClient();
  await warmAcpPreviews(cache, ["codex", "claude"], (engine) => client.previewAcpConfig("temporary", engine, { values: {} }));
  await using screen = await render(
    <QueryClientProvider client={cache}>
    <SelectedEnginesContext value={["codex", "claude"]}>
      <Draft />
    </SelectedEnginesContext>
    </QueryClientProvider>,
  );
  await expect
    .element(screen.getByRole("button", { name: "6.1 Sol", exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
  expect(document.querySelector("[cmdk-group-heading]")).toBeNull();
  await screen.getByRole("button", { name: "收藏 5.6 Luna", exact: true }).click();
  await screen.getByRole("tab", { name: "收藏", exact: true }).click();
  await expect.element(screen.getByRole("option", { name: /5.6 Luna/ })).toBeVisible();
  await screen.getByRole("option", { name: /5.6 Luna/ }).click();
  const selectedModel = screen.getByRole("button", { name: "5.6 Luna", exact: true });
  await expect.element(selectedModel.getByText("5.6 Luna", { exact: true })).toBeVisible();
  await selectedModel.click();
  await screen.getByRole("tab", { name: "Claude", exact: true }).click();
  await screen.getByRole("option", { name: /Opus/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "Opus", exact: true }))
    .toBeVisible();
  await screen.unmount();
  cache.clear();
});

it("历史会话锁定 Agent，搜索支持键盘选取，配置入口打开 ACP 设置", async () => {
  const onSelect = vi.fn();
  const openSettings = vi.fn();
  await using screen = await render(
    <AcpComposerSettingsContext value={openSettings}>
      <AcpModelSelector
        engine="codex"
        engines={["codex", "claude"]}
        options={options}
        disabled={false}
        error={null}
        locked
        onSelect={onSelect}
      />
    </AcpComposerSettingsContext>,
  );
  await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
  await expect
    .element(screen.getByRole("tab", { name: "Claude", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("combobox").fill("Luna");
  await expect.element(screen.getByRole("option", { name: /6.1 Sol/ })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /收藏 6.1 Sol/ }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(onSelect).toHaveBeenCalledWith("codex", "model", "luna");
  await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
  await screen.getByRole("button", { name: "配置 Agent", exact: true }).click();
  expect(openSettings).toHaveBeenCalledOnce();
  await screen.unmount();
});
it.each([
  { width: 360, theme: "light" },
  { width: 1280, theme: "light" },
  { width: 360, theme: "dark" },
  { width: 1280, theme: "dark" },
])("$width px $theme 工具栏思考在发送左侧，模型列表保持视口边界", async ({ width, theme }) => {
  document.documentElement.dataset.theme = theme;
  await page.viewport(width, 800);
  await using screen = await render(
    <AcpComposerSettingsContext value={vi.fn()}>
      <div className="bg-content p-3 text-foreground" style={{ marginTop: 400 }}>
        <ComposerToolbar
          leading={<span>+</span>}
          model={
            <AcpModelSelector
              engine="codex"
              engines={["codex", "claude"]}
              options={options}
              disabled={false}
              error={null}
              onSelect={vi.fn()}
            />
          }
          moreLabel="更多"
          title="配置"
          items={[
            {
              id: "acp-reasoning",
              label: "思考",
              pinned: true,
              trailing: true,
              control: (
                <AcpComposerReasoning
                  options={options}
                  disabled={false}
                  error={null}
                  label="输入配置"
                  onChange={vi.fn()}
                />
              ),
            },
          ]}
          actions={<button type="button">发送</button>}
        />
      </div>
    </AcpComposerSettingsContext>,
  );
  const thinking = screen.getByRole("button", { name: "思考强度", exact: true });
  // 翻译依照 Agent 原始名称映射；当前 Thinking 显示为“思考强度”。
  const leading = document.querySelector("[data-composer-leading]")!;
  expect(leading.textContent).not.toContain("关闭");
  const trailing = document.querySelector("[data-composer-trailing]")!;
  expect(trailing.textContent).toContain("关闭");
  expect(thinking.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    document.querySelector("[data-composer-actions]")!.getBoundingClientRect().left,
  );
  expect(document.querySelector("[data-composer-model]")?.textContent).toContain("6.1 Sol");
  await expect.element(thinking).toBeVisible();
  const trigger = screen.getByRole("button", { name: "6.1 Sol", exact: true });
  await userEvent.hover(screen.getByRole("button", { name: "发送", exact: true }));
  expect(getComputedStyle(trigger.element()).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  await userEvent.hover(trigger);
  await expect
    .poll(() => getComputedStyle(trigger.element()).backgroundColor, { timeout: 1500 })
    .not.toBe("rgba(0, 0, 0, 0)");
  await trigger.click();
  const dialog = screen.getByRole("dialog").element();
  expect(dialog.getBoundingClientRect().right).toBeLessThanOrEqual(width);
  expect(dialog.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
  await page.screenshot({ path: `../../test-results/acp-model-selector-${width}-${theme}.png` });
  await screen.unmount();
  delete document.documentElement.dataset.theme;
  await page.viewport(1440, 900);
});

it("浏览其他 Agent 仅按需读取，关闭浮层取消请求并忽略迟到结果", async () => {
  let signal: AbortSignal | undefined;
  let finish!: (options: readonly AcpConfigOption[]) => void;
  const loadOptions = vi.fn((_engine: AgentEngine, abort: AbortSignal) => {
    signal = abort;
    return new Promise<readonly AcpConfigOption[]>((resolve) => {
      finish = resolve;
    });
  });
  const select = vi.fn();
  await using screen = await render(
    <AcpModelSelector
      engine="codex"
      engines={["codex", "claude"]}
      options={options}
      disabled={false}
      error={null}
      onSelect={select}
      loadOptions={loadOptions}
    />,
  );
  expect(loadOptions).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
  await screen.getByRole("tab", { name: "Claude", exact: true }).click();
  await expect.poll(() => loadOptions.mock.calls.length).toBe(1);
  expect(select).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(signal?.aborted).toBe(true);
  finish(options);
  await expect
    .element(screen.getByRole("button", { name: "6.1 Sol", exact: true }))
    .toBeVisible();
  expect(select).not.toHaveBeenCalled();
  await screen.unmount();
});

it("切换缓存中的 Agent 后仍可提交，项目切换隔离选择", async () => {
  const cache = new QueryClient();
  await warmAcpPreviews(cache, ["codex", "claude"], () => Promise.resolve({ values: { model: "sol" }, configOptions: options }));
  function ScopedDraft({ projectId }: { projectId: string }) {
    const draft = useAcpDraftComposer({
      projectId,
      workspace: "/work",
      initialEngine: "codex",
      configurationLabel: "配置",
      engineLabel: "Agent",
      retryLabel: "重试",
    });
    return (
      <div>
        {draft.controls}
        <output data-testid="busy">{String(draft.isBusy)}</output>
      </div>
    );
  }
  const renderDraft = (projectId: string) => (
    <QueryClientProvider client={cache}><SelectedEnginesContext value={["codex", "claude"]}>
      <ScopedDraft projectId={projectId} />
    </SelectedEnginesContext></QueryClientProvider>
  );
  await using screen = await render(renderDraft("pending-scope-a"));
  await expect.element(screen.getByTestId("busy")).toHaveTextContent("false");
  await screen.getByRole("button", { name: "6.1 Sol", exact: true }).click();
  await screen.getByRole("tab", { name: "Claude", exact: true }).click();
  await screen.getByRole("option", { name: /6.1 Sol/ }).click();
  await expect.element(screen.getByTestId("busy")).toHaveTextContent("false");
  await screen.rerender(renderDraft("pending-scope-b"));
  await expect.element(screen.getByTestId("busy")).toHaveTextContent("false");
  await expect
    .element(screen.getByRole("button", { name: "6.1 Sol", exact: true }))
    .toBeVisible();
  await screen.unmount();
  cache.clear();
});

it.each([360, 1280])("%s px 配置工具栏保持紧凑且收起后仍可选择", async (width) => {
  await page.viewport(width, 800);
  const change = vi.fn();
  const controls: AcpConfigOption[] = [
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: "agent-full-access",
      options: [
        { value: "agent", name: "Auto review" },
        { value: "agent-full-access", name: "Full access" },
      ],
    },
    {
      id: "collaboration_mode",
      name: "Collaboration mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    },
    { id: "web-search", name: "Web search", type: "boolean", currentValue: false },
  ];
  await using screen = await render(
    <div className="bg-content p-3 text-foreground" style={{ marginTop: 400 }}>
      <ComposerToolbar
        leading={
          <button aria-label="添加图片或文件" type="button">
            +
          </button>
        }
        model={
          <AcpModelSelector
            engine="codex"
            options={options}
            disabled={false}
            error={null}
            onSelect={vi.fn()}
          />
        }
        items={[
          {
            id: "acp-config",
            label: "",
            control: (
              <AcpComposerLeading
                options={controls}
                disabled={false}
                error={null}
                label="输入配置"
                onChange={change}
              />
            ),
          },
        ]}
        moreLabel="更多"
        title="配置"
        actions={<button type="button">发送</button>}
      />
    </div>,
  );
  if (width === 360) await screen.getByRole("button", { name: "更多", exact: true }).click();
  const mode = screen.getByRole("button", { name: "权限模式", exact: true });
  await expect.element(mode).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  await page.screenshot({ path: `../../test-results/acp-compact-toolbar-${width}.png` });
  await mode.click();
  await screen.getByRole("menuitemradio", { name: "自动审核", exact: true }).click();
  expect(change).toHaveBeenCalledWith("mode", "agent");
  await screen.unmount();
  await page.viewport(1440, 900);
});

it("启动和补读均失败后，从其他任务返回新聊天仍恢复模型、思考和权限", async () => {
  const cache = new QueryClient();
  const empty = { configOptions: [], values: {} };
  const mode: AcpConfigOption = {
    id: "mode",
    name: "Mode",
    type: "select",
    currentValue: "agent",
    options: [
      { value: "agent", name: "Auto review" },
      { value: "agent-full-access", name: "Full access" },
    ],
  };
  const refresh = vi.fn<() => Promise<AcpConfigPreview | null>>(async () => ({
    configOptions: [...options, mode],
    values: { mode: "agent" },
  })).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  await warmAcpPreviews(cache, ["codex"], refresh, 1000, async () => empty);
  function Composer() {
    const draft = useAcpDraftComposer({
      projectId: "interrupted-startup",
      workspace: "/work",
      initialEngine: "codex",
      configurationLabel: "配置",
      engineLabel: "Agent",
      retryLabel: "重试",
    });
    return (
      <>
        {draft.leadingControls}
        {draft.controls}
        {draft.trailingControls}
        <output>{JSON.stringify(draft.preview.values)}</output>
      </>
    );
  }
  const view = (draft: boolean) => (
    <QueryClientProvider client={cache}>{draft ? <Composer /> : <div>其他任务</div>}</QueryClientProvider>
  );
  await using screen = await render(view(true));
  await expect.poll(() => refresh.mock.calls.length).toBe(2);
  await screen.rerender(view(false));
  // 其他任务只能提供模型目录，不能作为新聊天的默认配置。
  rememberAcpModelOptions(cache, "codex", options);
  await screen.rerender(view(true));
  await expect.element(screen.getByRole("button", { name: "6.1 Sol" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "思考强度" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "权限模式" })).toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("{}");
  cache.clear();
});
