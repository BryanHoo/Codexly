import type {
  AcpConfigValues,
  AgentEngine,
  AgentPromptInput,
  AgentReviewTarget,
  AgentTask,
  AgentTaskSnapshotResponse,
  AgentTurnOptions,
  SubmitTaskRequest,
  SubmitTaskResponse,
} from "@codexly/protocol";
import { readSubmittedAcpSnapshot } from "./task-snapshot.js";

interface SubmitClient {
  submitTask(
    projectId: string,
    input: SubmitTaskRequest,
    options: { idempotencyKey: string },
  ): Promise<SubmitTaskResponse>;
  readTask?(projectId: string, taskId: string): Promise<AgentTaskSnapshotResponse>;
}

type Target = Readonly<{
  projectId: string;
  idempotencyKey: string;
  onTaskCreated?: (task: AgentTask) => void;
}>;

async function submit(client: SubmitClient, target: Target, request: SubmitTaskRequest) {
  const result = await client.submitTask(target.projectId, request, {
    idempotencyKey: target.idempotencyKey,
  });
  if (result.createdTask) target.onTaskCreated?.(result.createdTask);
  return result;
}

export function startPromptTurn(
  client: SubmitClient,
  options: Target & {
    input: AgentPromptInput;
    turnOptions: AgentTurnOptions;
    taskId?: string;
    workspacePath?: string;
  },
) {
  return submit(client, options, {
    type: "prompt",
    ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    input: options.input,
    options: options.turnOptions,
  });
}

export function startTaskReview(
  client: SubmitClient,
  options: Target & {
    target: AgentReviewTarget;
    taskId?: string;
  },
) {
  return submit(client, options, {
    type: "review",
    target: options.target,
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
  });
}

export type PromptStopAttempt = Readonly<{
  signal: AbortSignal;
  wait<T>(operation: Promise<T>): Promise<T>;
}>;

/** 新建和接续都由后台用同一个幂等键完成目录登记与首发。收到回执后立即释放配置锁，
 * 之后的快照只用于渲染，读取失败不影响已确认的提交结果。 */
export async function startAcpTask(
  client: SubmitClient,
  options: Target & {
    engine: AgentEngine;
    input: AgentPromptInput;
    workspacePath?: string;
    continuationSourceTaskId?: string;
    stop?: PromptStopAttempt | undefined;
    configure: (
      execute: (overrides: AcpConfigValues) => Promise<SubmitTaskResponse>,
    ) => Promise<SubmitTaskResponse>;
  },
) {
  if (!client.readTask) throw new Error("ACP 任务读取端口不可用");
  const { projectId, engine, input, stop, workspacePath, continuationSourceTaskId } = options;
  const result = await options.configure((overrides) => {
    stop?.signal.throwIfAborted();
    const operation = submit(client, options, {
      type: "acp-prompt",
      engine,
      input,
      initialConfig: null,
      ...(continuationSourceTaskId === undefined
        ? {
            ...(workspacePath && projectId !== "temporary" ? { workspacePath } : {}),
            ...(Object.keys(overrides).length ? { configOverrides: overrides } : {}),
          }
        : { continuationSourceTaskId, configOverrides: overrides }),
    });
    return stop?.wait(operation) ?? operation;
  });
  stop?.signal.throwIfAborted();
  const acpSnapshot = await readSubmittedAcpSnapshot(
    projectId,
    result.taskId,
    client.readTask.bind(client, projectId, result.taskId),
  );
  return acpSnapshot ? { ...result, acpSnapshot } : result;
}
