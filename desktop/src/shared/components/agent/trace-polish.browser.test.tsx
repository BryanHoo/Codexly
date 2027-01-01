import { useState } from "react";
import { expect, it } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { Tool, ToolBody, ToolHeader } from "@codexly/workbench/views/tool";
import "../../styles/globals.css";

it("使用状态图标并保留可访问状态，标题不重复显示完成前缀", async () => {
  await using screen = await render(
    <Tool>
      <ToolHeader state="output-available" title="检查工作区" />
    </Tool>,
  );
  const trigger = screen.getByRole("button");
  expect((trigger.element() as HTMLElement).innerText).toBe("检查工作区");
  expect(trigger.element().querySelector(".lucide-circle-check")).not.toBeNull();
  expect(trigger.element().getAttribute("aria-label")).toMatch(/检查工作区/);
});

it("收起详情保留退出过渡，结束后卸载输出", async () => {
  await using screen = await render(
    <>
      {/* 延长测试内的退出动画并手动结束，避免繁忙 WebKit 错过短暂过渡窗口。 */}
      <style>{'.agent-trace-content[data-state="closed"] { animation-duration: 60s !important; }'}</style>
      <Tool defaultOpen>
        <ToolHeader state="output-available" title="命令输出" />
        <ToolBody>
          <div data-heavy-output="" style={{ height: 120 }}>
            详细输出
          </div>
        </ToolBody>
      </Tool>
    </>
  );
  const initialContent = screen.container.querySelector<HTMLElement>(
    '[data-slot="trace-collapsible-content"]',
  )!;
  // Radix 首次挂载会临时禁用动画，等待其恢复后才测试关闭过渡。
  await expect.poll(() => getComputedStyle(initialContent).animationDuration).not.toBe("0s");
  await screen.getByRole("button").click();
  const content = screen.container.querySelector<HTMLElement>(
    '[data-slot="trace-collapsible-content"]',
  );
  expect(content).not.toBeNull();
  expect(getComputedStyle(content!).animationName).toBe("agent-trace-collapse");
  const animations = content!.getAnimations();
  expect(animations.length).toBeGreaterThan(0);
  for (const animation of animations) animation.finish();
  await expect.poll(() => screen.container.querySelector("[data-heavy-output]")).toBeNull();
});

it("连续执行步骤保持紧凑行高和一致的图标基线", async () => {
  await using screen = await render(
    <Tool>
      <ToolHeader state="input-available" title="一个持续运行的命令" />
    </Tool>,
  );
  const line = screen.container.querySelector<HTMLElement>('[data-slot="trace-line"]')!;
  expect(line.getBoundingClientRect().height).toBeLessThanOrEqual(30);
  expect(line.querySelector(".lucide-loader-circle")).not.toBeNull();
  const title = line.querySelector('[data-slot="trace-title"]')!;
  // 对比同一轮扫光的两个位置，光带必须向右移动，文字与图标的间距保持不变。
  const mask = title.querySelector(".agent-shimmer-mask")!;
  expect(mask).not.toBeNull();
  expect(getComputedStyle(mask).maskImage).toContain("linear-gradient");
  const text = screen.getByText("一个持续运行的命令", { exact: true }).element();
  const animations = title.getAnimations({ subtree: true });
  function positionAt(time: number) {
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = time;
    }
    return { mask: mask.getBoundingClientRect().left, text: text.getBoundingClientRect().left };
  }
  const start = positionAt(400);
  const end = positionAt(1200);
  expect(end.mask - start.mask).toBeGreaterThan(title.clientWidth / 2);
  expect(end.text).toBeCloseTo(start.text, 1);
});

it("思考过程随流式状态展开和收起，用户手动选择优先", async () => {
  function Harness() {
    const [running, setRunning] = useState(true);
    return (
      <>
        <button onClick={() => setRunning(false)}>结束思考</button>
        <Tool {...{ isStreaming: running }}>
          <ToolHeader title="思考摘要" state={running ? "input-available" : "output-available"} />
          <ToolBody>
            <div>完整思考摘要</div>
          </ToolBody>
        </Tool>
      </>
    );
  }
  await using screen = await render(<Harness />);
  await expect.element(screen.getByText("完整思考摘要", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "结束思考", exact: true }).click();
  expect(screen.container.querySelector(".agent-shimmer-mask")).toBeNull();
  await expect.poll(() => screen.getByText("完整思考摘要", { exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: /思考摘要/ }).click();
  await expect.element(screen.getByText("完整思考摘要", { exact: true })).toBeVisible();
});
