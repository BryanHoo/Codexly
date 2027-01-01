import { renderToReadableStream } from "react-dom/server";
import type { AcpAgentCatalogPage, AppInfoResponse, AgentModel } from "@codexly/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

import { changeAppLanguage } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { GlobalSettingsPage } from "@codexly/workbench/views/global-settings-page";
import {
  AcpDefaultSettings,
  acpDefaultSettingsLabels,
} from "@codexly/ui/core/acp-default-settings";
import { SettingsField, SettingsSelect } from "@codexly/workbench/views/global-settings-fields";
import {
  resolveGlobalSettingsModel,
  createFallbackSettings,
} from "@codexly/workbench/global-settings-model";
import { CodexlyClient } from "@codexly/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { applyApprovalMode, deriveApprovalMode } from "@codexly/frontend-core/approval-mode";
import { GlobalSettingsAbout } from "@codexly/workbench/views/global-settings-about";

async function renderSettingsDialog(
  children: ReactNode,
  catalog?: AcpAgentCatalogPage,
): Promise<string> {
  const queryClient = new QueryClient();
  if (catalog) queryClient.setQueryData(["acp-agent-catalog"], catalog);
  for (const engine of ["codex", "acp-fixture"])
    queryClient.setQueryData(["acp-defaults", engine], {
      configOptions: [
        {
          id: "agent-model",
          name: "ACP 模型",
          type: "select",
          currentValue: "native",
          options: [{ value: "native", name: "原始模型" }],
        },
      ],
      defaults: {},
      unmappedLegacy: [],
      invalidDefaults: [],
    });
  const stream = await renderToReadableStream(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return new Response(stream).text();
}

const models: AgentModel[] = [
  {
    defaultReasoningEffort: "high",
    description: "复杂任务",
    displayName: "GPT-5.6 Sol",
    id: "gpt-5.6-sol",
    isDefault: true,
    supportedReasoningEfforts: [
      { description: "低", id: "low" },
      { description: "高", id: "high" },
    ],
  },
  {
    defaultReasoningEffort: "medium",
    description: "日常任务",
    displayName: "GPT-5.6 Terra",
    id: "gpt-5.6-terra",
    isDefault: false,
    supportedReasoningEfforts: [{ description: "中", id: "medium" }],
  },
];

vi.mock(
  "@codexly/workbench/views/global-settings-about",
  async (importOriginal) => await importOriginal(),
);

describe("GlobalSettingsPage", () => {
  beforeEach(async () => {
    await changeAppLanguage("zh-CN");
  });

  it.each(["agent", "provider", "personalization"] as const)(
    "旧入口 %s 重定向 ACP，且没有已安装助手时直接提供安装入口",
    async (initialSection) => {
      const markup = await renderSettingsDialog(
        <GlobalSettingsPage
          onExportDiagnostics={vi.fn()}
          client={new CodexlyClient()}
          initialSection={initialSection}
          apps={[]}
          error={new Error("Codex unavailable")}
          isPending={false}
          models={models}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onSave={vi.fn()}
        />,
        {
          // 预填已加载的目录，覆盖安装入口而非目录加载中的占位状态。
          agents: [
            {
              engine: "codex",
              name: "Codex",
              description: "Codex",
              installed: false,
              enabled: false,
              detected: false,
              environmentKeys: [],
            },
          ],
        },
      );
      expect(markup).toContain('aria-label="ACP"');
      expect(markup).toContain("添加 AI 助手");
      expect(markup).toContain('aria-label="安装 Codex"');
      expect(markup).not.toContain('aria-label="选择 Agent"');
      expect(markup).not.toContain("会话默认配置");
      expect(markup).not.toContain("Codex unavailable");
    },
  );

  it.each(["pending", "legacy"] as const)(
    "%s 下独立展示 Git 提交设置，仅旧运行时加载旧模型选择器",
    async (agentRuntime) => {
      const client = new CodexlyClient();
      const markup = await renderSettingsDialog(
        <GlobalSettingsPage
          onExportDiagnostics={vi.fn()}
          client={client}
          agentRuntime={agentRuntime}
          initialSection="git"
          apps={[]}
          error={null}
          isPending={false}
          models={models}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onSave={vi.fn()}
          settings={createFallbackSettings(models)}
        />,
      );
      expect(markup).toContain('id="settings-panel-git"');
      expect(markup).toContain('for="commitMessagePrompt"');
      expect(markup).toContain('for="taskTitlePrompt"');
      expect(markup.includes('aria-label="默认模型"')).toBe(agentRuntime === "legacy");
      expect(markup).toContain("辅助生成");
      expect(markup).toContain("留空时使用应用内置提示词");
      expect(markup).not.toContain('id="codex-global-instructions"');
    },
  );

  it("智能体设置只呈现 ACP 公布的原始控件，不添加厂商参数", async () => {
    const markup = await renderSettingsDialog(
      <AcpDefaultSettings
        client={new CodexlyClient()}
        engine="codex"
        Field={SettingsField}
        Select={SettingsSelect}
        labels={acpDefaultSettingsLabels["zh-CN"]}
      />,
    );
    expect(markup).toContain('aria-label="ACP 模型"');
    expect(markup).toContain("原始模型");
    expect(markup).not.toContain('type="number"');
    expect(markup).not.toContain('aria-label="沙箱模式"');
    expect(markup).not.toContain('aria-label="审批策略"');
  });

  it("将自动审核作为审批下拉框中的互斥选项", () => {
    const settings = { ...createFallbackSettings(models), sandboxMode: "read-only" as const };
    const automatic = applyApprovalMode(settings, "auto-review");

    expect(automatic).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxMode: "read-only",
    });
    expect(deriveApprovalMode(automatic)).toBe("auto-review");
    expect(applyApprovalMode(automatic, "never")).toMatchObject({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxMode: "read-only",
    });
  });

  it("renders all global defaults with accessible 项目 Agent 组件 selects", async () => {
    const markup = await renderSettingsDialog(
      <GlobalSettingsPage
        onExportDiagnostics={vi.fn()}
        client={new CodexlyClient()}
        apps={[
          { id: "visual-studio-code", kind: "editor", name: "Visual Studio Code" },
          { id: "system-default", kind: "system-default", name: "__SYSTEM_DEFAULT__" },
          { id: "finder", kind: "file-manager", name: "Finder" },
        ]}
        error={null}
        isPending={false}
        models={models}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        settings={{
          approvalPolicy: "on-request",
          approvalsReviewer: "auto_review",
          defaultAgent: "codex" as const,
          defaultModel: "gpt-5.6-terra",
          commitMessagePrompt: "突出用户可见影响。",
          modelContextWindow: null,
          defaultOpenAppId: "visual-studio-code",
          fastMode: true,
          followUpBehavior: "queue",
          model: "gpt-5.6-sol",
          pet: { enabled: false, selectedPetId: null },
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
        }}
      />,
    );

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-label="搜索设置"');
    expect(markup).toContain("常规");
    expect(markup).toContain("ACP");
    expect(markup).toContain('aria-label="默认打开方式"');
    for (const label of ["消息吸顶", "消息目录锚点"]) {
      expect(markup).toMatch(
        new RegExp(
          `<button(?=[^>]*role="switch")(?=[^>]*aria-label="${label}")(?=[^>]*aria-checked="false")[^>]*>`,
        ),
      );
    }
    expect(markup).not.toContain("__SYSTEM_DEFAULT__");
  });

  it("offers explicit logout only for LAN access", async () => {
    const markup = await renderSettingsDialog(
      <GlobalSettingsPage
        onExportDiagnostics={vi.fn()}
        client={new CodexlyClient()}
        accessMode="lan"
        initialSection="access"
        apps={[]}
        error={null}
        isPending={false}
        models={models}
        onClose={vi.fn()}
        onLogoutAccess={vi.fn()}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        settings={{
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          defaultAgent: "codex" as const,
          defaultModel: "gpt-5.6-sol",
          commitMessagePrompt: "",
          modelContextWindow: null,
          defaultOpenAppId: null,
          fastMode: false,
          followUpBehavior: "queue",
          model: "gpt-5.6-sol",
          pet: { enabled: false, selectedPetId: null },
          reasoningEffort: "high",
          sandboxMode: "workspace-write",
        }}
      />,
    );

    expect(markup).toContain("局域网访问");
    expect(markup).toContain("退出局域网访问");
    expect(markup).not.toContain('aria-label="快速模式"');
  });

  it("hides the default open application setting without host capabilities", async () => {
    const markup = await renderSettingsDialog(
      <GlobalSettingsPage
        onExportDiagnostics={vi.fn()}
        client={new CodexlyClient()}
        apps={[]}
        error={null}
        isPending={false}
        models={models}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        settings={createFallbackSettings(models)}
      />,
    );

    expect(markup).not.toContain('aria-label="默认打开方式"');
  });

  it("shows the Codexly version and available update without agent version rows", async () => {
    const appInfo: AppInfoResponse = {
      appVersion: "1.3.0",
      latestVersion: "1.4.0",
      releaseNotes: "### 新增\n\n- 添加在线更新。",
      status: "available" as const,
      updateAvailable: true,
    };
    const markup = await renderSettingsDialog(
      <GlobalSettingsAbout
        onExportDiagnostics={vi.fn()}
        activeSection="about"
        appInfo={appInfo}
        error={null}
        isPending={false}
        onRetry={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );

    expect(markup).toContain("关于");
    expect(markup).toContain("Codexly 版本");
    expect(markup).toContain("1.3.0");
    expect(markup).not.toContain("Codex 版本");
    expect(markup).toContain("发现新版本 1.4.0");
    expect(markup).toContain("检查更新");
    expect(markup).toContain("更新日志");
    expect(markup).toContain("更新到 1.4.0");
    // 检查入口位于动态操作之后，窄屏仅滚动动态操作；实际位置稳定性由跨浏览器用例验证。
    expect(markup.indexOf("更新到 1.4.0")).toBeLessThan(markup.indexOf("检查更新"));
    expect(markup).toContain(
      'class="flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto whitespace-nowrap"',
    );
    expect(markup).not.toContain('class="flex min-w-0 flex-col items-start gap-2 py-2"');
    expect(markup).toContain("https://github.com/BryanHoo/Codexly");
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain("下载来源");
    expect(markup).toContain("npm");
    expect(markup).toContain("联系我们");
    expect(markup).toContain("https://github.com/BryanHoo/Codexly/issues/new/choose");
    expect(markup).toContain('<section id="settings-panel-about">');
  });

  it("keeps About available when global settings fail to load", async () => {
    const markup = await renderSettingsDialog(
      <GlobalSettingsPage
        onExportDiagnostics={vi.fn()}
        client={new CodexlyClient()}
        appInfo={{
          appVersion: "1.3.0",
          latestVersion: "1.4.0",
          releaseNotes: "### 新增\n\n- 添加在线更新。",
          status: "available",
          updateAvailable: true,
        }}
        apps={[]}
        error={new Error("settings unavailable")}
        initialSection="about"
        isPending={false}
        models={models}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    expect(markup).toContain("Codexly 版本");
    expect(markup).not.toContain("加载全局设置失败");
  });

  it("shows updating, restart, and update-check failure states", async () => {
    const available: AppInfoResponse = {
      appVersion: "1.3.0",
      latestVersion: "1.4.0",
      releaseNotes: "### 新增\n\n- 添加在线更新。",
      status: "available",
      updateAvailable: true,
    };
    const updating = await renderSettingsDialog(
      <GlobalSettingsAbout
        onExportDiagnostics={vi.fn()}
        activeSection="about"
        appInfo={available}
        error={null}
        isPending={false}
        isUpdatePending
        onRetry={vi.fn()}
        onUpdate={vi.fn()}
        updateProgress={{ percent: 30, phase: "downloading" }}
      />,
    );
    const restartRequired = await renderSettingsDialog(
      <GlobalSettingsAbout
        onExportDiagnostics={vi.fn()}
        activeSection="about"
        appInfo={{
          ...available,
          status: "restart-required",
          updateAvailable: false,
        }}
        error={null}
        isPending={false}
        onRetry={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );
    const checkFailed = await renderSettingsDialog(
      <GlobalSettingsAbout
        onExportDiagnostics={vi.fn()}
        activeSection="about"
        appInfo={{
          ...available,
          latestVersion: null,
          status: "check-failed",
          updateAvailable: false,
        }}
        error={null}
        isPending={false}
        onRetry={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );

    expect(updating).toContain("正在更新");
    expect(updating).toContain("正在下载更新包");
    expect(updating).toContain('role="progressbar"');
    expect(updating).toContain('aria-valuenow="30"');
    expect(restartRequired).toContain("更新完成，重启 Codexly 后生效");
    expect(checkFailed).toContain("无法检查更新");
    expect(checkFailed).toContain("检查更新");
  });

  it("uses the selected model default when the previous effort is unavailable", () => {
    expect(resolveGlobalSettingsModel(models, "gpt-5.6-terra", "high")).toEqual({
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
    });
  });

  it("uses GPT-6 Luna as the fallback commit message model", () => {
    expect(createFallbackSettings(models).defaultModel).toBe("gpt-6-luna");
  });

  it("renders official Codex terminology in English without rewriting model data", async () => {
    await changeAppLanguage("en");
    try {
      const markup = await renderSettingsDialog(
        <GlobalSettingsPage
          onExportDiagnostics={vi.fn()}
          client={new CodexlyClient()}
          apps={[]}
          error={null}
          isPending={false}
          models={models}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onSave={vi.fn()}
          settings={{
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            defaultAgent: "codex" as const,
            defaultModel: "gpt-5.6-sol",
            commitMessagePrompt: "",
            modelContextWindow: null,
            defaultOpenAppId: null,
            fastMode: false,
            followUpBehavior: "queue",
            model: "gpt-5.6-sol",
            pet: { enabled: false, selectedPetId: null },
            reasoningEffort: "high",
            sandboxMode: "workspace-write",
          }}
        />,
      );

      expect(markup).toContain("Global settings");
      expect(markup).toContain("General");
      expect(markup).toContain("ACP");
      expect(markup).toContain("Follow-up messages");
      expect(markup).toContain('aria-label="Language"');
    } finally {
      await changeAppLanguage("zh-CN");
    }
  });
});

it("keeps diagnostic export available when version information fails", async () => {
  const markup = await renderSettingsDialog(
    <GlobalSettingsAbout
      onExportDiagnostics={vi.fn()}
      activeSection="about"
      error={new Error("offline")}
      isPending={false}
      onRetry={vi.fn()}
      onUpdate={vi.fn()}
    />,
  );
  expect(markup).toContain("导出诊断日志");
});
