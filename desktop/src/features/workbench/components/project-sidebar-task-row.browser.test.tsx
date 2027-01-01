import { configureClipboardWriter } from "@codexly/frontend-core/clipboard";
import type { AgentTask } from "@/protocol/index.js";
import type { ComponentProps, ComponentType } from "react";
import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";

import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";

import { I18nextProvider, i18n } from "../../../i18n/i18n.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "../../../shared/components/core/dropdown-menu.js";
import {
  TaskActionMenu,
  TaskLink,
  TaskStatusIndicator,
} from "@codexly/workbench/views/project-sidebar-task-row";
import {
  TaskInteractionContext,
  SplitTaskInteractionProvider,
  useReportSplitTaskInteraction,
} from "@codexly/workbench/views/task-interaction";
import { toast } from "@codexly/ui/core/notifications";
import { nativeClient } from "../../projects/project-query-contracts.js";
import { copyText } from "../../../platform/tauri/clipboard.js";

vi.mock("../../../platform/tauri/clipboard.js", { spy: true });

vi.mock("@tanstack/react-router", () => ({
  createLink: (Component: ComponentType<ComponentProps<"a"> & { taskActive: boolean }>) =>
    ({ params: _params, to: _to, ...props }: ComponentProps<"a"> & {
      params?: unknown;
      taskActive: boolean;
      to?: string;
    }) => <Component {...props} />,
  Link: ({ children, params: _params, to: _to, ...props }: ComponentProps<"a"> & {
    params?: unknown;
    to?: string;
  }) => <a {...props}>{children}</a>,
}));

const task: AgentTask = {
  id: "task-diagnostic-123",
  pinned: false,
  projectId: "project-a",
  title: "排查异常",
  updatedAt: "2026-09-01T00:00:00Z",
};

