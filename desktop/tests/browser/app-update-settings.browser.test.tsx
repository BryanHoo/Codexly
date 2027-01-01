import "../../src/shared/styles/globals.css";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { beforeEach, expect, it, vi } from "vitest";

import { WorkbenchUpdatesProvider, useWorkbenchUpdates } from "@codexly/workbench/views/workbench-updates";
import { appInfoQueryKey, appInfoQueryOptions } from "@codexly/workbench/app-update-query-options";
import { GlobalSettingsAbout } from "@codexly/workbench/views/global-settings-about";
import { i18n } from "@codexly/workbench/i18n";
import type { AppInfoResponse } from "../../src/protocol/index.js";
import { render } from "./render-component.js";

const native = vi.hoisted(() => ({
  getDesktopAppInfo: vi.fn(),
  installDesktopUpdate: vi.fn(),
  setAutomaticAppUpdate: vi.fn(),
}));
vi.mock("../../src/platform/tauri/application-commands.js", () => native);

const info: AppInfoResponse = {
  appVersion: "0.61.0",
  automaticUpdate: "restart",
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

function aboutView(
  appInfo: AppInfoResponse,
  onUpdate = vi.fn().mockResolvedValue(undefined),
  client = new QueryClient(),
) {
  native.getDesktopAppInfo.mockResolvedValue(appInfo);
  function About() {
    const { data } = useQuery(appInfoQueryOptions({getAppInfo:native.getDesktopAppInfo}));
    return (
      <GlobalSettingsAbout
        {...(data ? { appInfo: data } : {})}
        activeSection="about"
        error={null}
        isPending={!data}
        onExportDiagnostics={vi.fn()}
        onAutomaticUpdate={native.setAutomaticAppUpdate}
        onRetry={vi.fn()}
        onUpdate={onUpdate}
      />
    );
  }

  return (
    <QueryClientProvider client={client}>
      <About />
    </QueryClientProvider>
  );
}

it("saves the automatic update choice", async () => {
  native.setAutomaticAppUpdate.mockResolvedValue(undefined);
  await using view = await render(
    aboutView({ ...info, automaticUpdate: "notify", status: "available" }),
  );
  const mode = view.getByRole("combobox", { name: "自动更新" });
  await expect.element(mode).toHaveValue("notify");
  expect(mode.element().getBoundingClientRect().width).toBeLessThanOrEqual(176);
  expect(view.getByRole("option").elements().map((option) => option.textContent)).toEqual([
    "后台下载，重启更新",
    "仅检查并提醒",
    "手动检查",
  ]);
  await mode.selectOptions("restart");
  await expect.element(mode).toBeEnabled();
  await expect.element(mode).toHaveValue("restart");
  expect(native.setAutomaticAppUpdate).toHaveBeenCalledExactlyOnceWith("restart");
});

it("replaces the check button with a background download status and keeps release notes available", async () => {
  await page.viewport(480, 900);
  const client = new QueryClient();
  await using view = await render(
    aboutView({ ...info, status: "downloading", updateAvailable: false }, undefined, client),
  );
  await expect.element(view.getByRole("status")).toHaveTextContent("正在后台下载");
  await expect.element(view.getByText("发现新版本 0.62.0")).toBeVisible();
  await expect.element(view.getByText(/你可以继续使用 Codexly/)).toBeVisible();
  await expect.element(view.getByRole("button", { name: "检查更新" })).not.toBeInTheDocument();
  await expect.element(view.getByRole("button", { name: "重启并安装" })).not.toBeInTheDocument();
  await expect.element(view.getByRole("button", { name: "更新日志" })).toBeEnabled();

  client.setQueryData(appInfoQueryKey, info);
  await expect.element(view.getByRole("button", { name: "重启并安装" })).toBeEnabled();
  await expect.element(view.getByRole("button", { name: "检查更新" })).toBeEnabled();
  await expect.element(view.getByText("正在后台下载")).not.toBeInTheDocument();
});

it("allows checking again or updating manually after a failed download", async () => {
  await using view = await render(aboutView({ ...info, status: "download-failed" }));
  await expect.element(view.getByText("后台下载失败")).toBeVisible();
  await expect.element(view.getByRole("button", { name: "检查更新" })).toBeEnabled();
  await expect.element(view.getByRole("button", { name: "更新到 0.62.0" })).toBeEnabled();
});

it("installs the staged version using the restart action", async () => {
  const onUpdate = vi.fn().mockResolvedValue(undefined);
  await using view = await render(aboutView(info, onUpdate));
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
  await expect.element(view.getByRole("option", { name: /后台下载/ })).not.toBeInTheDocument();
  await expect.element(view.getByRole("button", { name: "下载安装包" })).toBeVisible();
});

it("分屏共享系统安装状态，退出后释放未完成注册的监听器", async () => {
  const subscription = Promise.withResolvers<() => void>();
  const listeners = new Set<() => void>();
  const client = {getAppInfo: vi.fn(), getAppUpdateProgress: vi.fn(), installAppUpdate: vi.fn()};
  const getAppInfo = vi.fn().mockResolvedValue({...info, status:"downloading"});
  const updater = {
    getAppInfo,
    install: vi.fn(),
    subscribe: (notify:()=>void) => {
      listeners.add(notify);
      return subscription.promise;
    },
  };
  function Pane() {
    return <output>{useWorkbenchUpdates().appInfoQuery.data?.status}</output>;
  }
  await using view = await render(<QueryClientProvider client={new QueryClient()}>
    <WorkbenchUpdatesProvider client={client} native={updater}><Pane /><Pane /></WorkbenchUpdatesProvider>
  </QueryClientProvider>);
  await expect.poll(()=>view.getByText("downloading").elements().length).toBe(2);
  expect(listeners.size).toBe(1);
  getAppInfo.mockResolvedValue(info);
  for (const notify of listeners) notify();
  await expect.poll(()=>view.getByText("ready").elements().length).toBe(2);
  expect(client.getAppInfo).not.toHaveBeenCalled();
  expect(client.getAppUpdateProgress).not.toHaveBeenCalled();
  await view.unmount();
  subscription.resolve(()=>listeners.clear());
  await expect.poll(()=>listeners.size).toBe(0);
});
