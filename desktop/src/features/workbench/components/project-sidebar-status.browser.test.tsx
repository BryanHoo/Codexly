import { useState, type ComponentProps, type ComponentType } from "react";
import type { AgentTask } from "@codexly/protocol";
import { page, userEvent } from "vitest/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { ProjectStatusIndicator } from "@codexly/ui/core/project-status-indicator";
import { render } from "../../../../tests/browser/render-component.js";

import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";

import { i18n } from "../../../i18n/i18n.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { recordNativeTaskActivity, recordRunningTaskActivity } from "@codexly/client/runtime/task-activity";
import { useProjectReordering } from "@codexly/workbench/use-project-reordering";
import { ProjectSidebarTaskList } from "./project-sidebar-task-list.js";

vi.mock("../../projects/project-context.js", () => ({
  useProjectData: () => ({ client: {} }),
}));

// 完成任务会渲染可导航的任务行；布局测试仅替换链接，保留真实链接及状态布局。
// 保留其余路由导出，避免 worktree 等子组件在模块加载时因缺少 useNavigate 而失败。
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-router")>(),
  createLink: (Component: ComponentType<ComponentProps<"a"> & { taskActive: boolean }>) =>
    ({ params: _params, to, ...props }: ComponentProps<"a"> & {
      params?: unknown;
      taskActive: boolean;
      to?: string;
    }) => <Component href={to} {...props} />,
  Link: ({ children, params: _params, to: _to, ...props }: ComponentProps<"a"> & {
    params?: unknown;
    to?: string;
  }) => <a {...props}>{children}</a>,
}));

const project = {
  createdAt: "2026-10-08T00:00:00Z",
  id: "project-a",
  name: "Codexly",
  roots: [{ id: "root", path: "/workspace/Codexly" }],
};
const taskActivity = recordNativeTaskActivity(new Map(), {
  projectId: project.id,
  taskId: "unloaded-task",
  taskName: "Task",
  status: "completed",
  requiresApproval: false,
});

type TaskListProps = ComponentProps<typeof ProjectSidebarTaskList>;

function view(expanded = false, tasks: readonly AgentTask[] = [],
  overrides?: Partial<TaskListProps>,
) {
  const props: TaskListProps = {
    client: { listTasks: vi.fn(), readTaskSessionId: vi.fn() }, archiveTask: vi.fn(), deleteTask: vi.fn(),
    expandedProjects: new Set(expanded ? [project.id] : []),
    expandedTaskProjects: new Set(), fetchNextProjectTaskPage: vi.fn(),
    getProjectReorderProps: vi.fn(() => ({})) as unknown as ComponentProps<
      typeof ProjectSidebarTaskList
    >["getProjectReorderProps"],
    isPending: false, isProjectActionPending: false,
    isProjectAddPending: false, normalizedQuery: "",
    onOpenTemporaryDraft: vi.fn(), onOpenProjectDraft: vi.fn(), onOpenArchived: vi.fn(),
    onOpenProjectPicker: vi.fn(), onRemoveProject: vi.fn(), onRenameProject: vi.fn(),
    orderedProjects: [project], pinTask: vi.fn(), pinnedTasks: [],
    projectOrderAnnouncement: "", projectTaskStates: new Map(), reorderingProjectId: null,
    setExpandedTaskProjects: vi.fn(), setRenamingTask: vi.fn(), taskActionPending: false,
    taskActivity, taskSearch: { error: null, isPending: false },
    tasksByProjectId: new Map([[project.id, tasks]]), toggleProject: vi.fn(),
    ...overrides,
  };
  // 与工作台一样由外层网格约束高度，避免快捷区根据自身内容反复调整预览数量。
  return <TooltipProvider><div style={{ display: "grid", width: 280, height: 380 }}><ProjectSidebarTaskList {...props} /></div></TooltipProvider>;
}

it("指针越过项目后立即释放时提交最后一次移动的顺序", async () => {
  const projects = [project, { ...project, id: "project-b", name: "Second" }];
  const onReorder = vi.fn(async () => true);
  function Sidebar() {
    const { orderedProjects, getProjectReorderProps } = useProjectReordering({ projects, onReorder });
    return view(false, [], { orderedProjects, getProjectReorderProps });
  }

  await using screen = await render(<Sidebar />);
  const first = screen.getByText("Codexly").element().closest("button");
  if (!first) throw new Error("Expected a draggable project button");
  const target = screen.getByText("Second").element().getBoundingClientRect();
  // 合成指针没有原生捕获状态。让移动和释放处于同一个事件循环，覆盖 React 尚未提交的窗口。
  first.setPointerCapture = vi.fn();
  for (const type of ["pointerdown", "pointermove", "pointerup"]) {
    first.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerId: 9, clientX: target.left + 1,
      clientY: type === "pointerdown" ? first.getBoundingClientRect().top : target.bottom - 1,
    }));
  }
  expect(onReorder).toHaveBeenCalledWith(["project-b", project.id]);
});

