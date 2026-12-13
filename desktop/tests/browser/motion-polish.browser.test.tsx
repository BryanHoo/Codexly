import * as Popover from "radix-ui/popover";
import { describe, expect, it } from "vitest";
import { render } from "./render-component.js";
import { AppendOnlyTextBuffer } from "@codexly/frontend-core/append-only-text";
import { EmptyTimeline } from "@codexly/ui/agent/empty-timeline";
import { PromptInputCommand, PromptInputCommandItem } from "@codexly/ui/agent/prompt-input";
import { TurnGenerationStatus } from "@codexly/ui/agent/turn-generation-status";
import { Button } from "@codexly/ui/core/button";
import { Checkbox } from "@codexly/ui/core/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@codexly/ui/core/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@codexly/ui/core/hover-card";
import { SettingsDropdown } from "@codexly/ui/core/settings-dropdown";
import { Switch } from "@codexly/ui/core/switch";
import { MessageResponse } from "../../src/shared/components/agent/message-response.js";
import "../../src/shared/styles/globals.css";

describe("共享动效令牌与全系浮层转场", () => {
  it("在根节点提供统一的动效时长与物理缓动令牌", async () => {
    await using _rendered1 = await render(<div />);
    const style = getComputedStyle(document.documentElement);
    expect(style.getPropertyValue("--ui-motion-instant").trim()).not.toBe("");
    expect(style.getPropertyValue("--ui-motion-fast").trim()).not.toBe("");
    expect(style.getPropertyValue("--ui-motion-normal").trim()).not.toBe("");
    expect(style.getPropertyValue("--ui-motion-slow").trim()).not.toBe("");
    expect(style.getPropertyValue("--ui-ease-out").trim()).toContain("cubic-bezier");
    expect(style.getPropertyValue("--ui-ease-in").trim()).toContain("cubic-bezier");
    expect(style.getPropertyValue("--ui-ease-spring").trim()).toContain("cubic-bezier");
  });

  it("Radix DropdownMenu、HoverCard 与 Popover 浮层具备统一方向感知入场动画", async () => {
    await using screen = await render(
      <div className="p-8">
        <DropdownMenu modal={false} open>
          <DropdownMenuTrigger asChild>
            <button type="button">菜单</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>操作项</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <HoverCard open>
          <HoverCardTrigger asChild>
            <button type="button">预览</button>
          </HoverCardTrigger>
          <HoverCardContent>来源预览内容</HoverCardContent>
        </HoverCard>
        <Popover.Root open>
          <Popover.Trigger asChild>
            <button type="button">浮层</button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content data-testid="shared-popover">共享浮层内容</Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>,
    );

    const dropdown = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
    const hoverCard = document.querySelector<HTMLElement>('[data-slot="hover-card-content"]')!;
    const popover = screen.getByTestId("shared-popover").element() as HTMLElement;

    const expectedAnimation = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "none"
      : "ui-popover-in";

    expect(getComputedStyle(dropdown).animationName).toBe(expectedAnimation);
    expect(getComputedStyle(hoverCard).animationName).toBe(expectedAnimation);
    expect(getComputedStyle(popover).animationName).toBe(expectedAnimation);
  });

  it("Base UI SettingsDropdown 弹层具备过渡动效并尊重减弱动态效果", async () => {
    await using screen = await render(
      <div className="p-8">
        <SettingsDropdown
          label="模式"
          value="auto"
          onValueChange={() => undefined}
          options={[
            { value: "auto", label: "自动" },
            { value: "manual", label: "手动" },
          ]}
        />
      </div>,
    );

    await screen.getByRole("combobox", { name: "模式" }).click();
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Base UI 首帧定位测量后才释放过渡，等待定位稳定再断言实际合成层属性。
    await expect
      .poll(() => {
        const popup = document.querySelector<HTMLElement>('[data-slot="settings-select-popup"]');
        if (popup === null) return false;
        const transitionProperty = getComputedStyle(popup).transitionProperty;
        return reduced
          ? transitionProperty === "none"
          : transitionProperty.includes("opacity") && transitionProperty.includes("transform");
      })
      .toBe(true);
  });
});

