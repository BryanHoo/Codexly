import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AcpConfigPreview } from "@codexly/protocol";
import type { AcpDraftDelivery } from "@codexly/frontend-core/acp-draft-binding";
import { useAcpDraftComposer } from "@codexly/ui/core/acp-draft-composer";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { expect, it } from "vitest";
import { render } from "./render-component.js";
import { warmAcpPreviews } from "../../../packages/ui/src/core/acp-preview-cache.js";
import "../../src/shared/styles/globals.css";

const engines = ["acp-codefree-o", "acp-antigravity-acp"] as const;
const workspace = "/work";
const projectId = "draft-agent-isolation";
const legacyKey = `codexly:acp-draft:v1:${JSON.stringify([projectId, "draft"])}`;
const request = { text: "保留草稿" };

function Draft({ onRetry }: { onRetry: (delivery: AcpDraftDelivery) => void }) {
  const draft = useAcpDraftComposer({
    projectId,
    workspace,
    initialEngine: "acp-codefree-o",
    configurationLabel: "配置",
    engineLabel: "Agent",
    retryLabel: "重试",
  });
  return (
    <>
      {draft.controls}
      <output>{JSON.stringify(draft.preview.values)}</output>
      <button
        type="button"
        disabled={draft.isBusy}
        onClick={() => {
          void draft
            .submit(request, undefined, (delivery) => {
              onRetry(delivery);
              return Promise.reject(new Error("测试重试"));
            })
            .catch(() => undefined);
        }}
      >
        重试发送
      </button>
    </>
  );
}

function preview(name: string, value: string): AcpConfigPreview {
  return {
    values: { model: value },
    configOptions: [
      {
        id: "model",
        name: "模型",
        type: "select",
        currentValue: value,
        options: [{ name, value }],
      },
    ],
  };
}

it("CodeFree O 首发回执未知时仍可切换 Antigravity，并可切回原 Agent 重试", async () => {
  const cache = new QueryClient();
  await warmAcpPreviews(cache, engines, async (engine) =>
    engine === engines[0] ? preview("GLM-5.3", "glm") : preview("Gemini 4 Neon", "neon"),
  );
  // 模拟旧版本留下的首发恢复记录，两个 Agent 使用相同的配置项 ID。
  sessionStorage.setItem(
    legacyKey,
    JSON.stringify({
      version: 1,
      identity: JSON.stringify([engines[0], workspace]),
      values: { model: "glm", permission: true },
      attempt: {
        key: "codefree-first",
        creationKey: "codefree-first",
        overrides: true,
        fingerprint: JSON.stringify([
          request,
          [
            ["model", "glm"],
            ["permission", true],
          ],
        ]),
      },
    }),
  );
  const deliveries: AcpDraftDelivery[] = [];
  try {
    await using screen = await render(
      <QueryClientProvider client={cache}>
        <SelectedEnginesContext value={engines}>
          <Draft onRetry={(delivery) => deliveries.push(delivery)} />
        </SelectedEnginesContext>
      </QueryClientProvider>,
    );
    const codefree = screen.getByRole("button", { name: "codefree-o / GLM-5.3" });
    await codefree.click();
    await screen.getByRole("tab", { name: "antigravity", exact: true }).click();
    const model = screen.getByRole("option", { name: "Gemini 4 Neon" });
    await expect.element(model).toHaveAttribute("aria-disabled", "false");
    await model.click();
    await expect.element(screen.getByRole("status")).toHaveTextContent('{"model":"neon"}');
    const retry = screen.getByRole("button", { name: "重试发送" });
    await retry.click();
    await expect
      .poll(() => deliveries[0])
      .toMatchObject({
        key: expect.any(String),
        creationKey: expect.any(String),
        overrides: true,
        values: { model: "neon" },
      });
    const antigravity = deliveries[0];
    expect(antigravity?.key).toBe(antigravity?.creationKey);
    expect(antigravity?.key).not.toBe("codefree-first");

    await screen.getByRole("button", { name: "antigravity / Gemini 4 Neon" }).click();
    await screen.getByRole("tab", { name: "codefree-o", exact: true }).click();
    await screen.getByRole("option", { name: "GLM-5.3" }).click();
    await expect.element(codefree).toBeVisible();
    await retry.click();
    await expect
      .poll(() => deliveries[1])
      .toEqual({
        key: "codefree-first",
        creationKey: "codefree-first",
        overrides: true,
        values: { model: "glm", permission: true },
      });
    await codefree.click();
    await screen.getByRole("tab", { name: "antigravity", exact: true }).click();
    await screen.getByRole("option", { name: "Gemini 4 Neon" }).click();
    await retry.click();
    await expect.poll(() => deliveries[2]).toEqual(antigravity);
  } finally {
    sessionStorage.clear();
    cache.clear();
  }
});
