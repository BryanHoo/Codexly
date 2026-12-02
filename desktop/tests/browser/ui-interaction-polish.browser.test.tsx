import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";
import { EmptyTimeline } from "@codexly/ui/agent/empty-timeline";
import { AgentLocaleProvider } from "@codexly/ui/agent/locale";
import { Confirmation, ConfirmationActions, ConfirmationTitle } from "@codexly/ui/agent/confirmation";
import { Message, MessageActions, MessageContent, MessageCopyAction } from "@codexly/ui/agent/message";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

test.each([
  { theme: "light", width: 360 },
  { theme: "dark", width: 360 },
  { theme: "light", width: 1280 },
  { theme: "dark", width: 1280 },
] as const)(
  "空态建议芯片在明暗主题与宽窄屏无横向溢出且点击回传完整提示词（%o）",
  async ({ theme, width }) => {
    await page.viewport(width, 720);
    const previous = document.documentElement.dataset["theme"];
    document.documentElement.dataset["theme"] = theme;
    const onProjectChange = vi.fn();
    const onSelectSuggestion = vi.fn();
    try {
      const screen = await render(
        <div className="flex h-[680px] w-full flex-col bg-content">
          <EmptyTimeline
            labels={{
              conversation: "会话内容",
              emptyAfter: "中做些什么？",
              emptyBefore: "我们应该在",
              selectProject: "选择新聊天项目",
              suggestions: "快捷开始",
            }}
            onProjectChange={onProjectChange}
            onSelectSuggestion={onSelectSuggestion}
            options={[
              { id: "temporary", name: "聊天" },
              { id: "codexly", name: "Codexly" },
            ]}
            selectedOptionId="codexly"
            suggestions={[
              {
                id: "architecture",
                kind: "architecture",
                label: "理解项目架构",
                prompt: "请梳理当前项目的目录结构、核心模块与关键数据流。",
              },
              {
                id: "review",
                kind: "review",
                label: "审查未提交变更",
                prompt: "请审查当前仓库未提交的代码变更，指出潜在风险与改进建议。",
              },
            ]}
          />
        </div>,
      );

      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await userEvent.click(screen.getByRole("button", { name: "理解项目架构" }));
      expect(onSelectSuggestion).toHaveBeenCalledWith(
        "请梳理当前项目的目录结构、核心模块与关键数据流。",
      );

      await userEvent.selectOptions(screen.getByRole("combobox", { name: "选择新聊天项目" }), "temporary");
      expect(onProjectChange).toHaveBeenCalledWith("temporary");
    } finally {
      if (previous === undefined) delete document.documentElement.dataset["theme"];
      else document.documentElement.dataset["theme"] = previous;
    }
  },
);

test("MessageCopyAction 复制成功后短暂切换为对勾并更新无障碍名称，失败保持原态", async () => {
  let allowSuccess = false;
  const onCopy = vi.fn(() => Promise.resolve(allowSuccess));
  const screen = await render(
    <TooltipProvider>
      <Message from="assistant">
        <MessageContent>答复正文</MessageContent>
        <MessageActions>
          <MessageCopyAction
            copiedLabel="已复制"
            copyLabel="复制消息"
            onCopy={onCopy}
            timeout={120}
          />
        </MessageActions>
      </Message>
    </TooltipProvider>,
  );

  const button = screen.getByRole("button", { name: "复制消息" });
  await userEvent.click(button);
  expect(onCopy).toHaveBeenCalledTimes(1);
  expect(button.element().getAttribute("data-copied")).toBe("false");

  allowSuccess = true;
  await userEvent.click(button);
  await expect.element(screen.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(screen.getByRole("button", { name: "已复制" }).element().getAttribute("data-copied")).toBe(
    "true",
  );
  await expect.element(screen.getByRole("button", { name: "复制消息" })).toBeVisible();
});

test("Confirmation 待审批卡片呈现左侧状态引导线", async () => {
  const screen = await render(
    <AgentLocaleProvider translate={(key) => key}>
      <Confirmation approval={{ id: "approval-1" }} state="approval-requested">
        <ConfirmationTitle>执行测试命令</ConfirmationTitle>
        <ConfirmationActions />
      </Confirmation>
    </AgentLocaleProvider>,
  );

  const region = screen.container.querySelector<HTMLElement>(".agent-confirmation")!;
  expect(getComputedStyle(region).boxShadow).toContain("inset");
});
