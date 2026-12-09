import "../../src/shared/styles/globals.css";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";

import { appInfoQueryOptions } from "../../src/features/projects/app-update-query-options.js";
import { GlobalSettingsAbout } from "../../src/features/settings/components/global-settings-about.js";
import { i18n } from "../../src/i18n/i18n.js";
import type { AppInfoResponse } from "../../src/protocol/index.js";
import { render } from "./render-component.js";

const native = vi.hoisted(() => ({ getAppInfo: vi.fn(), setAutomaticAppUpdate: vi.fn() }));
vi.mock("../../src/features/projects/project-query-contracts.js", () => ({ nativeClient: native }));

const info: AppInfoResponse = {
  appVersion: "0.61.0",
  automaticUpdate: "download",
  canInstallUpdate: true,
  changelogUrl: "https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md",
  checkedAt: 1_700_000_000,
  latestVersion: "0.62.0",
  releaseNotes: "更新内容",
  releaseNotesVersion: "0.62.0",
  repositoryUrl: "https://github.com/BryanHoo/Codexly",
  status: "ready",
  updateAvailable: true,
};

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.changeLanguage("zh-CN");
});

function aboutView(appInfo: AppInfoResponse, onUpdate = vi.fn().mockResolvedValue(undefined)) {
  native.getAppInfo.mockResolvedValue(appInfo);
  function About() {
    const { data } = useQuery(appInfoQueryOptions());
    return (
      <GlobalSettingsAbout
        {...(data ? { appInfo: data } : {})}
        activeSection="about"
        error={null}
        isPending={!data}
        onExportDiagnostics={vi.fn()}
        onRetry={vi.fn()}
        onUpdate={onUpdate}
      />
    );
  }

  return (
    <QueryClientProvider client={new QueryClient()}>
      <About />
    </QueryClientProvider>
  );
}

it("saves the automatic update choice", async () => {
  native.setAutomaticAppUpdate.mockResolvedValue(undefined);
  await using view = await render(aboutView({ ...info, status: "available" }));
  const mode = view.getByRole("combobox", { name: "自动更新" });
  await expect.element(mode).toHaveValue("download");
  expect(mode.element().getBoundingClientRect().width).toBeLessThanOrEqual(176);
  await expect
    .element(view.getByRole("option", { name: "自动下载，重启时安装" }))
    .toBeInTheDocument();
  await mode.selectOptions("restart");
  await expect.element(mode).toBeEnabled();
  await expect.element(mode).toHaveValue("restart");
  expect(native.setAutomaticAppUpdate).toHaveBeenCalledExactlyOnceWith("restart");
});

it("installs the staged version using the restart action", async () => {
  const onUpdate = vi.fn().mockResolvedValue(undefined);
  await using view = await render(aboutView({ ...info, automaticUpdate: "restart" }, onUpdate));
  await expect.element(view.getByText("已下载 0.62.0，等待安装")).toBeVisible();
  await view.getByRole("button", { name: "重启并安装" }).click();
  expect(onUpdate).toHaveBeenCalledExactlyOnceWith("0.62.0", expect.any(Function));
});

it("offers only check preferences for builds that use an external installer", async () => {
  await using view = await render(
    aboutView({
      ...info,
      automaticUpdate: "restart",
      canInstallUpdate: false,
      status: "available",
    }),
  );
  await expect.element(view.getByRole("combobox", { name: "自动更新" })).toHaveValue("notify");
  await expect.element(view.getByRole("option", { name: /自动下载/ })).not.toBeInTheDocument();
  await expect.element(view.getByRole("button", { name: "下载安装包" })).toBeVisible();
});
