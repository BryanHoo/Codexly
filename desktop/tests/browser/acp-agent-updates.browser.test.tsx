import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, useState, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { Toaster, toast } from "@codexly/ui/core/toaster";
import { codexlyClient } from "../../../apps/web/src/features/projects/project-queries.js";
import { EngineSetupGate as WebGate } from "../../../apps/web/src/features/provider-connection/components/engine-setup-gate.js";
import { WorkbenchSettingsPage as WebSettings } from "../../../apps/web/src/features/workbench/components/workbench-settings-page.js";
import { changeAppLanguage as webLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { nativeClient } from "../../src/features/projects/project-queries.js";
import { EngineSetupGate as DesktopGate } from "../../src/features/runtime/components/engine-setup-gate.js";
import { WorkbenchSettingsPage as DesktopSettings } from "../../src/features/workbench/components/workbench-settings-page.js";
import { changeAppLanguage as desktopLanguage } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";
import { render } from "./render-component.js";

const codex = {
  engine: "codex",
  name: "Codex",
  description: "",
  installed: true,
  enabled: true,
  detected: true,
  environmentKeys: [],
  canUpdate: true,
  installedVersion: "1.0.0",
} as const;
const antigravity = {
  ...codex,
  engine: "acp-antigravity-acp",
  name: "Google Antigravity",
  installedVersion: "1.5.25",
} as const;
const claude = { ...codex, engine: "claude", name: "Claude", enabled: false } as const;
const catalog = { agents: [codex, antigravity, claude] } satisfies AcpAgentCatalogPage;
const checkedCatalog = {
  agents: [
    { ...codex, updateVersion: "1.0.1" },
    { ...antigravity, updateVersion: "1.5.27" },
    { ...claude, updateVersion: "1.0.1" },
  ],
} satisfies AcpAgentCatalogPage;
const updated = {
  agents: [codex, { ...antigravity, installedVersion: "1.5.27" }, claude],
} satisfies AcpAgentCatalogPage;
const capabilities = {
  provider: "codex",
  runtime: "acp",
  feedback: { upload: false },
  goals: { clear: false, read: false, update: false },
  skills: { list: false, use: false },
  tasks: { fork: false, list: true, read: true, start: true },
  turns: { compact: false, interrupt: false, review: false, start: true, steer: false },
} as const;

for (const [platform, Gate, Settings, client, changeLanguage, width] of [
  ["web", WebGate, WebSettings, codexlyClient, webLanguage, 390],
  ["desktop", DesktopGate, DesktopSettings, nativeClient, desktopLanguage, 1280],
] as const) {
  it(`${platform} 后台检查一次并从通用提醒直接更新指定 Agent`, async () => {
    await page.viewport(width, 900);
    await changeLanguage("zh-CN");
    const checked = Promise.withResolvers<AcpAgentCatalogPage>();
    const pending = Promise.withResolvers<AcpAgentCatalogPage>();
    const query = new QueryClient();
    const checkUpdates = vi.fn(() => checked.promise);
    const update = vi.spyOn(client, "updateAcpAgent").mockReturnValue(pending.promise);
    vi.spyOn(client, "getCapabilities").mockResolvedValue(capabilities);
    vi.spyOn(client, "getAcpAgentCatalog").mockImplementation((options) =>
      options?.checkUpdates ? checkUpdates() : Promise.resolve(catalog),
    );
    vi.spyOn(client, "getAcpConfigCache").mockResolvedValue(null);
    vi.spyOn(client, "refreshAcpConfigCache").mockResolvedValue(null);
    vi.spyOn(client, "getAcpAgent").mockResolvedValue({
      engine: antigravity.engine,
      protocolVersion: 2,
      authMethods: [],
    });
    vi.spyOn(client, "getAcpAgentCatalogProgress").mockResolvedValue({ operations: [] });

    function Workspace() {
      const [globalSettingsSection, setGlobalSettingsSection] = useState<
        "acp" | "appearance" | null
      >(null);
      const context = {
        client,
        capabilities,
        access: {},
        appInfoQuery: {},
        appUpdateMutation: {},
        appUpdateProgressQuery: {},
        globalSettingsQuery: { error: null },
        globalSettingsSection,
        setGlobalSettingsSection,
      } as ComponentProps<typeof WebSettings>["context"] &
        ComponentProps<typeof DesktopSettings>["context"];
      return (
        <>
          <main>
            工作台已就绪
            <button
              onClick={() => {
                setGlobalSettingsSection("appearance");
              }}
            >
              打开设置
            </button>
          </main>
          <Settings context={context} projectToolsEnabled={false} />
        </>
      );
    }

    try {
      await using screen = await render(
        <StrictMode>
          <QueryClientProvider client={query}>
            <Gate>
              <Workspace />
            </Gate>
            <Toaster />
          </QueryClientProvider>
        </StrictMode>,
      );
      await expect.element(screen.getByText("工作台已就绪")).toBeVisible();
      await expect.poll(() => checkUpdates.mock.calls.length).toBe(1);
      if (platform === "desktop") {
        await screen.getByRole("button", { name: "打开设置" }).click();
      }
      const settings = page.getByRole("dialog", { name: "全局设置", exact: true });
      await expect.poll(() => settings.query() !== null).toBe(platform === "desktop");
      checked.resolve(checkedCatalog);
      const notice = page.getByRole("dialog", { name: "Google Antigravity 有可用更新" });
      await expect.element(notice.getByText("1.5.25 → 1.5.27")).toBeVisible();
      await expect.element(page.getByRole("dialog", { name: "Claude 有可用更新" })).not.toBeInTheDocument();
      const codexNotice = page.getByRole("dialog", { name: "Codex 有可用更新" });
      await notice.hover();
      await codexNotice.getByRole("button", { name: "关闭通知", exact: true }).click();
      await expect.element(codexNotice).not.toBeInTheDocument();
      expect(update).not.toHaveBeenCalled();

      await notice.getByRole("button", { name: "更新", exact: true }).click();
      await expect.element(page.getByRole("heading", { name: antigravity.name })).toBeVisible();
      await expect.element(page.getByText("正在检查更新", { exact: true })).toBeVisible();
      expect(update).toHaveBeenCalledExactlyOnceWith(
        antigravity.engine,
        expect.objectContaining({ idempotencyKey: expect.any(String) }),
      );
      expect(checkUpdates).toHaveBeenCalledOnce();

      pending.resolve(updated);
      await expect.element(page.getByText("已更新 Agent", { exact: true })).toBeVisible();
      await expect.element(page.getByText("v1.5.27", { exact: true })).toBeVisible();
      await expect.element(notice).not.toBeInTheDocument();
      await expect.element(codexNotice).not.toBeInTheDocument();
      expect(update).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      query.clear();
      toast.dismiss();
      localStorage.removeItem("codexly:acp-engine-setup:v1");
    }
  });
}
