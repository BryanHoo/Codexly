import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DropdownMenu } from "../../../shared/components/core/dropdown-menu.js";
import {
  ProjectActionMenu,
  ProjectActions,
  TaskStatusIndicator,
  TaskActionMenu,
} from "./project-sidebar.js";
import { ProjectRemoveDialog } from "./project-remove-dialog.js";
import { ProjectRenameDialog } from "./project-rename-dialog.js";
import { TaskDeleteDialog } from "./task-delete-dialog.js";

describe("TaskActionMenu", () => {
  it("offers permanent deletion directly after archive", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu open>
        <TaskActionMenu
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

  it("offers rename, archived tasks and remove commands in that order", () => {
    const markup = renderToStaticMarkup(
      <DropdownMenu open>
        <ProjectActionMenu
          isPending={false}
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
    expect(markup.match(/data-slot="dropdown-menu-item"/gu)).toHaveLength(3);
    expect(markup.indexOf("重命名")).toBeLessThan(markup.indexOf("已归档"));
    expect(markup.indexOf("已归档")).toBeLessThan(markup.indexOf("删除"));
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
    expect(removeMarkup).toContain("CodeAgent 任务记录");
  });
});

describe("TaskStatusIndicator", () => {
  it("uses distinct status colors and a running glow that respects reduced motion", () => {
    const css = [
      new URL("../../../shared/styles/globals.css", import.meta.url),
      new URL("../../../shared/styles/workbench.css", import.meta.url),
      new URL("../../../../../../packages/ui/src/core/theme-tokens.css", import.meta.url),
    ]
      .map((url) => readFileSync(url, "utf8"))
      .join("\n");
    const keyframes = css.slice(
      css.indexOf("@keyframes task-running-glow-breathe"),
      css.indexOf(
        "@media (prefers-reduced-motion: reduce)",
        css.indexOf("@keyframes task-running-glow-breathe"),
      ),
    );
    const statusStyles = css.slice(
      css.indexOf(".task-status-dot {"),
      css.indexOf("@media (hover: none)"),
    );

    expect(css).toContain("@keyframes task-running-glow-breathe");
    expect(css).toContain("--ui-color-task-running: light-dark(#087cf0, #75acf5);");
    expect(css).toContain("--ui-color-task-waiting: light-dark(#e59a00, #daaa3f);");
    expect(css).toContain("--ui-color-task-completed: light-dark(#4d7c0f, #9fbd73);");
    expect(css).toContain("--ui-color-task-failed: light-dark(#ed1b2e, #f47067);");
    expect(css).toContain("animation: task-running-glow-breathe 1.2s");
    expect(keyframes).toContain("opacity: 0.2");
    expect(keyframes).toContain("opacity: 0.45");
    expect(keyframes).not.toContain("box-shadow");
    expect(statusStyles).not.toContain("box-shadow");
    expect(statusStyles.slice(0, statusStyles.indexOf(".text-task-running"))).not.toContain(
      "transform",
    );
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.text-task-running \.task-status-dot::after[\s\S]*?animation: none;/u,
    );
  });

  it("shows a primary breathing dot while running", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention={null}
        isAwaitingApproval={false}
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="任务运行中"');
    expect(markup).toContain("text-task-running");
    expect(markup).toContain("task-status-dot");
    expect(markup).toContain("size-2");
    expect(markup).not.toContain("lucide-");
    expect(markup).not.toContain("task-age");
  });

  it("任务继续执行时优先显示待回答标记", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="input"
        isAwaitingApproval={false}
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );
    expect(markup).toContain('aria-label="任务有待回答的问题"');
    expect(markup).toContain("text-task-waiting");
    expect(markup).not.toContain("task-status-dot");
  });

  it("shows a refined yellow clock while awaiting approval", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention={null}
        isAwaitingApproval
        isRunning
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="任务等待审批"');
    expect(markup).toContain("text-task-waiting");
    expect(markup).toContain("lucide-clock-3");
    expect(markup).toContain("size-3.5");
    expect(markup).toContain("stroke-[2.25]");
    expect(markup).not.toContain("task-status-dot");
    expect(markup).not.toContain("animate-spin");
    expect(markup).not.toContain("task-age");
  });

  it("shows a refined green check icon when the reply completes", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="completed"
        isAwaitingApproval={false}
        isRunning={false}
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="AI 回复已完成"');
    expect(markup).toContain("text-task-completed");
    expect(markup).toContain("lucide-circle-check");
    expect(markup).toContain("size-3.5");
    expect(markup).toContain("stroke-[2.25]");
    expect(markup).not.toContain("task-status-dot");
    expect(markup).not.toContain("task-age");
  });

  it("shows a refined red error icon when the reply is interrupted", () => {
    const markup = renderToStaticMarkup(
      <TaskStatusIndicator
        attention="failed"
        isAwaitingApproval={false}
        isRunning={false}
        updatedAt="2026-07-23T00:01:00.000Z"
      />,
    );

    expect(markup).toContain('aria-label="AI 回复未完成"');
    expect(markup).toContain("text-task-failed");
    expect(markup).toContain("lucide-circle-x");
    expect(markup).toContain("size-3.5");
    expect(markup).toContain("stroke-[2.25]");
    expect(markup).not.toContain("task-status-dot");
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