it("在下方项目启动任务再滚回顶部时，首个项目的悬停、点击和运行图标仍对应原任务", async () => {
  const projects = [project, { ...project, id: "project-b", name: "Second" }];
  const tasksByProjectId = new Map(projects.map(({ id, name }) => [
    id, Array.from({ length: 5 }, (_, index) => ({
      id: `task-${index}`, projectId: id, title: `${name} ${index}`, pinned: false, updatedAt: project.createdAt,
    })),
  ]));
  // 从三个运行任务增至四个，顶部快捷区的“查看全部”始终存在，首行坐标可直接比较。
  const firstRunning = recordRunningTaskActivity(new Map(), project.id, "task-0");
  const secondRunning = recordRunningTaskActivity(firstRunning, "project-b", "task-0");
  const props = {
    orderedProjects: projects,
    tasksByProjectId,
    expandedProjects: new Set(projects.map(p => p.id)),
    taskActivity: recordRunningTaskActivity(secondRunning, "project-b", "task-1"),
  };
  await using screen = await render(view(true, [], props));
  const tree = screen.getByTestId("project-tree-scroll");
  const scroll = tree.element();
  const first = tree.getByText("Codexly 0").element();
  const rect = first.getBoundingClientRect();
  scroll.scrollTop = scroll.scrollHeight;
  await userEvent.hover(tree.getByText("Second 4"));
  expect(first.getBoundingClientRect().bottom).toBeLessThan(scroll.getBoundingClientRect().top);
  await screen.rerender(view(true, [], {
    ...props, taskActivity: recordRunningTaskActivity(props.taskActivity, "project-b", "task-4"),
  }));
  scroll.scrollTop = 0;

  // 按滚动前的屏幕坐标命中，不能让定位器自动滚动到目标并掩盖错位。
  await expect.poll(() => document.elementFromPoint(rect.left + 10, rect.top + rect.height / 2)).toBe(first);
  await userEvent.hover(first);
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("Codexly 0");
  const link = first.closest("a")!;
  const click = vi.fn((event: Event) => event.preventDefault());
  link.addEventListener("click", click, { once: true });
  await userEvent.click(first);
  expect(click).toHaveBeenCalledOnce();
  const spinner = link.querySelector(".sidebar-status-spinner")!;
  const slot = spinner.parentElement!.getBoundingClientRect();
  // 旋转时 SVG 外接矩形会变化，图标的布局尺寸和圆心必须始终对齐操作槽。
  expect(spinner.clientWidth).toBeCloseTo(slot.width);
  const icon = spinner.getBoundingClientRect();
  expect(icon.left + icon.width / 2).toBeCloseTo(slot.left + slot.width / 2);
  expect(icon.top + icon.height / 2).toBeCloseTo(slot.top + slot.height / 2);
  const rotation = getComputedStyle(spinner).transform;
  await expect.poll(() => getComputedStyle(spinner).transform).not.toBe(rotation);
});

it("keeps the exhausted pagination label left of collapse", async () => {
  await i18n.changeLanguage("zh-CN");
  const tasks: AgentTask[] = Array.from({ length: 6 }, (_, index) => ({
    id: `task-${String(index)}`, pinned: false, projectId: project.id,
    title: `任务 ${String(index + 1)}`, updatedAt: project.createdAt,
  }));
  function Sidebar() {
    const [expandedTaskProjects, setExpandedTaskProjects] = useState<ReadonlySet<string>>(new Set());
    return view(true, tasks, { expandedTaskProjects, setExpandedTaskProjects });
  }
  await using screen = await render(<Sidebar />);
  const history = screen.getByTestId("project-tree-scroll");
  const more = history.getByRole("button", { name: "显示更多", exact: true });
  const left = more.element().getBoundingClientRect().left;
  await more.click();
  const exhausted = history.getByRole("button", { name: "没有更多", exact: true });
  const collapse = history.getByRole("button", { name: "收起", exact: true });
  await expect.element(exhausted).toBeDisabled();
  expect(exhausted.element().getBoundingClientRect().left).toBe(left);
  expect(collapse.element().getBoundingClientRect().left).toBeGreaterThan(left);
  await collapse.click();
  await expect.element(more).toBeVisible();
});

