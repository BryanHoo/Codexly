import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";
import { savedPromptsStore } from "@codexly/ui/core/saved-prompts-store";

import { EmptyTimeline as WebEmptyTimeline } from "../../../../../apps/web/src/features/workbench/components/task-timeline-status.js";
import "../../../shared/styles/globals.css";
import { i18n } from "../../../i18n/i18n.js";
import { EmptyTimeline } from "./task-timeline-status.js";

const projects = [
  { createdAt: "2026-07-22T06:00:00.000Z", id: "codexly", name: "Codexly", roots: [] },
];

const longTitle = "梳理发布前的验收清单和上线后的回归检查，以及每个阶段需要确认的负责人和交付时间";
const promptBody = "检查发布条件。\n列出所有需要补齐的验收项。";
const savedIds: string[] = [];

function savePrompt(name: string, projectId?: string, content = "常用提示词正文") {
  savedIds.push(savedPromptsStore.save({ name, content, ...(projectId ? { projectId } : {}) }).id);
}

afterEach(async () => {
  for (const id of savedIds.splice(0)) savedPromptsStore.remove(id);
  await page.viewport(1440, 900);
});

describe.each([
  { platform: "Web", Timeline: WebEmptyTimeline },
  { platform: "desktop", Timeline: EmptyTimeline },
])("$platform project quick start", ({ Timeline }) => {
  it("fits compact shortcuts in one scrollable row and inserts the full prompt", async () => {
    savePrompt("全局提示词");
    savePrompt("另一个项目的提示词", "another-project");
    savePrompt(longTitle, "codexly", promptBody);
    await page.viewport(320, 720);

    const onSelectSuggestion = vi.fn();
    await using screen = await render(
      <Timeline
        onProjectChange={vi.fn()}
        onSelectSuggestion={onSelectSuggestion}
        projectId="codexly"
        projects={projects}
      />,
    );

    const group = screen.getByRole("group", { name: /快捷开始|Quick start/u });
    const buttons = group.getByRole("button");
    expect(buttons.all()).toHaveLength(4);
    const saved = buttons.nth(0);
    await expect.element(saved).toHaveAccessibleName(longTitle);
    await saved.hover();
    await expect.element(screen.getByRole("tooltip")).toHaveTextContent(longTitle);
    await expect.element(buttons.nth(1)).toHaveAccessibleName(/理解项目架构|Explore architecture/u);
    const labelElement = saved.getByText(longTitle).element();
    const savedElement = saved.element();
    const savedBounds = savedElement.getBoundingClientRect();
    const groupElement = group.element();
    expect(labelElement.scrollWidth).toBeGreaterThan(labelElement.clientWidth);
    expect(getComputedStyle(labelElement).textOverflow).toBe("ellipsis");
    expect(savedBounds.height).toBeLessThanOrEqual(32);
    expect(Number.parseFloat(getComputedStyle(savedElement).borderTopLeftRadius)).toBeLessThan(10);
    for (const button of buttons.all()) {
      const bounds = button.element().getBoundingClientRect();
      expect(bounds.top).toBeCloseTo(savedBounds.top);
      expect(bounds.width).toBeCloseTo(savedBounds.width);
    }
    expect(groupElement.getBoundingClientRect().right).toBeLessThanOrEqual(320);
    expect(groupElement.scrollWidth).toBeGreaterThan(groupElement.clientWidth);
    await saved.click();
    expect(onSelectSuggestion).toHaveBeenCalledExactlyOnceWith(promptBody);
    await buttons.nth(3).click();
    expect(groupElement.scrollLeft).toBeGreaterThan(0);
  });

  it("uses the first four project prompts and refreshes the shortcuts when a prompt is removed", async () => {
    for (let index = 1; index <= 5; index++) savePrompt(`项目提示词 ${index}`, "codexly");
    await using screen = await render(
      <Timeline
        onProjectChange={vi.fn()}
        onSelectSuggestion={vi.fn()}
        projectId="codexly"
        projects={projects}
      />,
    );
    const group = screen.getByRole("group", { name: /快捷开始|Quick start/u });
    const buttons = group.getByRole("button");
    expect(buttons.all()).toHaveLength(4);
    expect(group.element().scrollWidth).toBe(group.element().clientWidth);
    for (let index = 1; index <= 4; index++) {
      await expect.element(buttons.nth(index - 1)).toHaveAccessibleName(`项目提示词 ${index}`);
    }

    savedPromptsStore.remove(savedIds.shift()!);
    await expect.element(buttons.nth(0)).toHaveAccessibleName("项目提示词 2");
    await expect.element(buttons.nth(3)).toHaveAccessibleName("项目提示词 5");
  });
});

describe("empty task timeline", () => {
  it("passes the localized weekend prompt when a chat suggestion is clicked", async () => {
    const previousLanguage = i18n.language;
    await i18n.changeLanguage("en");
    try {
      const onSelectSuggestion = vi.fn();
      await using screen = await render(
        <EmptyTimeline
          onProjectChange={vi.fn()}
          onSelectSuggestion={onSelectSuggestion}
          projectId="temporary"
          projects={projects}
        />,
      );

      await expect.element(screen.getByRole("button", { name: "Plan my weekend" })).toBeVisible();
      await screen.getByRole("button", { name: "Plan my weekend" }).click();
      expect(onSelectSuggestion).toHaveBeenCalledWith(
        "Help me plan a relaxing weekend. Ask me where I am, what I enjoy, and how much time I have.",
      );
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it("offers project switching from the temporary chat", async () => {
    const onProjectChange = vi.fn();
    await using screen = await render(
      <EmptyTimeline
        onProjectChange={onProjectChange}
        projectId="temporary"
        projects={projects}
        scopeName="聊天"
      />,
    );

    const selector = screen.getByRole("combobox", {
      name: /选择新聊天项目|Select a project for the new chat/u,
    });
    await expect.element(selector).toHaveValue("temporary");
    await selector.selectOptions("codexly");
    expect(onProjectChange).toHaveBeenCalledWith("codexly");
  });

  it("offers the temporary chat from a project draft", async () => {
    const onProjectChange = vi.fn();
    await using screen = await render(
      <EmptyTimeline onProjectChange={onProjectChange} projectId="codexly" projects={projects} />,
    );

    const selector = screen.getByRole("combobox", {
      name: /选择新聊天项目|Select a project for the new chat/u,
    });
    await selector.selectOptions("temporary");
    expect(onProjectChange).toHaveBeenCalledWith("temporary");
  });
});
