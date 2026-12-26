import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AcpConfigPreview } from "@codexly/protocol";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { invalidateAcpPreviews, warmAcpPreviews } from "../../../packages/ui/src/core/acp-preview-cache.js";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

function Composer({ workspace = "/work" }: { workspace?: string }) {
  const draft = useAcpDraftComposer({
    projectId: "model-refresh", workspace, initialEngine: "codex",
    configurationLabel: "配置", engineLabel: "Agent", retryLabel: "重试",
  });
  return <>{draft.controls}<output>{JSON.stringify(draft.preview.values)}</output></>;
}

function preview(value: string, name: string): AcpConfigPreview {
  return {
    values: { model: value },
    configOptions: [{
      id: "model", name: "Model", type: "select", currentValue: value,
      options: [{ value, name }],
    }],
  };
}

it("重开模型浮层并切回 CodeFree O 时跨工作区复用启动读取", async () => {
  const previewAcpConfig = vi.fn(async () => preview("sol", "6.1 Sol"));
  const cache = new QueryClient();
  const view = (workspace: string) => (
    <QueryClientProvider client={cache}>
      <SelectedEnginesContext value={["codex", "acp-codefree-o"]}>
        <Composer workspace={workspace} />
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
    cache.clear();
  }
});

it("从 Codex 浏览空的 CodeFree O 标签时补读，选中前不改草稿", async () => {
  const cache = new QueryClient();
  const engines = ["codex", "acp-antigravity-acp", "acp-codefree-o"] as const;
  const response = Promise.withResolvers<AcpConfigPreview>();
  const refresh = vi.fn<() => Promise<AcpConfigPreview | null>>(() => response.promise).mockResolvedValueOnce(null);
  await warmAcpPreviews(cache, engines, async (engine) => {
    if (engine !== "acp-codefree-o") return preview("astra", "6.3 Astra");
    return refresh();
  });
  await using screen = await render(
    <QueryClientProvider client={cache}>
      <SelectedEnginesContext value={engines}>
        <Composer />
      </SelectedEnginesContext>
    </QueryClientProvider>,
  );
  try {
    await screen.getByRole("button", { name: "6.3 Astra" }).click();
    await screen.getByRole("tab", { name: "codefree-o" }).click();
    await expect.element(screen.getByText("正在加载模型…")).toBeVisible();
    await expect.element(screen.getByText("未找到模型")).not.toBeInTheDocument();
    response.resolve(preview("codefree/one", "One"));
    const model = screen.getByRole("option", { name: /One/ });
    await expect.element(model).toBeVisible();
    await expect.element(screen.getByText("{}")).toBeInTheDocument();
    await model.click();
    await expect.element(screen.getByRole("button", { name: "One" })).toBeVisible();
    await expect.element(screen.getByRole("status")).toHaveTextContent("codefree/one");
  } finally {
    cache.clear();
  }
});