describe("TaskActionMenu", () => {
  it("导出中跨菜单重开保持互斥，取消不提示，失败后可以重试", async () => {
    await i18n.changeLanguage("zh-CN");
    let release: (value: string | null) => void = () => undefined;
    const onExport = vi.fn().mockImplementationOnce(() => new Promise<string | null>((resolve) => { release = resolve; }))
      .mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce("record.json");
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const view = (key: string) => <DropdownMenu defaultOpen key={key}>
      <DropdownMenuTrigger>任务菜单</DropdownMenuTrigger>
      <TaskActionMenu client={nativeClient} onExport={onExport} isPending={false} onArchive={vi.fn()} onDelete={vi.fn()} onPin={vi.fn()} onRename={vi.fn()} task={task} />
    </DropdownMenu>;
    await using screen = await render(view("first"));
    await screen.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
    await expect.element(screen.getByRole("menuitem", { name: "正在导出…" })).toHaveAttribute("aria-disabled", "true");
    await screen.rerender(view("second"));
    await expect.element(screen.getByRole("menuitem", { name: "正在导出…" })).toHaveAttribute("aria-disabled", "true");
    expect(onExport).toHaveBeenCalledOnce();
    release(null);
    await expect.element(screen.getByRole("menuitem", { name: "导出对话记录", exact: true })).not.toHaveAttribute("aria-disabled");
    expect(success).not.toHaveBeenCalled();
    await screen.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("对话记录导出失败，请重试。"));
    await screen.getByRole("menuitem", { name: "导出对话记录", exact: true }).click();
    await vi.waitFor(() => expect(success).toHaveBeenCalledWith("对话记录已导出"));
    expect(onExport).toHaveBeenCalledTimes(3);
    success.mockRestore();
    error.mockRestore();
  });
  it("disables all actions for the externally owned task, including an already open menu", async () => {
    const view = (scope: string | null) => <TaskInteractionContext value={scope}>
      <DropdownMenu defaultOpen><DropdownMenuTrigger>菜单</DropdownMenuTrigger>
        <TaskActionMenu client={nativeClient} onExport={vi.fn().mockResolvedValue(null)} isPending={false} onArchive={vi.fn()} onDelete={vi.fn()}
          onPin={vi.fn()} onRename={vi.fn()} task={task} />
      </DropdownMenu>
    </TaskInteractionContext>;
    await using screen = await render(view(null));
    await screen.rerender(view(JSON.stringify([task.projectId, task.id])));
    for (const item of document.querySelectorAll('[role="menuitem"]')) {
      expect(item.getAttribute("aria-disabled")).toBe("true");
    }
    await screen.rerender(view(JSON.stringify([task.projectId, "another-task"])));
    expect(document.querySelector('[role="menuitem"][aria-disabled="true"]')).toBeNull();
  });
  it("同一外部会话关闭一个分屏后继续禁止修改，最后一个分屏关闭才解除", async () => {
    await i18n.changeLanguage("zh-CN");
    function ExternalPane() {
      useReportSplitTaskInteraction(task.projectId, task.id, "external");
      return null;
    }
    const view = (panes: number) => (
      <SplitTaskInteractionProvider>
        {panes >= 1 && <ExternalPane />}
        {panes >= 2 && <ExternalPane />}
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>打开任务菜单</DropdownMenuTrigger>
          <TaskActionMenu client={nativeClient} isPending={false} onArchive={vi.fn()} onDelete={vi.fn()}
            onExport={vi.fn().mockResolvedValue(null)} onPin={vi.fn()} onRename={vi.fn()} task={task} />
        </DropdownMenu>
      </SplitTaskInteractionProvider>
    );
    await using screen = await render(view(2));
    const archive = screen.getByRole("menuitem", { name: "归档", exact: true });
    await expect.element(archive).toHaveAttribute("aria-disabled", "true");
    await screen.rerender(view(1));
    expect(archive.element().getAttribute("aria-disabled")).toBe("true");
    await screen.rerender(view(0));
    await expect.element(archive).not.toHaveAttribute("aria-disabled");
  });

  it.each(["归档", "永久删除"])("分屏历史读取失败后仍可%s", async (action) => {
    await i18n.changeLanguage("zh-CN");
    const onArchive = vi.fn();
    const onDelete = vi.fn();
    function UnavailablePane() {
      useReportSplitTaskInteraction(task.projectId, task.id, "unavailable");
      return null;
    }
    await using screen = await render(
      <SplitTaskInteractionProvider>
        <UnavailablePane />
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>打开任务菜单</DropdownMenuTrigger>
          <TaskActionMenu client={nativeClient} isPending={false} onArchive={onArchive} onDelete={onDelete}
            onExport={vi.fn().mockResolvedValue(null)} onPin={vi.fn()} onRename={vi.fn()} task={task} />
        </DropdownMenu>
      </SplitTaskInteractionProvider>,
    );
    const item = screen.getByRole("menuitem", { name: action, exact: true });
    await expect.element(item).not.toHaveAttribute("aria-disabled");
    await item.click();
    expect(action === "归档" ? onArchive : onDelete).toHaveBeenCalledOnce();
  });
  it("copies the native session ID of the selected task", async () => {
    await i18n.changeLanguage("zh-CN");
    const read = vi.spyOn(nativeClient, "readTaskSessionId").mockResolvedValue({
      sessionId: "native-diagnostic-456",
    });
    const write = vi.mocked(copyText).mockResolvedValue();
    configureClipboardWriter(copyText);
    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>打开任务菜单</DropdownMenuTrigger>
          <TaskActionMenu client={nativeClient} onExport={vi.fn().mockResolvedValue(null)}
            isPending={false}
            onArchive={vi.fn()}
            onDelete={vi.fn()}
            onPin={vi.fn()}
            onRename={vi.fn()}
            task={task}
          />
        </DropdownMenu>
      </I18nextProvider>,
    );

    const copyItem = screen.getByRole("menuitem", { name: "复制 Agent 会话 ID" });
    await copyItem.click();

    expect(read).toHaveBeenCalledExactlyOnceWith(task.projectId, task.id);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("native-diagnostic-456"));
    write.mockRestore();
    read.mockRestore();
  });

  it("使归档与普通菜单项保持同色", async () => {
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>打开任务菜单</DropdownMenuTrigger>
          <TaskActionMenu client={nativeClient} onExport={vi.fn().mockResolvedValue(null)}
            isPending={false}
            onArchive={vi.fn()}
            onDelete={vi.fn()}
            onPin={vi.fn()}
            onRename={vi.fn()}
            task={task}
          />
        </DropdownMenu>
      </I18nextProvider>,
    );

    const archiveColor = getComputedStyle(
      screen.getByRole("menuitem", { name: "归档" }).element(),
    ).color;
    const renameColor = getComputedStyle(
      screen.getByRole("menuitem", { name: "重命名" }).element(),
    ).color;
    const deleteColor = getComputedStyle(
      screen.getByRole("menuitem", { name: "永久删除" }).element(),
    ).color;

    expect(archiveColor).toBe(renameColor);
    expect(archiveColor).not.toBe(deleteColor);
  });
});

describe("TaskLink", () => {
  it("在父容器内直接裁切项目标签并单行省略溢出标题", async () => {
    await i18n.changeLanguage("zh-CN");
    const projectName = "eco_new_project_with_a_long_name";
    const longTask = {
      ...task,
      title: "推送GitHub打包，发布 GitHub Draft 版本到 Release",
    };
    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <div data-testid="task-clip-boundary" style={{ overflow: "hidden", width: 288 }}>
          <TaskLink client={nativeClient}
            active
            attention={null}
            isActionPending={false}
            isAwaitingApproval={false}
            isRunning={false}
            onArchive={vi.fn()}
            onDelete={vi.fn()}
            onPin={vi.fn()}
            onRename={vi.fn()}
            projectName={projectName}
            task={longTask}
          />
        </div>
      </I18nextProvider>,
    );

    const boundary = screen.getByTestId("task-clip-boundary").element();
    const projectLabel = screen.getByText(projectName, { exact: true }).element();
    const title = screen.getByText(longTask.title).element();
    const link = title.closest("a");

    expect(link).not.toBeNull();
    expect(projectLabel.scrollWidth).toBeGreaterThan(projectLabel.clientWidth);
    expect(getComputedStyle(projectLabel).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(projectLabel).overflowX).toBe("hidden");
    expect(getComputedStyle(projectLabel).textOverflow).toBe("clip");
    // 标题保持单行省略，任务行同时为 3px 焦点阴影保留裁切安全区。
    expect(getComputedStyle(title).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(title).textOverflow).toBe("ellipsis");
    expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
    expect(
      boundary.getBoundingClientRect().right - link!.getBoundingClientRect().right,
    ).toBeGreaterThanOrEqual(3);
  });
});

