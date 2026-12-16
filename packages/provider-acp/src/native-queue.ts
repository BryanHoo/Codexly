import { AgentMessageAttachmentSchema, type AgentMessageAttachment } from "@codexly/protocol";
import { Value } from "@sinclair/typebox/value";
import { Type } from "@sinclair/typebox";
import type { AgentQueueRecord, AgentQueueRepository } from "@codexly/core";
import { FileTaskQueueRepository } from "@codexly/core/file-task-queue";
import { isStoredTaskQueue } from "@codexly/protocol/task-queue-storage";
import { join } from "node:path";

function records(value: unknown, project: string, task: string): AgentQueueRecord[] {
  if (
    !isStoredTaskQueue(value) ||
    value.some((entry) => entry.projectId !== project || entry.taskId !== task)
  )
    throw new Error("Invalid native ACP queue");
  return value;
}

// 旧文件只在首次访问时读取。Rust 事务负责合并、去重和抢占，宿主负责协议校验和投递。
type LegacyFiles = ReadonlyMap<string, { path: string; attachment: AgentMessageAttachment }>;
const LegacyFilesSchema = Type.Array(
  Type.Object({ path: Type.String({ minLength: 1 }), attachment: AgentMessageAttachmentSchema }),
);

export interface AcpQueueRepository extends AgentQueueRepository {
  legacyAttachments?(project: string, task: string): Promise<LegacyFiles>;
  allocateBatch?: (project: string, task: string) => Promise<string>;
  reconcileBatches?(project: string, task: string): Promise<void>;
}

export function nativeQueue(
  directory: string,
  request: (payload: unknown) => Promise<unknown>,
): AcpQueueRepository {
  const files = new FileTaskQueueRepository(join(directory, "queues"));
  async function call(projectId: string, taskId: string, action: string, params: object = {}) {
    const payload = { projectId, taskId, action, ...params };
    const result = await request(payload);
    if (result && typeof result === "object" && "legacy" in result) {
      const web = records(result.legacy, projectId, taskId);
      const desktop = await files.listQueue(projectId, taskId);
      await request({ projectId, taskId, action: "import", web, desktop });
      return request(payload);
    }
    return result;
  }
  function record(value: unknown, project: string, task: string) {
    const item = records([value], project, task)[0];
    if (!item) throw new Error("Missing native queue item");
    return item;
  }
  // 同一次列表映射中的 UUID 共用一次读取。结束后立即释放，避免其他操作复用失效的授权快照。
  const pending = new Map<string, Promise<LegacyFiles>>();
  return {
    legacyAttachments(project, task) {
      const key = JSON.stringify([project, task]);
      const active = pending.get(key);
      if (active) return active;
      const result = call(project, task, "legacyAttachments")
        .then((value) => {
          if (!Value.Check(LegacyFilesSchema, value))
            throw new Error("Invalid legacy queue attachments");
          return new Map(value.map((item) => [item.attachment.id, item]));
        })
        .finally(() => pending.delete(key));
      pending.set(key, result);
      return result;
    },
    async allocateBatch(project, task) {
      const batch = await call(project, task, "allocate");
      if (typeof batch !== "string" || !/^[0-9a-f-]{36}$/u.test(batch))
        throw new Error("Invalid native queue batch");
      return batch;
    },
    async reconcileBatches(project, task) {
      await call(project, task, "reconcile");
    },
    async nextQueue(project, task) {
      const result = await call(project, task, "next");
      return result === null ? undefined : record(result, project, task);
    },
    async listQueue(project, task) {
      return records(await call(project, task, "list"), project, task);
    },
    async addQueue(item) {
      const { projectId, taskId } = item;
      return record(await call(projectId, taskId, "add", { record: item }), projectId, taskId);
    },
    async updateQueue(project, task, id, input, status) {
      const result = await call(project, task, "update", { id, input, status });
      return result === null ? undefined : record(result, project, task);
    },
    async deleteQueue(project, task, id) {
      return (await call(project, task, "delete", { id })) === true;
    },
    async reorderQueue(project, task, ids) {
      await call(project, task, "reorder", { ids });
    },
    async setQueueExecution({ projectId, taskId, id, input }, execution, automatic) {
      return (
        (await call(projectId, taskId, "execution", { id, input, execution, automatic })) === true
      );
    },
  };
}
