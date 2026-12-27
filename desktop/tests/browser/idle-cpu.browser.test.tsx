/// <reference types="@vitest/browser-playwright" />
import { cdp, server } from "vitest/browser";
import { installApplicationSuspensionEffects } from "@codexly/frontend-core/application-visibility";
import { expect, it, vi } from "vitest";
import { SidebarStatusBadge } from "@codexly/ui/core/sidebar-task-status";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

function sampleWindow(ms: number) {
  // oxlint-disable-next-line codexly/no-test-waits -- 基准按真实时间采样，假时钟无法测量浏览器空闲开销。
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// 主线程任务时间包含测试运行器噪声，只记录同页对照值，回归断言使用确定的动画数量。
async function sampleIdleWork(scenario: string) {
  if (server.browser !== "chromium") return;
  const session = cdp();
  const taskSeconds = async () => {
    const { metrics } = await session.send("Performance.getMetrics");
    const duration = metrics.find((metric) => metric.name === "TaskDuration");
    if (!duration) throw new Error("缺少 Chromium TaskDuration 指标");
    return duration.value;
  };
  await session.send("Performance.enable");
  try {
    await sampleWindow(150);
    const start = await taskSeconds();
    await sampleWindow(1000);
    const taskMs = ((await taskSeconds()) - start) * 1000;
    expect(taskMs).toBeGreaterThanOrEqual(0);
    console.info(`Idle CPU · ${scenario} · ${taskMs.toFixed(1)} ms TaskDuration`);
  } finally {
    await session.send("Performance.disable");
  }
}

it("200 个运行任务只有视口内的加载动画播放，滚动后切换", async () => {
  await using screen = await render(
    <div data-testid="tasks" style={{ height: 100, overflow: "auto" }}>
      {Array.from({ length: 200 }, (_, index) => (
        <div key={index} style={{ height: 25 }}>
          <SidebarStatusBadge kind="running" label={String(index)} />
        </div>
      ))}
    </div>,
  );
  const list = screen.getByTestId("tasks").element();
  const spinners = Array.from(list.querySelectorAll(".sidebar-status-spinner"));
  expect(spinners).toHaveLength(200);
  const running = () => spinners.flatMap((spinner, index) => {
    const style = getComputedStyle(spinner);
    return style.animationName !== "none" && style.animationPlayState === "running" ? [index] : [];
  });
  await expect.poll(running).toEqual([0, 1, 2, 3]);
  expect(spinners.at(-1)!.getAnimations()).toHaveLength(0);
  // 用首个可见徽标的动画模拟全量播放，保持 DOM、滚动位置和可见面积一致。
  const animation = getComputedStyle(spinners[0]!).animation;
  for (const spinner of spinners) spinner.setAttribute("style", `animation: ${animation}`);
  expect(running()).toHaveLength(200);
  await sampleIdleWork("全部播放");
  for (const spinner of spinners) spinner.removeAttribute("style");
  expect(running()).toHaveLength(4);
  await sampleIdleWork("仅视口内播放");
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const dispose = installApplicationSuspensionEffects();
  try {
    expect(running()).toEqual([]);
    await sampleIdleWork("页面隐藏");
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(running()).toEqual([0, 1, 2, 3]);
  } finally {
    dispose();
  }
  list.scrollTop = list.scrollHeight;
  await expect.poll(running).toEqual([196, 197, 198, 199]);
}, 15000);
