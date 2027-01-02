import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CodexlyClient, CodexlyMutationError } from "@codexly/client";
import type { WebAccessStatus } from "@codexly/protocol";
import { i18n } from "@codexly/workbench/i18n";
import { WorkbenchClientContext } from "@codexly/workbench/project-query-contracts";
import WebAccessSettings from "@codexly/workbench/views/web-access-settings";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import "../../../shared/styles/globals.css";

const local = {
  enabled: true,
  localUrl: "http://127.0.0.1:3210",
  lanPort: null,
  lanUrls: [],
  passwordSet: false,
  allowExternalFiles: false,
  workspaceRestricted: false,
  persistent: true,
  revision: "r1",
} satisfies WebAccessStatus;
const lan = {
  ...local,
  lanPort: 3211,
  lanUrls: ["http://192.168.1.2:3211"],
  passwordSet: true,
  revision: "r2",
};

async function setup(initial: WebAccessStatus, desktop = false) {
  await i18n.changeLanguage("zh-CN");
  const cache = new QueryClient();
  const client = new CodexlyClient();
  const read = vi.spyOn(client, "getWebAccess").mockResolvedValue(initial);
  const save = vi.spyOn(client, "updateWebAccess");
  const page = (
    <QueryClientProvider client={cache}>
      <WorkbenchClientContext.Provider value={client}>
        <WebAccessSettings desktop={desktop} />
      </WorkbenchClientContext.Provider>
    </QueryClientProvider>
  );
  return { cache, read, save, page };
}

it("桌面按需启停 Web，设置密钥失败后保留输入，重试成功后只缓存无密钥的状态", async () => {
  const { cache, save, page } = await setup({ enabled: false }, true);
  await using screen = await render(page);
  const service = screen.getByRole("switch", { name: "启动 Web 服务" });
  save
    .mockResolvedValueOnce(local)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(lan)
    .mockResolvedValueOnce({ enabled: false });
  await service.click();
  await expect.element(screen.getByText(local.localUrl)).toBeVisible();
  await screen.getByRole("button", { name: "设置密钥并开启" }).click();
  const input = screen.getByLabelText("新访问密钥", { exact: true });
  const submit = screen.getByRole("button", { name: "保存并开启局域网" });
  await input.fill("too-short");
  await expect.element(submit).toBeDisabled();
  await screen.getByRole("button", { name: "随机生成" }).click();
  await expect.element(submit).toBeEnabled();
  const password = (input.element() as HTMLInputElement).value;
  expect(password).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{16,128}$/u);
  await submit.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("操作失败");
  await expect.element(input).toHaveValue(password);
  await submit.click();
  await expect.element(screen.getByText(lan.lanUrls[0]!)).toBeVisible();
  expect(save).toHaveBeenLastCalledWith({ revision: "r1", password, lanEnabled: true });
  expect(JSON.stringify(cache.getQueriesData({}))).not.toContain(password);
  expect(cache.getMutationCache().getAll()).toHaveLength(0);
  await expect.element(input).not.toBeInTheDocument();
  await service.click();
  await expect.element(service).toHaveAttribute("aria-checked", "false");
  await expect.element(screen.getByText(local.localUrl)).not.toBeInTheDocument();
});

it("本机浏览器只修改文件授权，版本冲突后显示实际状态，重试使用新版本", async () => {
  const { read, save, page } = await setup(lan);
  await using screen = await render(page);
  const files = screen.getByRole("switch", { name: "允许访问工作区外的文件" });
  await expect.element(files).toHaveAttribute("aria-checked", "false");
  await expect
    .element(screen.getByRole("switch", { name: "启动 Web 服务" }))
    .not.toBeInTheDocument();
  read.mockResolvedValue({ ...lan, revision: "r3", lanPort: null, lanUrls: [] });
  save
    .mockRejectedValueOnce(
      new CodexlyMutationError(409, "", {
        code: "WEB_ACCESS_CONFLICT",
        message: "conflict",
        retryable: false,
      }),
    )
    .mockResolvedValueOnce({
      ...lan,
      revision: "r4",
      lanPort: null,
      lanUrls: [],
      allowExternalFiles: true,
    });
  await files.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("其他窗口已更改设置");
  await expect
    .element(screen.getByRole("switch", { name: "允许局域网访问" }))
    .toHaveAttribute("aria-checked", "false");
  await files.click();
  expect(save).toHaveBeenLastCalledWith({ revision: "r3", allowExternalFiles: true });
  await expect.element(files).toHaveAttribute("aria-checked", "true");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("工作区上限、临时配置和无可分享地址时均给出原因", async () => {
  const { page } = await setup({
    ...lan,
    workspaceRestricted: true,
    persistent: false,
    lanUrls: [],
  });
  await using screen = await render(page);
  await expect
    .element(screen.getByRole("switch", { name: "允许访问工作区外的文件" }))
    .toBeDisabled();
  await expect.element(screen.getByText(/启动时已限定工作区/u)).toBeVisible();
  await expect.element(screen.getByText(/本次运行中有效/u)).toBeVisible();
  await expect.element(screen.getByText(/已监听端口 3211/u)).toBeVisible();
});
