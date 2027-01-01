import type { SavedPromptsRequest, SharedSavedPrompt } from "@codexly/protocol";

/** 迁移、刷新和写操作串行执行，避免迟到读取覆盖刚完成的保存；不创建后台轮询。 */
export function createSavedPromptsSync(options: {
  request: (input: SavedPromptsRequest) => Promise<SharedSavedPrompt[]>;
  readLegacy: () => readonly SharedSavedPrompt[];
  clearLegacy: () => void;
  publish: (prompts: readonly SharedSavedPrompt[]) => void;
}) {
  let migrated = false;
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(action: () => Promise<T>): Promise<T> => {
    const next = tail.then(action);
    tail = next.catch(() => undefined);
    return next;
  };
  const importBatch = async (prompts: readonly SharedSavedPrompt[]) => {
    try {
      await options.request({ action: "import", prompts });
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "PROJECT_PATH_OUTSIDE_WORKSPACE"
      )
        return false;
      throw error;
    }
  };
  const initialize = async () => {
    if (migrated) return;
    const legacy = options.readLegacy();
    let complete = true;
    for (let offset = 0; offset < legacy.length; offset += 100) {
      const batch = legacy.slice(offset, offset + 100);
      if (await importBatch(batch)) continue;
      // 同一浏览器的旧数据可能跨多个授权范围。整批回滚后按项目分别导入。
      // 保留原始副本供下次启动重试，已成功的条目由后台回执去重。
      complete = false;
      const projects = new Set(batch.map((prompt) => prompt.projectId));
      if (projects.size > 1) {
        for (const project of projects)
          await importBatch(batch.filter((prompt) => prompt.projectId === project));
      }
    }
    if (complete) options.clearLegacy();
    migrated = true;
  };
  const run = (input: SavedPromptsRequest) =>
    enqueue(async () => {
      await initialize();
      const prompts = await options.request(input);
      options.publish(prompts);
      return prompts;
    });
  let refresh: Promise<SharedSavedPrompt[]> | undefined;
  return {
    run,
    refresh() {
      // 分屏的多个订阅和同一轮 focus/visibility 事件只发起一次刷新。
      return (refresh ??= run({ action: "list" }).finally(() => {
        refresh = undefined;
      }));
    },
  };
}
