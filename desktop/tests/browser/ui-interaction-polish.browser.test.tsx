import "../../src/shared/styles/globals.css";
import "../../src/shared/styles/workbench.css";
import { EmptyTimeline } from "@codexly/ui/agent/empty-timeline";
import { AgentLocaleProvider } from "@codexly/ui/agent/locale";
import { Confirmation, ConfirmationActions, ConfirmationTitle } from "@codexly/ui/agent/confirmation";
import { Message, MessageActions, MessageContent, MessageCopyAction } from "@codexly/ui/agent/message";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { WorkbenchInspectorRail } from "@codexly/ui/core/workbench-inspector-toggle";
import { Button } from "@codexly/ui/core/button";
import { GitCommitWorkspace } from "@codexly/ui/core/git-commit-workspace";
import { CommitChangesTreeSection } from "@codexly/ui/core/git-changes-tree";
import { Copy, Eye, MoreHorizontal } from "lucide-react";
import { useRef } from "react";
import "@codexly/ui/core/document-workspace.css";
import { SettingsPageFrame as WebSettingsFrame } from "../../../apps/web/src/features/settings/components/settings-page-frame.js";
import { SettingsPageFrame as DesktopSettingsFrame } from "../../src/features/settings/components/settings-page-frame.js";
import { WorkbenchInspector as WebInspector } from "../../../apps/web/src/features/workbench/components/workbench-inspector.js";
import { WorkbenchInspector as DesktopInspector } from "../../src/features/workbench/components/workbench-inspector.js";
import { changeAppLanguage as changeWebLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { changeAppLanguage as changeDesktopLanguage } from "../../src/i18n/i18n.js";
import { expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "./render-component.js";

test.each([
  { theme: "light", focusColor: "rgb(102, 102, 102)" },
  { theme: "dark", focusColor: "rgb(179, 179, 179)" },
] as const)("原生控件和共享按钮保留中性色键盘焦点（$theme）", async ({ theme, focusColor }) => {
  await using screen = await render(
    <div style={{ colorScheme: theme }}>
      <input aria-label="搜索" />
      <Button type="button" variant="outline">确认</Button>
    </div>,
  );
  const input = screen.getByRole("textbox", { name: "搜索" });
  await input.fill("项目");
  await userEvent.keyboard("{ArrowLeft}");
  expect(getComputedStyle(input.element()).outlineColor).toBe(focusColor);
  const button = screen.getByRole("button", { name: "确认" }).element() as HTMLElement;
  button.focus();
  await expect.poll(() => getComputedStyle(button).boxShadow).toContain(focusColor);
});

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
      await using screen = await render(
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
  await using screen = await render(
    <TooltipProvider>
      <Message from="assistant">
        <MessageContent>答复正文</MessageContent>
        <MessageActions>
          <MessageCopyAction
            copiedLabel="已复制"
            copyLabel="复制消息"
            onCopy={onCopy}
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
  await using screen = await render(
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

test.each([
  { platform: "web", Frame: WebSettingsFrame, width: 390 },
  { platform: "web", Frame: WebSettingsFrame, width: 1280 },
  { platform: "desktop", Frame: DesktopSettingsFrame, width: 390 },
  { platform: "desktop", Frame: DesktopSettingsFrame, width: 1280 },
] as const)(
  "$platform 设置面板搜索按 Escape 优先清空搜索而不关闭弹窗且无横向溢出（$width px）",
  async ({ Frame, width }) => {
    await Promise.all([changeWebLanguage("zh-CN"), changeDesktopLanguage("zh-CN")]);
    await page.viewport(width, 720);
    const onBack = vi.fn();
    await using screen = await render(
      <TooltipProvider>
        <Frame activeSection="appearance" onBack={onBack} onSectionChange={vi.fn()}>
          <p>设置内容</p>
        </Frame>
      </TooltipProvider>,
    );

    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    await expect.element(search).toBeVisible();
    const searchBox = (search.element() as HTMLInputElement).parentElement!;
    // 测量焦点样式的最终值，避免在切换焦点后读到边线过渡的中间帧。
    searchBox.style.transition = "none";
    const outline = () => getComputedStyle(searchBox).borderTop;
    const shadow = () => getComputedStyle(searchBox).boxShadow;
    await userEvent.click(search);
    expect(shadow()).not.toContain("inset");
    await userEvent.keyboard("{Tab}");
    await expect.element(search).not.toHaveFocus();
    const unfocusedOutline = outline();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(search).toHaveFocus();
    expect(outline()).not.toBe(unfocusedOutline);
    expect(outline()).toMatch(/^1px solid /u);
    expect(shadow()).not.toContain("inset");

    await userEvent.type(search, "不存在的设置项");
    await expect.element(screen.getByRole("status")).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    await userEvent.keyboard("{Escape}");
    expect((search.element() as HTMLInputElement).value).toBe("");
    expect(onBack).not.toHaveBeenCalled();

    const activeNav = screen.getByRole("button", { name: "常规" }).element();
    expect(activeNav.getAttribute("aria-current")).toBe("page");
    expect(getComputedStyle(activeNav).boxShadow).toBe("none");
  },
);

test.each([
  { theme: "light", width: 260 },
  { theme: "dark", width: 360 },
] as const)(
  "右栏 Git 变更模块支持筛选清除、状态色标且窄栏无横向溢出（%o）",
  async ({ theme, width }) => {
    const previous = document.documentElement.dataset["theme"];
    document.documentElement.dataset["theme"] = theme;
    const changes = [
      { path: "src/app.ts", kind: "update" as const, diff: "", stats: { additions: 3, removals: 1 } },
      { path: "src/new.ts", kind: "create" as const, diff: "", stats: { additions: 12, removals: 0 } },
    ];
    try {
      await using screen = await render(
        <TooltipProvider>
          <div style={{ width, height: 640 }} className="bg-panel">
            <GitCommitWorkspace
              gitStatus={{
                baseBranches: ["main"],
                branch: "feat/inspector-polish",
                branches: ["feat/inspector-polish", "main"],
                repositoryMode: "root",
                snapshot: "snap-1",
                staged: [],
                unstaged: changes,
              }}
              language="zh-CN"
              onCommit={() => Promise.resolve()}
              onGenerateMessage={() => Promise.resolve("feat: polish inspector")}
              onPush={() => Promise.resolve()}
              onViewModeChange={vi.fn()}
              viewMode="list"
              t={(key) => key}
              renderChanges={(selected, onChange, disabled, search) => {
                const filtered = search
                  ? changes.filter((item) => item.path.includes(search))
                  : changes;
                return (
                  <CommitChangesTreeSection
                    changes={filtered}
                    disabled={disabled}
                    label="变更"
                    onOpenFileDiff={vi.fn()}
                    onSelectedPathsChange={onChange}
                    selectedPaths={selected}
                    statsAvailable
                    viewMode="list"
                  />
                );
              }}
            />
          </div>
        </TooltipProvider>,
      );

      const search = screen.getByRole("textbox", { name: "commit.searchFiles" });
      await userEvent.click(search);
      await userEvent.type(search, "new.ts");
      await expect.element(screen.getByRole("button", { name: "清除筛选" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
      expect((search.element() as HTMLInputElement).value).toBe("");

      const badges = screen.container.querySelectorAll<HTMLElement>(".inspector-change-badge");
      expect(badges.length).toBe(2);
      expect(
        [...badges]
          .map((el) => el.dataset["kind"] ?? "")
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(["create", "update"]);

      const panel = screen.container.querySelector<HTMLElement>('[data-slot="commit-changes-panel"]')!;
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    } finally {
      if (previous === undefined) delete document.documentElement.dataset["theme"];
      else document.documentElement.dataset["theme"] = previous;
    }
  },
);

test.each([
  ["web", WebInspector, "light", 280],
  ["desktop", DesktopInspector, "dark", 340],
] as const)(
  "%s 右栏上下文与标签栏在 %s 主题 %spx 下层次清晰且无横向溢出",
  async (_platform, Inspector, theme, width) => {
    await Promise.all([changeWebLanguage("zh-CN"), changeDesktopLanguage("zh-CN")]);
    const previous = document.documentElement.dataset["theme"];
    document.documentElement.dataset["theme"] = theme;
    try {
      await using screen = await render(
        <TooltipProvider>
          <div style={{ width, height: 640 }} className="flex">
            <Inspector
              projectId="p1"
              projectName="Codexly"
              projectPath="/workspace/Codexly"
              projectRootId="root"
              tab="context"
              taskId="t1"
              task={{
                goal: {
                  createdAt: "2026-12-01T00:00:00Z",
                  objective: "优化右栏所有模块的视觉层次与交互细节",
                  status: "active",
                  timeUsedSeconds: 75,
                  tokenBudget: 10_000,
                  tokensUsed: 2_400,
                  updatedAt: "2026-12-01T00:01:15Z",
                },
                plan: {
                  explanation: "统一双端右栏共享样式。",
                  steps: [
                    { status: "completed", text: "梳理右栏模块" },
                    { status: "in_progress", text: "验证明暗主题与窄栏布局" },
                  ],
                },
                turns: [],
              }}
            />
          </div>
        </TooltipProvider>,
      );

      await expect.element(screen.getByText("1/2", { exact: true })).toBeVisible();
      const activeTab = screen.getByRole("tab", { name: "上下文" }).element();
      expect(getComputedStyle(activeTab).boxShadow).toContain("inset");

      const aside = screen.container.querySelector<HTMLElement>("aside.workbench-inspector")!;
      expect(aside.scrollWidth).toBeLessThanOrEqual(aside.clientWidth);
    } finally {
      if (previous === undefined) delete document.documentElement.dataset["theme"];
      else document.documentElement.dataset["theme"] = previous;
    }
  },
);

function rectsOverlap(a: DOMRect, b: DOMRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

test.each([
  { theme: "light", width: 1280 },
  { theme: "dark", width: 900 },
  { theme: "light", width: 360 },
] as const)(
  "桌面右侧竖栏在 %o 视口下与标题栏和文档操作零重叠",
  async ({ theme, width }) => {
    await page.viewport(width, 640);
    const previousTheme = document.documentElement.dataset["theme"];
    const previousScheme = document.documentElement.style.colorScheme;
    document.documentElement.dataset["theme"] = theme;
    document.documentElement.style.colorScheme = theme;
    const onOpen = vi.fn();
    const onSelectTab = vi.fn();

    function Harness() {
      const shellRef = useRef<HTMLDivElement>(null);
      return (
        <TooltipProvider>
          <div
            ref={shellRef}
            className="workbench-shell h-[600px] w-full overflow-hidden bg-window"
            data-embedded="false"
            data-inspector-open="false"
            data-sidebar-open="false"
          >
            <main className="flex min-h-0 min-w-0 flex-col bg-content">
              <header className="workbench-pane-header flex h-workbench-header shrink-0 items-center justify-between gap-2 bg-content px-3 shadow-toolbar">
                <span className="truncate text-body-small font-semibold">README.md</span>
                <Button size="sm" type="button" variant="outline">
                  Visual Studio Code
                </Button>
              </header>
              <div className="document-workspace">
                <div className="document-workspace-toolbar border-b border-separator">
                  <div className="document-workspace-tabs">
                    <span className="document-workspace-tab px-2 text-caption" data-active="true">
                      README.md
                    </span>
                  </div>
                  <div className="document-workspace-actions">
                    <button aria-label="更多文档操作" type="button">
                      <MoreHorizontal aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="document-workspace-body" data-direction="single">
                  <div className="document-workspace-document">
                    <div
                      className="flex min-h-toolbar items-center justify-end gap-1 border-b border-separator bg-raised px-3 py-1.5 sm:px-4"
                      data-slot="code-block-header"
                    >
                      <Button aria-label="预览" size="icon-sm" type="button" variant="ghost">
                        <Eye className="size-3.5" aria-hidden="true" />
                      </Button>
                      <Button aria-label="复制文件路径" size="icon-sm" type="button" variant="ghost">
                        <Copy className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                    <div
                      className="flex items-center justify-end border-b border-separator bg-content px-2 py-1.5"
                      data-text-editor-toolbar=""
                    >
                      <Button className="px-4" size="sm" type="button">
                        保存
                      </Button>
                    </div>
                    <div className="min-h-0 flex-1 bg-content">
                      <div className="h-7 bg-control px-3 py-1 text-caption text-muted-foreground">
                        active line
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </main>
            <WorkbenchInspectorRail
              expandLabel="展开上下文面板"
              getTabLabel={(tab) => ({ project: "项目", context: "上下文", changes: "变更", history: "历史" })[tab]}
              label="运行环境"
              onOpen={onOpen}
              onSelectTab={onSelectTab}
              shellRef={shellRef}
              tabs={["project", "context", "changes", "history"]}
            />
          </div>
        </TooltipProvider>
      );
    }

    try {
      await using screen = await render(<Harness />);
      const rail = screen.getByRole("group", { name: "运行环境" }).element();
      const header = screen.container.querySelector<HTMLElement>(".workbench-pane-header")!;
      const documentContainer = screen.container.querySelector<HTMLElement>(
        ".document-workspace-document",
      )!;
      const railStyle = getComputedStyle(rail);
      expect(railStyle.borderInlineStartWidth).toBe("0px");
      expect(railStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      const railRect = rail.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      const documentRect = documentContainer.getBoundingClientRect();
      const targets = [
        screen.getByRole("button", { name: "Visual Studio Code" }).element(),
        screen.getByRole("button", { name: "更多文档操作" }).element(),
        screen.getByRole("button", { name: "预览" }).element(),
        screen.getByRole("button", { name: "复制文件路径" }).element(),
        screen.getByRole("button", { name: "保存" }).element(),
      ];
      const expandRect = screen
        .getByRole("button", { name: "展开上下文面板" })
        .element()
        .getBoundingClientRect();
      const ideRect = targets[0]!.getBoundingClientRect();
      expect(expandRect.top).toBe(ideRect.top);
      expect(expandRect.height).toBe(ideRect.height);

      for (const target of targets) {
        const rect = target.getBoundingClientRect();
        expect(rectsOverlap(railRect, rect)).toBe(false);
        expect(rect.right).toBeLessThanOrEqual(railRect.left);
      }

      // 文档正文和工具栏为右侧竖栏留出空间，顶栏背景仍然通宽。
      expect({
        documentClearsRail:
          !rectsOverlap(railRect, documentRect) && documentRect.right <= railRect.left,
        fullWidthHeader: Math.round(headerRect.width) === width,
        floatingRail: getComputedStyle(rail).position === "absolute",
      }).toEqual({
        documentClearsRail: true,
        fullWidthHeader: true,
        floatingRail: true,
      });

      await userEvent.click(screen.getByRole("button", { name: "变更" }));
      expect(onOpen).toHaveBeenCalledOnce();
      expect(onSelectTab).toHaveBeenCalledWith("changes");
    } finally {
      if (previousTheme === undefined) delete document.documentElement.dataset["theme"];
      else document.documentElement.dataset["theme"] = previousTheme;
      document.documentElement.style.colorScheme = previousScheme;
      await page.viewport(1440, 900);
    }
  },
);