describe("聊天流式输出与会话时间线动效", () => {
  it("流式代码块在实时输出时为代码行启用淡入动画，静态历史零动画", async () => {
    const buffer = new AppendOnlyTextBuffer("```ts\nconst a = 1;\nconst b = 2;");
    await using screen = await render(
      <MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />,
    );
    const codeBody = screen.container.querySelector<HTMLElement>(
      '[data-streamdown="code-block-body"]',
    );
    const codeLine = screen.container.querySelector<HTMLElement>("[data-streaming-code-line]");
    expect(codeBody?.dataset["streamingAnimating"]).toBe("true");
    expect(codeLine).not.toBeNull();
    const expectedAnimation = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "none"
      : "agent-code-line-reveal";
    expect(getComputedStyle(codeLine!).animationName).toBe(expectedAnimation);

    await screen.rerender(
      <MessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />,
    );
    const staticCodeBody = screen.container.querySelector<HTMLElement>(
      '[data-streamdown="code-block-body"]',
    );
    expect(staticCodeBody?.dataset["streamingAnimating"]).toBeUndefined();
    const staticLine = screen.container.querySelector<HTMLElement>("[data-streaming-code-line]");
    expect(staticLine ? getComputedStyle(staticLine).animationName : "none").toBe("none");
  });

  it("生成状态行与空时间线具备合成层入场与呼吸动效", async () => {
    const mockState = {
      turnsById: {
        t1: { status: "running" as const, startedAt: Date.now() - 2000, completedAt: null },
      },
      itemKeysByTurnId: { t1: [] as string[] },
      itemStoresByKey: new Map(),
      turnOutputRates: {},
    };
    const mockStore = {
      subscribe: () => () => undefined,
      getState: () => mockState,
    };
    await using screen = await render(
      <div>
        <TurnGenerationStatus
          store={mockStore}
          turnId="t1"
          engine="codex"
          generatingLabel="正在生成"
          toolCallsLabel={(count) => `${count} 次工具调用`}
        />
        <EmptyTimeline
          labels={{
            conversation: "对话",
            emptyBefore: "在",
            emptyAfter: "开始对话",
            selectProject: "选择项目",
            suggestions: "建议",
          }}
          options={[{ id: "p1", name: "Codexly" }]}
          selectedOptionId="p1"
          onProjectChange={() => undefined}
          onSelectSuggestion={() => undefined}
          suggestions={[{ id: "s1", kind: "write", label: "写代码", prompt: "帮我写代码" }]}
        />
      </div>,
    );

    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const statusRow = screen.container.querySelector<HTMLElement>("[data-turn-generation-status]")!;
    const engineIcon = screen.container.querySelector<HTMLElement>(
      '[data-slot="generation-engine-icon"]',
    )!;
    const emblem = screen.container.querySelector<HTMLElement>(
      '[data-slot="empty-timeline-emblem"]',
    )!;

    expect(statusRow).not.toBeNull();
    expect(engineIcon).not.toBeNull();
    expect(getComputedStyle(statusRow).animationName).toBe(reduced ? "none" : "ui-surface-rise");
    expect(getComputedStyle(engineIcon).animationName).toBe(reduced ? "none" : "ui-engine-breathe");
    expect(getComputedStyle(emblem).animationName).toBe(reduced ? "none" : "ui-surface-rise");
  });
});

describe("高频控件触感与微交互", () => {
  it("Button、Switch、Checkbox 与命令面板具备统一触感过渡与合成层入场", async () => {
    await using screen = await render(
      <div className="flex flex-col gap-3 p-4">
        <Button>主操作</Button>
        <Button variant="link">文字链接</Button>
        <Button variant="embedded">内嵌按钮</Button>
        <Switch aria-label="开关" defaultChecked />
        <Checkbox aria-label="复选" defaultChecked />
        <PromptInputCommand>
          <PromptInputCommandItem>斜杠命令</PromptInputCommandItem>
        </PromptInputCommand>
      </div>,
    );

    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const primaryButton = screen.getByRole("button", { name: "主操作" }).element() as HTMLElement;
    const linkButton = screen.getByRole("button", { name: "文字链接" }).element() as HTMLElement;
    const embeddedButton = screen.getByRole("button", { name: "内嵌按钮" }).element() as HTMLElement;
    const switchThumb = screen.container.querySelector<HTMLElement>('[data-slot="switch-thumb"]')!;
    const checkIndicator = screen.container.querySelector<HTMLElement>(
      '[data-slot="checkbox-indicator"]',
    )!;
    const commandSurface = screen.container.querySelector<HTMLElement>(
      "[data-prompt-input-command]",
    )!;

    expect(primaryButton.className).toContain("active:scale-[0.975]");
    expect(linkButton.className).not.toContain("active:scale-[0.975]");
    expect(embeddedButton.className).not.toContain("active:scale-[0.975]");
    expect(switchThumb).not.toBeNull();
    expect(switchThumb.className).toContain("ease-(--ui-ease-spring)");
    expect(getComputedStyle(checkIndicator).animationName).toBe(reduced ? "none" : "ui-check-pop");
    expect(getComputedStyle(commandSurface).animationName).toBe(
      reduced ? "none" : "ui-surface-rise",
    );
  });
});