describe("TaskStatusIndicator", () => {
  it.each([
    {
      attention: null,
      expectedLightColor: "rgb(8, 124, 240)",
      iconClass: "sidebar-status-spinner",
      isAwaitingApproval: false,
      isRunning: true,
      label: "任务运行中",
      toneClass: "text-task-running",
    },
    {
      attention: "input" as const,
      expectedLightColor: "rgb(201, 122, 0)",
      iconClass: "sidebar-status-input",
      isAwaitingApproval: false,
      isRunning: false,
      label: "任务有待回答的问题",
      toneClass: "text-task-waiting",
    },
    {
      attention: "completed" as const,
      expectedLightColor: "rgb(21, 128, 61)",
      iconClass: "sidebar-status-completed",
      isAwaitingApproval: false,
      isRunning: false,
      label: "AI 回复已完成",
      toneClass: "text-task-completed",
    },
    {
      attention: "approval" as const,
      expectedLightColor: "rgb(201, 122, 0)",
      iconClass: "sidebar-status-approval",
      isAwaitingApproval: true,
      isRunning: false,
      label: "任务等待审批",
      toneClass: "text-task-waiting",
    },
    {
      attention: "failed" as const,
      expectedLightColor: "rgb(237, 27, 46)",
      iconClass: "sidebar-status-failed",
      isAwaitingApproval: false,
      isRunning: false,
      label: "AI 回复未完成",
      toneClass: "text-task-failed",
    },
  ])("为 $label 显示 14px 精准状态图标与真实语义色", async ({
    attention,
    expectedLightColor,
    iconClass,
    isAwaitingApproval,
    isRunning,
    label,
    toneClass,
  }) => {
    document.documentElement.dataset["theme"] = "light";
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <TaskStatusIndicator
          attention={attention}
          isAwaitingApproval={isAwaitingApproval}
          isRunning={isRunning}
          updatedAt={task.updatedAt}
        />
      </I18nextProvider>,
    );

    const indicator = screen.getByRole("status", { name: label }).element();
    const icon = indicator.querySelector("svg");

    expect(indicator.classList.contains("sidebar-status-indicator")).toBe(true);
    expect(indicator.classList.contains(toneClass)).toBe(true);
    expect(icon?.classList.contains(iconClass)).toBe(true);
    expect(getComputedStyle(indicator).width).toBe("14px");
    expect(getComputedStyle(indicator).height).toBe("14px");
    expect(getComputedStyle(indicator).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(indicator).color).toBe(expectedLightColor);
    expect(getComputedStyle(icon!).width).toBe("14px");
    expect(getComputedStyle(icon!).height).toBe("14px");
  });

  it("悬停运行中任务时保留状态图标且不与操作按钮重叠，移出后继续旋转不卡死", async () => {
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(
      <I18nextProvider i18n={i18n}>
        <div className="workbench-sidebar w-64 p-2">
          <div data-testid="outside">空白区域</div>
          <TaskLink client={nativeClient}
            active={false}
            attention={null}
            isActionPending={false}
            isAwaitingApproval={false}
            isRunning
            onArchive={vi.fn()}
            onDelete={vi.fn()}
            onPin={vi.fn()}
            onRename={vi.fn()}
            task={task}
          />
        </div>
      </I18nextProvider>,
    );

    const rowLink = screen.getByText("排查异常");
    const status = screen.getByRole("status", { name: "任务运行中" });
    const actions = screen.getByRole("button", { name: "打开 排查异常 的操作菜单" });

    await userEvent.hover(rowLink);
    await expect.element(actions).toHaveStyle({ opacity: "1" });
    await expect.element(status).toBeVisible();
    expect(getComputedStyle(status.element()).visibility).toBe("visible");
    expect(status.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      actions.element().getBoundingClientRect().left,
    );

    await userEvent.hover(screen.getByTestId("outside"));
    const spinner = status.element().querySelector("svg.sidebar-status-spinner")!;
    expect(getComputedStyle(spinner).animationName).not.toBe("none");
    const rotation = getComputedStyle(spinner).transform;
    await expect.poll(() => getComputedStyle(spinner).transform).not.toBe(rotation);
  });
});
