import { expect, it, vi } from "vitest";

import { createTaskStore as createWebStore } from "../../../../../apps/web/src/features/conversation/runtime/task-store.js";
import {
  createResponse,
  eventEnvelope,
  runningItemKey,
} from "../../../../../apps/web/src/features/conversation/runtime/task-store.test-support.js";
import {
  createTaskStore as createDesktopStore,
  MAX_TASK_COMMAND_OUTPUT_BYTES,
  RETAINED_COMMAND_OUTPUT_MARKER,
} from "./task-store.js";

type Snapshot = NonNullable<
  Parameters<typeof createWebStore>[1] & Parameters<typeof createDesktopStore>[1]
>;

it.each([
  ["Web", createWebStore],
  ["桌面", createDesktopStore],
] as const)("%s 反复超限和重建预算时只淘汰真实命令输出", (_, createStore) => {
  const store = createStore(
    { projectId: "project-1", taskId: "task-1" },
    createResponse() as Snapshot,
  );
  let sequence = 10;
  const output = "x".repeat(999_999) + "\n";
  const append = (index: number, delta = output) =>
    store.getState().applyEvents([
      {
        ...eventEnvelope(++sequence),
        type: "command.output_delta",
        turnId: "turn-running",
        itemId: `cmd-${index}`,
        payload: { delta },
      },
    ]);

  for (let i = 0; i < 9; i++) append(i);
  const first = store.getState().itemStoresByKey.get(runningItemKey("cmd-0"))!;
  const omitted = { bytes: output.length, lines: 1 };
  expect(first.read()).toMatchObject({
    output: RETAINED_COMMAND_OUTPUT_MARKER,
    outputOmitted: omitted,
  });
  const notify = vi.fn();
  const unsubscribe = first.subscribe(notify);
  append(9);
  expect(first.read()).toMatchObject({ outputOmitted: omitted });
  append(0, "");
  store.getState().prependHistory(createResponse({ turns: [] }) as Snapshot);
  append(10);
  expect(first.read()).toMatchObject({ outputOmitted: omitted });
  expect(notify).not.toHaveBeenCalled();
  unsubscribe();

  // 仍在运行的命令可以继续输出，下一次淘汰只能累计新增的正文。
  append(0, "新\n");
  expect(first.read()).toMatchObject({ output: "新\n", outputOmitted: omitted });
  for (let i = 11; i <= 19; i++) append(i);
  expect(first.read()).toMatchObject({
    output: RETAINED_COMMAND_OUTPUT_MARKER,
    outputOmitted: { bytes: output.length + 4, lines: 2 },
  });
  const { commandOutputBytes, itemStoresByKey } = store.getState();
  expect(commandOutputBytes).toBeLessThanOrEqual(MAX_TASK_COMMAND_OUTPUT_BYTES);
  expect(commandOutputBytes).toBe(
    [...itemStoresByKey.values()].reduce(
      (total, item) => total + (item.readCommandOutput()?.outputBytes ?? 0),
      0,
    ),
  );
});
