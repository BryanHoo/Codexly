import { describe, expect, it } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { AppendOnlyTextBuffer } from "@codexly/frontend-core/append-only-text";

import { i18n } from "@codexly/workbench/i18n";
import { TimelineItemContent } from "@codexly/workbench/views/task-timeline-items";

describe("reasoning summary tool", () => {
  it("shows a plain single-line title and expands the Markdown details", async () => {
    await i18n.changeLanguage("zh-CN");
    const summary = "## **检查** [文件](https://example.com)\n\n详情内容";
    const buffer = new AppendOnlyTextBuffer(summary);
    await using screen = await render(
      <div style={{ width: 440 }}>
        <TimelineItemContent
          isLastTurnItem={false}
          item={{ id: "reason-1", content: "", summary: summary, type: "reasoning" }}
          textSource={buffer.getSnapshot()}
          onOpenFileDiff={() => {}}
          onOpenSourceFile={() => {}}
          projectId="project-1"
          taskId="task-1"
          turnStatus="completed"
        />
      </div>,
    );
    const title = screen.getByText("检查 文件");
    await expect.element(title).toBeInTheDocument();
    expect(title.element().classList.contains("truncate")).toBe(true);
    expect(screen.getByText("详情内容").query()).toBeNull();
    const header = title.element().closest("button");
    expect(header?.getBoundingClientRect().height).toBeGreaterThan(0);
    header?.click();
    await expect.element(screen.getByText("详情内容")).toBeVisible();
    // 懒加载 Markdown 完成后，增量快照也只能显示正文，不能重新带回已用于外层的标题。
    expect(document.querySelector('[data-slot="trace-collapsible-content"]')?.textContent)
      .not.toContain("检查");
  });
});
