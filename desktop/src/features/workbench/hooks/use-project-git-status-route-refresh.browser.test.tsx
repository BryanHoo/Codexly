import { expect, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { useInspectorContextActivation } from "@codexly/workbench/use-inspector-task";
import { useProjectGitStatusRefresh } from "@codexly/workbench/use-project-git-status";

type HarnessProps = Readonly<{
  isPending: boolean;
  refetch: () => Promise<unknown>;
  routeScope: string;
}>;

function Harness({ isPending, refetch, routeScope }: HarnessProps) {
  useProjectGitStatusRefresh({
    scopeKey: routeScope,
    enabled: !isPending,
    coordinator: { observeProject: () => () => undefined, refreshObservedProject: refetch },
    projectId: "project-a",
    rootPath: "/repo",
    worktree: false,
  });
  return null;
}

test("switching away from and back to a task refreshes the project Git status", async () => {
  const refetch = vi.fn(async () => undefined);
  await using screen = await render(
    <Harness isPending refetch={refetch} routeScope="project-a:task-a:/repo" />,
  );

  await screen.rerender(
    <Harness isPending={false} refetch={refetch} routeScope="project-a:task-a:/repo" />,
  );
  expect(refetch).not.toHaveBeenCalled();

  await screen.rerender(
    <Harness isPending={false} refetch={refetch} routeScope="project-a:task-b:/repo" />,
  );
  await vi.waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));

  await screen.rerender(
    <Harness isPending={false} refetch={refetch} routeScope="project-a:task-a:/repo" />,
  );
  await vi.waitFor(() => expect(refetch).toHaveBeenCalledTimes(2));
});

test("新计划只在同一任务的面板可见期间切换上下文，重开及回看历史不抢占选择", async () => {
  const select = vi.fn();
  function Activation({ scope, plan }: { scope: string; plan: boolean | undefined }) {
    useInspectorContextActivation(
      scope,
      plan === undefined
        ? undefined
        : { goal: null, plan: plan ? { explanation: "preview", steps: [] } : null },
      select,
    );
    return null;
  }
  await using screen = await render(<Activation scope="task" plan={true} />);
  await screen.rerender(<Activation scope="task" plan={undefined} />);
  await screen.rerender(<Activation scope="task" plan={true} />);
  await screen.rerender(<Activation scope="other" plan={false} />);
  await screen.rerender(<Activation scope="task" plan={true} />);
  expect(select).not.toHaveBeenCalled();
  await screen.rerender(<Activation scope="task" plan={false} />);
  await screen.rerender(<Activation scope="task" plan={true} />);
  expect(select).toHaveBeenCalledExactlyOnceWith("context");
});