describe("collapsed project status", () => {
  // 完成任务也会出现在顶部快捷列表；将项目状态断言限定在项目树，避免匹配两个同名状态。
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    // 浏览器在测试文件间复用鼠标位置，先移出项目区，确保初始状态不受上个用例悬停影响。
    await userEvent.unhover(document.body);
  });
  it("shares the rightmost action slot and restores hover actions without layout shift", async () => {
    await i18n.changeLanguage("zh-CN");
    await using screen = await render(view());
    const status = screen.getByTestId("project-tree-scroll").getByRole("status", { name: "AI 回复已完成", includeHidden: true });
    const create = screen.getByRole("button", { name: "在 Codexly 中新建任务", exact: true });
    await expect.element(status).toBeVisible();
    const statusRect = status.element().getBoundingClientRect();
    const actionRect = create.element().getBoundingClientRect();
    expect(Math.abs((statusRect.x + statusRect.width / 2) - (actionRect.x + actionRect.width / 2))).toBeLessThan(1);
    await userEvent.hover(create);
    await expect.element(status).not.toBeVisible();
    await expect.poll(() => getComputedStyle(create.element()).opacity).toBe("1");
    expect(create.element().getBoundingClientRect().x).toBe(actionRect.x);
    await userEvent.unhover(create);
    await expect.element(status).toBeVisible();
    await screen.rerender(view(true));
    expect(document.querySelector(".project-status")).toBeNull();
  });

  it("hides the project summary when keyboard focus needs the action slot", async () => {
    await using screen = await render(view());
    const status = screen.getByTestId("project-tree-scroll").getByRole("status", { name: "AI 回复已完成", includeHidden: true });
    screen.getByRole("button", { name: "在 Codexly 中新建任务", exact: true }).element().focus();
    await expect.element(status).not.toBeVisible();
  });

  it("keeps the desktop summary visible in a narrow desktop window", async () => {
    await page.viewport(390, 844);
    try {
      await using screen = await render(view());
      await expect.element(screen.getByTestId("project-tree-scroll").getByRole("status", { name: "AI 回复已完成", includeHidden: true })).toBeVisible();
    } finally {
      await page.viewport(1440, 900);
    }
  });

  it("hides the shared summary on a mobile width for web", async () => {
    await page.viewport(390, 844);
    try {
      await using _rendered1 = await render(<ProjectStatusIndicator hideOnMobile status="completed"
        labels={{ completed: "Complete", approval: "Approval", running: "Running" }} />);
      await expect.element(document.querySelector(".project-status") as HTMLElement).not.toBeVisible();
    } finally {
      await page.viewport(1440, 900);
    }
  });
});

it("shows the historical task's ACP icon when only Codex is enabled", async () => {
  const task: AgentTask = {
    engine: "acp-antigravity-acp",
    id: "antigravity-history",
    pinned: false,
    projectId: project.id,
    title: "历史任务",
    updatedAt: project.createdAt,
  };
  await using screen = await render(
    <SelectedEnginesContext value={["codex"]}>{view(true, [task])}</SelectedEnginesContext>,
  );
  const row = screen.getByTestId("project-tree-scroll").getByRole("link", { name: /历史任务/u });
  const icon = row.getByRole("img", { name: "antigravity", exact: true });
  await expect.element(icon).toBeVisible();
  const glyph = icon.element().querySelector("use");
  expect(glyph?.getAttribute("href")).toMatch(/#antigravity$/u);
  await expect.poll(() => glyph?.getBBox().width ?? 0).toBeGreaterThan(0);
  expect(icon.element().getBoundingClientRect().width).toBe(14);
});

it("原目录丢失时常显警告，点击只打开对应项目的关联选择器", async () => {
  await i18n.changeLanguage("zh-CN");
  const missing = { ...project, roots: [{ ...project.roots[0]!, missing: true }] };
  const onOpenProjectPicker = vi.fn();
  const onOpenProjectDraft = vi.fn();
  await using screen = await render(view(false, [], {
    orderedProjects: [missing], onOpenProjectPicker, onOpenProjectDraft,
  }));
  const warning = screen.getByRole("button", { name: /找不到原路径/ });
  await expect.element(warning).toBeVisible();
  expect(getComputedStyle(warning.element()).opacity).toBe("1");
  await userEvent.hover(warning);
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("/workspace/Codexly");
  await userEvent.click(warning);
  expect(onOpenProjectPicker).toHaveBeenCalledWith(missing);
  expect(onOpenProjectDraft).not.toHaveBeenCalled();
  await screen.rerender(view());
  await expect.element(screen.getByRole("button", { name: "在 Codexly 中新建任务" })).toBeInTheDocument();
});

it.each([false, true])("项目菜单允许关联新文件夹，原目录缺失为 %s", async (missing) => {
  await i18n.changeLanguage("zh-CN");
  const target = { ...project, roots: [{ ...project.roots[0]!, missing }] };
  const onOpenProjectPicker = vi.fn();
  await using screen = await render(view(false, [], { orderedProjects: [target], onOpenProjectPicker }));
  await screen.getByRole("button", { name: "打开 Codexly 的项目操作菜单" }).click();
  await page.getByRole("menuitem", { name: "关联新文件夹" }).click();
  expect(onOpenProjectPicker).toHaveBeenCalledExactlyOnceWith(target);
});
