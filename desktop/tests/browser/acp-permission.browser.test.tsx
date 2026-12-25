import { Conversation } from "@codexly/ui/agent/conversation";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "./render-component.js";
import type { PendingRequest } from "@codexly/protocol";
import { PendingRequestCard as WebCard } from "../../../apps/web/src/features/workbench/components/pending-request.js";
import { PendingRequestCard as DesktopCard } from "../../src/features/workbench/components/pending-request.js";
import { i18n } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";

vi.mock("../../../apps/web/src/features/notifications/action-notifications.js", () => ({
  notifyActionSuccess: vi.fn(),
  notifyActionError: vi.fn(),
}));
vi.mock("../../src/features/notifications/action-notifications.js", () => ({
  notifyActionSuccess: vi.fn(),
  notifyActionError: vi.fn(),
}));

const request: Extract<PendingRequest, { type: "tool_approval" }> = {
  type: "tool_approval",
  requestId: "request",
  projectId: "project",
  taskId: "task",
  turnId: "turn",
  itemId: "item",
  status: "pending",
  createdAt: "2026-11-10T00:00:00Z",
  expiresAt: null,
  toolName: "检查文件",
  input: { path: "src/index.ts", plan: "普通工具参数" },
  reason: null,
  availableDecisions: ["allow", "deny"],
  acpOptions: [
    { optionId: "once-a", name: "仅读取这个文件", kind: "allow_once" },
    { optionId: "once-b", name: "另一个单次选择", kind: "allow_once" },
    { optionId: "always-a", name: "始终允许此操作", kind: "allow_always" },
    { optionId: "reject-a", name: "本次拒绝此操作", kind: "reject_once" },
    { optionId: "reject-b", name: "始终拒绝此操作", kind: "reject_always" },
  ],
};
for (const [platform, Card] of [
  ["web", WebCard],
  ["desktop", DesktopCard],
] as const) {
  it(`${platform}：原样呈现所有 ACP 选项，同类选择保留精确 optionId 和独立幂等键`, async () => {
    const onResolve = vi.fn().mockRejectedValue(new Error("offline"));
    await using screen = await render(<Card request={request} interactive onResolve={onResolve} />);
    await expect.element(screen.getByText(/"path": "src\/index.ts"/u)).toBeVisible();
    for (const option of request.acpOptions!)
      await expect
        .element(screen.getByRole("button", { name: option.name, exact: true }))
        .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "允许", exact: true }))
      .not.toBeInTheDocument();
    expect(document.activeElement?.tagName).not.toBe("BUTTON");
    const first = screen.getByRole("button", { name: "仅读取这个文件", exact: true });
    await first.click();
    await expect.element(first).toBeEnabled();
    expect(onResolve).toHaveBeenLastCalledWith(
      request,
      { decision: "allow", optionId: "once-a" },
      expect.any(String),
    );
    const key = onResolve.mock.calls[0]![2];
    await first.click();
    await expect.element(first).toBeEnabled();
    expect(onResolve.mock.calls[1]![2]).toBe(key);
    await screen.getByRole("button", { name: "另一个单次选择", exact: true }).click();
    await expect.element(first).toBeEnabled();
    expect(onResolve.mock.calls[2]![1]).toEqual({ decision: "allow", optionId: "once-b" });
    expect(onResolve.mock.calls[2]![2]).not.toBe(key);
    await screen.getByRole("button", { name: "始终允许此操作", exact: true }).click();
    await expect.element(first).toBeEnabled();
    expect(onResolve.mock.calls[3]![1]).toEqual({ decision: "allow", optionId: "always-a" });
    await screen.getByRole("button", { name: "始终拒绝此操作", exact: true }).click();
    await expect.element(first).toBeEnabled();
    expect(onResolve.mock.calls[4]![1]).toEqual({ decision: "deny", optionId: "reject-b" });
    await screen.unmount();
  });
  it(`${platform}：计划审批跟随界面语言，长正文可滚动并保留原始审批动作`, async () => {
    await i18n.changeLanguage("zh-CN");
    await page.viewport(390, 720);
    const planRequest = {
      ...request,
      itemId: "acp:tool:plan-review:plan-1",
      toolName: "Implement this plan?",
      input: {
        plan: [
          "# 桌面迁移方案",
          "",
          "## 实施顺序",
          "",
          ...Array.from({ length: 24 }, (_, index) => `${index + 1}. 验证迁移步骤 ${index + 1}`),
          "",
          "[参考文档](https://example.com/plan)",
        ].join("\n"),
      },
      acpOptions: [
        { optionId: "implement_plan", name: "Yes, implement this plan", kind: "allow_once" },
        {
          optionId: "revise_plan",
          name: "No, and tell Codex what to do differently",
          kind: "reject_once",
        },
      ],
    } satisfies PendingRequest;
    const onResolve = vi.fn().mockResolvedValue(undefined);
    await using screen = await render(
      <div style={{ marginInline: 24, display: "flex", height: 640, flexDirection: "column" }}>
        <header>任务标题</header>
        <Conversation conversationId="plan-review" aria-label="对话">
          <div style={{ height: 200 }} />
          <Card request={planRequest} interactive onResolve={onResolve} />
        </Conversation>
        <input aria-label="后续要求" />
      </div>,
    );
    await expect.element(screen.getByRole("button", { name: "实施此计划" }), { timeout: 2500 })
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "要求 Codex 修改计划" })).toBeEnabled();
    await expect.element(screen.getByText("计划审批", { exact: true })).toBeVisible();
    const heading = screen.getByRole("heading", { name: "桌面迁移方案" });
    await expect.element(heading).toBeVisible();
    const preview = screen.getByRole("region", { name: /^(计划|Plan)$/u }).element();
    expect(preview.scrollHeight).toBeGreaterThan(preview.clientHeight);
    expect(getComputedStyle(preview).overflowY).toBe("auto");
    await expect.element(screen.getByRole("listitem").last()).toHaveTextContent("验证迁移步骤 24");
    preview.scrollTop = 60;
    const expand = screen.getByRole("button", { name: "放大预览计划" });
    await expand.click();
    const dialog = page.getByRole("dialog", { name: "计划" });
    await expect.element(dialog.getByRole("heading", { name: "桌面迁移方案" })).toBeVisible();
    expect(preview.closest("[inert]")).not.toBeNull();
    const timeline = preview.closest('[data-slot="message-scroller"]')!;
    const bounds = timeline.getBoundingClientRect();
    await expect.poll(() => dialog.element().getBoundingClientRect().toJSON()).toEqual(bounds.toJSON());
    expect(bounds.top).toBeGreaterThanOrEqual(screen.getByText("任务标题").element().getBoundingClientRect().bottom);
    const composer = screen.getByRole("textbox", { name: "后续要求" });
    await composer.fill("调整步骤");
    await expect.element(composer).toHaveValue("调整步骤");
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "还原计划预览" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(expand).toHaveFocus();
    expect(preview.scrollTop).toBe(60);
    await expand.click();
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    expect(onResolve).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "参考文档" }).click();
    await expect.element(screen.getByRole("link", { name: /example\.com\/plan/u }))
      .toHaveAttribute("href", "https://example.com/plan");

    await i18n.changeLanguage("en");
    const toggle = screen.getByRole("button", { name: "Plan", exact: true });
    const approve = screen.getByRole("button", { name: "Yes, implement this plan" });
    const reject = screen.getByRole("button", { name: "No, and tell Codex what to do differently" });
    await expect.element(screen.getByText("Plan approval", { exact: true })).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(approve).toBeVisible();
    expect(approve.element().getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
    await toggle.click();
    await expect.element(heading).not.toBeInTheDocument();
    await expect.element(reject).toBeEnabled();
    await approve.click();
    expect(onResolve).toHaveBeenCalledWith(
      planRequest,
      { decision: "allow", optionId: "implement_plan" },
      expect.any(String),
    );
  });
  it(`${platform}：队列、过期与提交中的请求不允许再次授权`, async () => {
    let resolve!: () => void;
    const onResolve = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    await using screen = await render(
      <Card request={request} interactive={false} onResolve={onResolve} />,
    );
    const button = screen.getByRole("button", { name: "始终允许此操作", exact: true });
    await expect.element(button).toBeDisabled();
    await screen.rerender(<Card request={request} interactive onResolve={onResolve} />);
    await button.click();
    await expect.element(button).toBeDisabled();
    expect(onResolve).toHaveBeenCalledTimes(1);
    await screen.rerender(
      <Card request={{ ...request, status: "expired" }} interactive onResolve={onResolve} />,
    );
    await expect.element(button).not.toBeInTheDocument();
    resolve();
    await screen.unmount();
  });
}
