import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DropdownMenu } from "../../../shared/components/core/dropdown-menu.js";
import "@codexly/workbench/i18n";
import {
  ProjectActionMenu,
  ProjectActions,
} from "@codexly/workbench/views/project-sidebar-actions";
import {
  TaskStatusIndicator,
  TaskActionMenu,
} from "@codexly/workbench/views/project-sidebar-task-row";
import { ProjectRemoveDialog } from "@codexly/workbench/views/project-remove-dialog";
import { ProjectRenameDialog } from "@codexly/workbench/views/project-rename-dialog";
import { TaskDeleteDialog } from "@codexly/workbench/views/task-delete-dialog";

describe("TaskActionMenu", () => {
  it("offers permanent deletion directly after archive", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu open>
        <TaskActionMenu
          client={{ readTaskSessionId: () => Promise.resolve({ sessionId: null }) }}
          isPending={false}
          onArchive={() => undefined}
          onDelete={() => undefined}
          onPin={() => undefined}
          onRename={() => undefined}
          task={{
            id: "task-1",
            pinned: false,
            projectId: "codexly",
            title: "结构化历史",
            updatedAt: "2026-07-23T00:01:00.000Z",
          }}
        />
      </DropdownMenu>,
    );

    expect(markup).toContain('role="menu"');
    expect(markup).toContain('aria-label="结构化历史 的任务操作"');
    expect(markup).not.toContain("aria-labelledby");
    expect(markup).toContain('data-slot="dropdown-menu-content"');
    expect(markup.match(/data-slot="dropdown-menu-item"/gu)).toHaveLength(6);
    expect(markup).toContain("复制 Agent 会话 ID");
    expect(markup).toContain("导出对话记录");
    expect(markup).toContain("固定");
    expect(markup).toContain("重命名");
    expect(markup).toContain("归档");
    expect(markup).toContain("永久删除");
    expect(markup.indexOf("归档")).toBeLessThan(markup.indexOf("永久删除"));
  });

  it("requires confirmation before permanently deleting a task", () => {
    const markup = renderToStaticMarkup(
      <TaskDeleteDialog
        isPending={false}
        onClose={() => undefined}
        onDelete={() => undefined}
        task={{
          id: "task-1",
          pinned: false,
          projectId: "codexly",
          title: "结构化历史",
          updatedAt: "2026-07-23T00:01:00.000Z",
        }}
      />,
    );

    expect(markup).toContain("永久删除任务");
    expect(markup).toContain("结构化历史");
    expect(markup).toContain("无法恢复");
    expect(markup).toContain("同时删除 AI 引擎保存的原始会话记录");
    expect(markup).not.toContain("会保留");
    expect(markup).toContain("取消");
  });
});

describe("Project folder actions", () => {
  const project = {
    createdAt: "2026-07-23T00:00:00.000Z",
    id: "codexly",
    name: "Codexly",
    roots: [{ id: "root-codexly", path: "/workspace/Codexly" }],
  };

  it("hides the action icon until the folder row is hovered or focused", () => {
    const markup = renderToStaticMarkup(
      <ProjectActions
        isPending={false}
        onRelink={() => undefined}
        onOpenArchived={() => undefined}
        onRemove={() => undefined}
        onRename={() => undefined}
        project={project}
      />,
    );

    expect(markup).toContain("opacity-0");
    expect(markup).toContain("group-hover/project:opacity-100");
    expect(markup).toContain("focus-visible:opacity-100");
    expect(markup).toContain("data-[state=open]:opacity-100");
  });

  it("offers rename, relink, archived tasks and remove commands in that order", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu open>
        <ProjectActionMenu
          isPending={false}
          onRelink={() => undefined}
          onOpenArchived={() => undefined}
          onRemove={() => undefined}
          onRename={() => undefined}
          project={project}
        />
      </DropdownMenu>,
    );

    expect(markup).toContain('role="menu"');
    expect(markup).toContain('aria-label="Codexly 的项目操作"');
    expect(markup).not.toContain("aria-labelledby");
    expect(markup).toContain('data-slot="dropdown-menu-content"');
    expect(markup.match(/data-slot="dropdown-menu-item"/gu)).toHaveLength(4);
    expect(markup.indexOf("重命名")).toBeLessThan(markup.indexOf("关联新文件夹"));
    expect(markup.indexOf("关联新文件夹")).toBeLessThan(markup.indexOf("已归档"));
    expect(markup.indexOf("已归档")).toBeLessThan(markup.indexOf("移除"));
    expect(markup).not.toContain("新建任务");
    expect(markup).toContain("已归档");
  });

  it("explains that rename and removal do not change the disk folder", () => {
    const renameMarkup = renderToStaticMarkup(
      <ProjectRenameDialog
        initialName={project.name}
        isPending={false}
        onClose={() => undefined}
        onRename={() => undefined}
      />,
    );
    const removeMarkup = renderToStaticMarkup(
      <ProjectRemoveDialog
        isPending={false}
        onClose={() => undefined}
        onRemove={() => undefined}
        project={project}
      />,
    );

    expect(renameMarkup).toContain("不会修改磁盘上的文件夹名称");
    expect(removeMarkup).toContain("磁盘上的文件夹和文件会保留");
    expect(removeMarkup).toContain("重新添加同一文件夹即可恢复聊天记录");
  });
});

