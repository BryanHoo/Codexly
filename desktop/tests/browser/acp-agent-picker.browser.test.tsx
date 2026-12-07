import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { AcpAgentPicker } from "@codexly/ui/core/acp-catalog-settings";
import { Toaster } from "@codexly/ui/core/toaster";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

it.each([
  [
    true,
    "zh-CN",
    "ACP_REQUEST_FAILED",
    "ACP_AGENT_INSTALL_FAILED:ACP_NODE_NOT_FOUND",
    "未找到 Node.js",
  ],
  [false, "en", "ACP_AGENT_INSTALL_FAILED", "ACP_NPM_NOT_FOUND", "npm is missing"],
  [
    false,
    "zh-CN",
    "ACP_REQUEST_FAILED",
    "ACP_AGENT_INSTALL_FAILED:写入 Agent 安装目录失败：操作被系统拒绝（EPERM）",
    "检查安全软件的拦截记录",
  ],
  [
    false,
    "en",
    "ACP_AGENT_INSTALL_FAILED",
    "创建 Agent 安装目录失败：权限不足（EACCES）",
    "check that the account running CodeAgent can write to the Agent install folder",
  ],
  [
    true,
    "zh-CN",
    "ACP_AGENT_INSTALL_FAILED",
    "写入 Agent 安装目录失败：磁盘空间不足（ENOSPC）",
    "磁盘空间不足（ENOSPC）",
  ],
  [
    false,
    "zh-CN",
    "ACP_REQUEST_FAILED",
    "ACP_AGENT_INSTALL_FAILED:下载安装包失败：无法解析服务器地址（ENOTFOUND）",
    "无法解析服务器地址（ENOTFOUND）",
  ],
] as const)(
  "添加助手时显示具体失败原因，重新安装成功后清除提示（inline=%s）",
  async (inline, language, code, message, expected) => {
    const catalog: AcpAgentCatalogPage = {
      agents: [
        {
          engine: "codex",
          name: "Codex",
          description: "",
          installed: false,
          enabled: false,
          detected: false,
          environmentKeys: [],
        },
      ],
    };
    const onAdded = vi.fn();
    const installAcpAgent = vi
      .fn(() =>
        Promise.resolve({
          agents: catalog.agents.map((agent) => ({ ...agent, installed: true })),
        }),
      )
      .mockRejectedValueOnce(Object.assign(new Error(message), { code }));
    await using screen = await render(
      <QueryClientProvider client={new QueryClient()}>
        <Toaster />
        <AcpAgentPicker
          client={{ getAcpAgentCatalog: async () => catalog, installAcpAgent }}
          language={language}
          onAdded={onAdded}
          onPendingChange={() => undefined}
          inline={inline}
        />
      </QueryClientProvider>,
    );
    const install = screen.getByRole("button", {
      name: inline ? "安装 Codex" : language === "en" ? "Install" : "安装",
      exact: true,
    });
    await install.click();
    const feedback = inline
      ? screen.getByRole("alert")
      : page.getByText(expected, { exact: false });
    await expect.element(feedback).toHaveTextContent(expected);
    expect(onAdded).not.toHaveBeenCalled();
    if (!inline) await feedback.hover();
    const retry = inline
      ? install
      : page.getByRole("button", { name: language === "en" ? "Retry" : "重试", exact: true });
    await retry.click();
    await expect.poll(() => onAdded.mock.calls).toEqual([["codex"]]);
    await expect.element(feedback).not.toBeInTheDocument();
  },
);
