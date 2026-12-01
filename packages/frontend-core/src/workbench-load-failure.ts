type WorkbenchLoadFailures = Readonly<{
  startup: boolean;
  tasks: boolean;
  skills: boolean;
  settings: boolean;
}>;

export type WorkbenchLoadFailure = keyof WorkbenchLoadFailures;

export function getWorkbenchLoadFailure({
  startup,
  tasks,
  skills,
  settings,
}: WorkbenchLoadFailures): WorkbenchLoadFailure | undefined {
  // 优先提示影响范围更广的启动和任务列表错误，再提示工作台配置数据的读取错误。
  if (startup) return "startup";
  if (tasks) return "tasks";
  if (skills) return "skills";
  if (settings) return "settings";
  return undefined;
}
