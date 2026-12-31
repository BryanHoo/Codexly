import { invoke } from "./native-invoke.js";

export async function dismissTaskNotifications(tasks: readonly Readonly<{ projectId: string; taskId: string }>[]): Promise<void> {
  await invoke("dismiss_task_notifications", { tasks });
}