describe("TaskStatusIndicator", () => {
  it("uses distinct status colors, shared soft badges, and compositor-only animations that respect reduced motion", () => {
    const css = [
      new URL("../../../../../../packages/ui/src/core/application.css", import.meta.url),
      new URL("../../../../../../packages/ui/src/core/workbench.css", import.meta.url),
      new URL("../../../../../../packages/ui/src/core/theme-tokens.css", import.meta.url),
      new URL("../../../../../../packages/ui/src/core/sidebar.css", import.meta.url),
    ]
      .map((url) => readFileSync(url, "utf8"))
      .join("\n");
    const pulseKeyframes = css.slice(
      css.indexOf("@keyframes sidebar-status-pulse"),
      css.indexOf("/* 固定列表与时间线中的项目名称胶囊"),
    );

    expect(css).toContain("--ui-color-task-running: light-dark(#087cf0, #75acf5);");
    expect(css).toContain("--ui-color-task-waiting: light-dark(#c97a00, #eab348);");
    expect(css).toContain("--ui-color-task-completed: light-dark(#15803d, #4ade80);");
    expect(css).toContain("--ui-color-task-failed: light-dark(#ed1b2e, #f47067);");
    expect(css).toContain("--ui-color-task-glyph: light-dark(#ffffff, #161a20);");
    expect(css).toContain(".sidebar-status-indicator.text-task-waiting::after {");
    expect(css).toContain("animation: sidebar-status-pulse 2.2s");
    expect(pulseKeyframes).toContain("transform: scale(");
    expect(pulseKeyframes).not.toContain("box-shadow");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.sidebar-status-indicator\.text-task-waiting::after[\s\S]*?animation: none;/u,
    );
  });

  it("shows a borderless 14px blue spinner arc while running", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention={null}
        isAwaitingApproval={false}
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="任务运行中"');
    expect(markup).toContain('data-task-status="running"');
    expect(markup).toContain("sidebar-status-indicator");
    expect(markup).toContain("text-task-running");
    expect(markup).toContain("sidebar-status-spinner");
    expect(markup).toContain("motion-reduce:animate-none");
    expect(markup).not.toContain("task-age");
  });

  it("任务继续执行时优先显示待回答标记并与待审批图标区分", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="input"
        isAwaitingApproval={false}
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );
    expect(markup).toContain('aria-label="任务有待回答的问题"');
    expect(markup).toContain('data-task-status="input"');
    expect(markup).toContain("text-task-waiting");
    expect(markup).toContain("sidebar-status-input");
    expect(markup).not.toContain("sidebar-status-spinner");
  });

  it("shows a shield alert badge while awaiting approval", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention={null}
        isAwaitingApproval
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="任务等待审批"');
    expect(markup).toContain('data-task-status="approval"');
    expect(markup).toContain("text-task-waiting");
    expect(markup).toContain("sidebar-status-approval");
    expect(markup).not.toContain("sidebar-status-spinner");
    expect(markup).not.toContain("task-age");
  });

  it("shows a crisp check badge when the reply completes", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="completed"
        isAwaitingApproval={false}
        isRunning={false}
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="AI 回复已完成"');
    expect(markup).toContain('data-task-status="completed"');
    expect(markup).toContain("text-task-completed");
    expect(markup).toContain("sidebar-status-completed");
    expect(markup).not.toContain("sidebar-status-spinner");
    expect(markup).not.toContain("task-age");
  });

  it("shows a crisp error badge when the reply is interrupted", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="failed"
        isAwaitingApproval={false}
        isRunning={false}
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="AI 回复未完成"');
    expect(markup).toContain('data-task-status="failed"');
    expect(markup).toContain("text-task-failed");
    expect(markup).toContain("sidebar-status-failed");
    expect(markup).not.toContain("sidebar-status-spinner");
    expect(markup).not.toContain("task-age");
  });

  it("keeps showing the task age after the task stops", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention={null}
        isAwaitingApproval={false}
        isRunning={false}
        updatedAt={new Date().toISOString()}
      />,
    );

    expect(markup).toContain("task-age");
    expect(markup).not.toContain('aria-label="任务运行中"');
  });
});
