import { ACP_PROJECT_CAPACITY } from "./task-common.js";
import { ACP_AGENT_INSTALL_FAILED } from "./acp-agent-catalog.js";
import { Type, type Static } from "@sinclair/typebox";

import { AgentReviewTargetSchema, AgentTaskSchema } from "./agent-attachments.js";
import { AgentTaskPageSchema } from "./agent-runtime.js";
import { EventCheckpointSchema } from "./event-checkpoint.js";
import {
  AgentMcpServerPageSchema,
  AgentPromptInputSchema,
  AgentQueuedSubmissionListSchema,
  AgentQueuedSubmissionSchema,
  AgentTurnSchema,
} from "./agent-task.js";
import { AgentTurnOptionsSchema } from "./project-settings.js";
import { AgentTaskCatalogSchema } from "./task-catalog.js";
import { ProjectRootPathSchema } from "./project-root.js";
import { AgentEngineSchema } from "./agent-engine.js";

export const StartAgentTaskRequestSchema = Type.Object(
  {
    engine: Type.Optional(AgentEngineSchema),
    rootPath: Type.Optional(ProjectRootPathSchema),
    worktreePath: Type.Optional(ProjectRootPathSchema),
  },
  { additionalProperties: false },
);
export type StartAgentTaskRequest = Readonly<Static<typeof StartAgentTaskRequestSchema>>;

export const StartAgentTaskResponseSchema = Type.Object(
  { task: AgentTaskSchema },
  { additionalProperties: false },
);
export type StartAgentTaskResponse = Readonly<Static<typeof StartAgentTaskResponseSchema>>;

export const PinAgentTaskRequestSchema = Type.Object(
  { pinned: Type.Boolean() },
  { additionalProperties: false },
);
export type PinAgentTaskRequest = Readonly<Static<typeof PinAgentTaskRequestSchema>>;

export const PinAgentTaskResponseSchema = Type.Object(
  { pinnedTasks: AgentTaskCatalogSchema, task: AgentTaskSchema },
  { additionalProperties: false },
);
export type PinAgentTaskResponse = Readonly<Static<typeof PinAgentTaskResponseSchema>>;

export const RenameAgentTaskRequestSchema = Type.Object(
  {
    title: Type.String({ maxLength: 200, minLength: 1, pattern: "\\S" }),
    expectedTitle: Type.Optional(AgentTaskSchema.properties.title),
  },
  { additionalProperties: false },
);
export type RenameAgentTaskRequest = Readonly<Static<typeof RenameAgentTaskRequestSchema>>;

export const RenameAgentTaskResponseSchema = Type.Object(
  { task: AgentTaskSchema, taskCatalog: AgentTaskCatalogSchema },
  { additionalProperties: false },
);
export type RenameAgentTaskResponse = Readonly<Static<typeof RenameAgentTaskResponseSchema>>;

export const ArchiveAgentTaskRequestSchema = Type.Object({}, { additionalProperties: false });
export type ArchiveAgentTaskRequest = Readonly<Static<typeof ArchiveAgentTaskRequestSchema>>;

export const ArchiveAgentTaskResponseSchema = Type.Object(
  {
    status: Type.Literal("archived"),
    taskId: Type.String({ minLength: 1 }),
    tasks: AgentTaskPageSchema,
  },
  { additionalProperties: false },
);
export type ArchiveAgentTaskResponse = Readonly<Static<typeof ArchiveAgentTaskResponseSchema>>;

export const UnarchiveAgentTaskRequestSchema = Type.Object({}, { additionalProperties: false });
export type UnarchiveAgentTaskRequest = Readonly<Static<typeof UnarchiveAgentTaskRequestSchema>>;

export const UnarchiveAgentTaskResponseSchema = Type.Object(
  { task: AgentTaskSchema, tasks: AgentTaskPageSchema },
  { additionalProperties: false },
);
export type UnarchiveAgentTaskResponse = Readonly<Static<typeof UnarchiveAgentTaskResponseSchema>>;

export const DeleteAgentTaskRequestSchema = Type.Object({}, { additionalProperties: false });
export type DeleteAgentTaskRequest = Readonly<Static<typeof DeleteAgentTaskRequestSchema>>;

export const DeleteAgentTaskResponseSchema = Type.Object(
  {
    status: Type.Literal("deleted"),
    taskId: Type.String({ minLength: 1 }),
    tasks: AgentTaskPageSchema,
  },
  { additionalProperties: false },
);
export type DeleteAgentTaskResponse = Readonly<Static<typeof DeleteAgentTaskResponseSchema>>;

export const UnsubscribeAgentTaskResponseSchema = Type.Object(
  {
    status: Type.Union([
      Type.Literal("busy"),
      Type.Literal("notLoaded"),
      Type.Literal("notSubscribed"),
      Type.Literal("unsubscribed"),
    ]),
    taskId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type UnsubscribeAgentTaskResponse = Readonly<
  Static<typeof UnsubscribeAgentTaskResponseSchema>
>;

export const ReviewAgentTaskRequestSchema = Type.Object(
  { target: AgentReviewTargetSchema },
  { additionalProperties: false },
);
export type ReviewAgentTaskRequest = Readonly<Static<typeof ReviewAgentTaskRequestSchema>>;

export const ReviewAgentTaskResponseSchema = Type.Object(
  { taskId: Type.String({ minLength: 1 }), turn: AgentTurnSchema },
  { additionalProperties: false },
);
export type ReviewAgentTaskResponse = Readonly<Static<typeof ReviewAgentTaskResponseSchema>>;

export const CompactAgentTaskRequestSchema = Type.Object({}, { additionalProperties: false });
export type CompactAgentTaskRequest = Readonly<Static<typeof CompactAgentTaskRequestSchema>>;

export const CompactAgentTaskResponseSchema = Type.Object(
  { status: Type.Literal("compacting"), taskId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type CompactAgentTaskResponse = Readonly<Static<typeof CompactAgentTaskResponseSchema>>;

export const ForkAgentTaskRequestSchema = Type.Object(
  {
    lastTurnId: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
    lastItemId: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  },
  { additionalProperties: false },
);
export type ForkAgentTaskRequest = Readonly<Static<typeof ForkAgentTaskRequestSchema>>;

export const ForkAgentTaskResponseSchema = Type.Object(
  { task: AgentTaskSchema },
  { additionalProperties: false },
);
export type ForkAgentTaskResponse = Readonly<Static<typeof ForkAgentTaskResponseSchema>>;

export const ReloadAgentMcpServersRequestSchema = Type.Object(
  {
    action: Type.Optional(
      Type.Union([Type.Literal("refresh"), Type.Literal("reconnect"), Type.Literal("reload")]),
    ),
  },
  { additionalProperties: false },
);
export type ReloadAgentMcpServersRequest = Readonly<
  Static<typeof ReloadAgentMcpServersRequestSchema>
>;

export const ReloadAgentMcpServersResponseSchema = AgentMcpServerPageSchema;
export type ReloadAgentMcpServersResponse = Readonly<
  Static<typeof ReloadAgentMcpServersResponseSchema>
>;

export const UploadAgentFeedbackRequestSchema = Type.Object(
  {
    classification: Type.String({ maxLength: 100, minLength: 1 }),
    includeLogs: Type.Boolean(),
    reason: Type.String({ maxLength: 4_000, minLength: 1 }),
  },
  { additionalProperties: false },
);
export type UploadAgentFeedbackRequest = Readonly<Static<typeof UploadAgentFeedbackRequestSchema>>;

export const UploadAgentFeedbackResponseSchema = Type.Object(
  { status: Type.Literal("sent"), taskId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type UploadAgentFeedbackResponse = Readonly<
  Static<typeof UploadAgentFeedbackResponseSchema>
>;

export const StartAgentTurnRequestSchema = Type.Object(
  { input: AgentPromptInputSchema, options: AgentTurnOptionsSchema },
  { additionalProperties: false },
);
export type StartAgentTurnRequest = Readonly<Static<typeof StartAgentTurnRequestSchema>>;

export const StartAgentTurnResponseSchema = Type.Object(
  {
    checkpoint: EventCheckpointSchema,
    taskId: Type.String({ minLength: 1 }),
    turn: AgentTurnSchema,
  },
  { additionalProperties: false },
);
export type StartAgentTurnResponse = Readonly<Static<typeof StartAgentTurnResponseSchema>>;

export const SteerAgentTurnRequestSchema = Type.Object(
  {
    input: AgentPromptInputSchema,
    taskId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type SteerAgentTurnRequest = Readonly<Static<typeof SteerAgentTurnRequestSchema>>;

export const SteerAgentTurnResponseSchema = Type.Object(
  {
    status: Type.Literal("accepted"),
    taskId: Type.String({ minLength: 1 }),
    turnId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type SteerAgentTurnResponse = Readonly<Static<typeof SteerAgentTurnResponseSchema>>;

export const AddAgentQueuedSubmissionRequestSchema = Type.Object(
  {
    clientUserMessageId: Type.String({ minLength: 1 }),
    input: AgentPromptInputSchema,
  },
  { additionalProperties: false },
);
export type AddAgentQueuedSubmissionRequest = Readonly<
  Static<typeof AddAgentQueuedSubmissionRequestSchema>
>;

export const AddAgentQueuedSubmissionResponseSchema = Type.Object(
  { queue: AgentQueuedSubmissionListSchema, queuedSubmission: AgentQueuedSubmissionSchema },
  { additionalProperties: false },
);
export type AddAgentQueuedSubmissionResponse = Readonly<
  Static<typeof AddAgentQueuedSubmissionResponseSchema>
>;

const expectedQueueRevision = Type.Optional(
  Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
export const UpdateAgentQueuedSubmissionRequestSchema = Type.Object(
  {
    expectedRevision: expectedQueueRevision,
    input: AgentPromptInputSchema,
    status: Type.Union([Type.Literal("editing"), Type.Literal("queued")]),
  },
  { additionalProperties: false },
);
export type UpdateAgentQueuedSubmissionRequest = Readonly<
  Static<typeof UpdateAgentQueuedSubmissionRequestSchema>
>;

export const UpdateAgentQueuedSubmissionResponseSchema = AddAgentQueuedSubmissionResponseSchema;
export type UpdateAgentQueuedSubmissionResponse = AddAgentQueuedSubmissionResponse;

export const DeleteAgentQueuedSubmissionResponseSchema = Type.Object(
  { deleted: Type.Boolean(), queue: AgentQueuedSubmissionListSchema },
  { additionalProperties: false },
);
export type DeleteAgentQueuedSubmissionResponse = Readonly<
  Static<typeof DeleteAgentQueuedSubmissionResponseSchema>
>;

export const ReorderAgentQueuedSubmissionsRequestSchema = Type.Object(
  {
    expectedIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true, maxItems: 128 }),
    ),
    queuedSubmissionIds: Type.Array(Type.String({ minLength: 1 }), {
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);
export type ReorderAgentQueuedSubmissionsRequest = Readonly<
  Static<typeof ReorderAgentQueuedSubmissionsRequestSchema>
>;

export const ReorderAgentQueuedSubmissionsResponseSchema = Type.Object(
  { queue: AgentQueuedSubmissionListSchema, status: Type.Literal("reordered") },
  { additionalProperties: false },
);
export type ReorderAgentQueuedSubmissionsResponse = Readonly<
  Static<typeof ReorderAgentQueuedSubmissionsResponseSchema>
>;

export const StartAgentQueuedSubmissionRequestSchema = Type.Object(
  {
    expectedRevision: expectedQueueRevision,
    queuedSubmissionId: Type.Optional(Type.String({ minLength: 1 })),
    expectedTurnId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);
export type StartAgentQueuedSubmissionRequest = Readonly<
  Static<typeof StartAgentQueuedSubmissionRequestSchema>
>;

export const StartAgentQueuedSubmissionResponseSchema = Type.Object(
  {
    queue: AgentQueuedSubmissionListSchema,
    taskId: Type.String({ minLength: 1 }),
    turn: AgentTurnSchema,
  },
  { additionalProperties: false },
);
export type StartAgentQueuedSubmissionResponse = Readonly<
  Static<typeof StartAgentQueuedSubmissionResponseSchema>
>;

/** 独立于前台回合：省略后台 ID 时停止整个会话，提供时仅停止指定原生任务。 */
export const StopAgentSessionRequestSchema = Type.Object(
  {
    taskId: Type.String({ minLength: 1 }),
    backgroundTaskId: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export const StopAgentSessionResponseSchema = Type.Object(
  { status: Type.Literal("accepted"), taskId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type StopAgentSessionRequest = Readonly<Static<typeof StopAgentSessionRequestSchema>>;
export type StopAgentSessionResponse = Readonly<Static<typeof StopAgentSessionResponseSchema>>;

export const InterruptAgentTurnRequestSchema = Type.Object(
  { taskId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type InterruptAgentTurnRequest = Readonly<Static<typeof InterruptAgentTurnRequestSchema>>;

export const InterruptAgentTurnResponseSchema = Type.Object(
  {
    status: Type.Literal("interrupting"),
    taskId: Type.String({ minLength: 1 }),
    turnId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type InterruptAgentTurnResponse = Readonly<Static<typeof InterruptAgentTurnResponseSchema>>;

export const AgentMutationErrorCodeSchema = Type.Union([
  Type.Literal("QUEUE_CHANGED"),
  Type.Literal("TASK_TITLE_CHANGED"),
  Type.Literal("SAVED_PROMPT_CHANGED"),
  Type.Literal("PROJECT_TODO_CHANGED"),
  Type.Literal("PROJECT_TODO_NOT_FOUND"),
  Type.Literal("SUBMISSION_OUTCOME_UNKNOWN"),
  Type.Literal("ACCESS_DENIED"),
  Type.Literal("WEB_ACCESS_CONFLICT"),
  Type.Literal("WEB_ACCESS_UNAVAILABLE"),
  Type.Literal("CONNECTION_CONFLICT"),
  Type.Literal("CONNECTION_SELF"),
  Type.Literal("CONNECTION_DUPLICATE"),
  Type.Literal("CONNECTION_IDENTITY_CHANGED"),
  Type.Literal("CONNECTION_NOT_LAN"),
  Type.Literal("CONNECTION_UNAVAILABLE"),
  Type.Literal("CONNECTION_DISABLED"),
  Type.Literal("IDEMPOTENCY_KEY_REQUIRED"),
  Type.Literal("IDEMPOTENCY_CONFLICT"),
  Type.Literal("IDEMPOTENCY_CAPACITY_EXCEEDED"),
  // 与服务端兜底错误保持一致，避免原始 HTTP 500 被二次误报为协议解析失败。
  Type.Literal("INTERNAL_ERROR"),
  Type.Literal("INVALID_REQUEST"),
  Type.Literal("PROJECT_NOT_FOUND"),
  Type.Literal("PROJECT_ROOT_INVALID"),
  Type.Literal("PROJECT_PATH_IN_USE"),
  Type.Literal("PROJECT_ROOT_CHANGED"),
  Type.Literal("PROJECT_NAME_CHANGED"),
  Type.Literal("PROJECT_PATH_OUTSIDE_WORKSPACE"),
  Type.Literal("PROJECT_PATH_PROTECTED"),
  Type.Literal("PROJECT_PATH_SYMLINK"),
  Type.Literal("PROJECT_FILE_PERMISSION_DENIED"),
  Type.Literal("FILE_OPEN_APPLICATION_UNAVAILABLE"),
  Type.Literal("FILE_OPEN_APPLICATION_FAILED"),
  Type.Literal("INVALID_PATH"),
  Type.Literal("IO_FAILED"),
  Type.Literal("PROJECT_FILE_NOT_FOUND"),
  Type.Literal("PROJECT_FILE_CONFLICT"),
  Type.Literal("PROJECT_FILE_MUTATION_FAILED"),
  Type.Literal("TASK_NOT_FOUND"),
  Type.Literal("TASK_RUNNING"),
  Type.Literal("TASK_SNAPSHOT_BUSY"),
  Type.Literal("TURN_NOT_FOUND"),
  Type.Literal("TURN_NOT_RUNNING"),
  Type.Literal("ATTACHMENT_NOT_FOUND"),
  Type.Literal("PENDING_REQUEST_NOT_FOUND"),
  Type.Literal("PENDING_REQUEST_EXPIRED"),
  Type.Literal("PENDING_REQUEST_ALREADY_RESOLVED"),
  Type.Literal("PENDING_REQUEST_MISMATCH"),
  Type.Literal("PAIRING_FAILED"),
  Type.Literal("PAIRING_RATE_LIMITED"),
  Type.Literal("GIT_STATUS_CHANGED"),
  Type.Literal("GIT_NOT_FOUND"),
  Type.Literal("GIT_OUTPUT_INVALID"),
  Type.Literal("GIT_OUTPUT_TOO_LARGE"),
  Type.Literal("GIT_PATH_ENCODING_UNSUPPORTED"),
  Type.Literal("GIT_COMMAND_FAILED"),
  Type.Literal("GIT_LOCAL_CHANGES_OVERWRITTEN"),
  Type.Literal("NO_UPSTREAM"),
  Type.Literal("INVALID_BRANCH"),
  Type.Literal("GIT_REPOSITORY_UNAVAILABLE"),
  Type.Literal("GIT_PATH_UNAVAILABLE"),
  Type.Literal("GIT_COMMIT_FAILED"),
  Type.Literal("GIT_PUSH_FAILED"),
  Type.Literal("GIT_BRANCH_ALREADY_ACTIVE"),
  Type.Literal("GIT_BRANCH_ALREADY_EXISTS"),
  Type.Literal("GIT_BRANCH_CREATE_FAILED"),
  Type.Literal("GIT_BRANCH_INVALID"),
  Type.Literal("GIT_BRANCH_NOT_FOUND"),
  Type.Literal("GIT_BRANCH_SWITCH_FAILED"),
  Type.Literal("GIT_WORKTREE_ALREADY_ACTIVE"),
  Type.Literal("GIT_WORKTREE_CREATE_FAILED"),
  Type.Literal("GIT_WORKTREE_NOT_FOUND"),
  Type.Literal("GIT_MUTATION_IN_PROGRESS"),
  Type.Literal("GIT_REPOSITORY_READ_ONLY"),
  Type.Literal("COMMIT_MESSAGE_GENERATION_FAILED"),
  Type.Literal("UPDATE_NOT_AVAILABLE"),
  Type.Literal("UPDATE_CHECK_FAILED"),
  Type.Literal("UPDATE_INSTALL_FAILED"),
  Type.Literal("UPDATE_ROLLBACK_FAILED"),
  Type.Literal("PET_NOT_FOUND"),
  Type.Literal("PET_ASSET_INVALID"),
  Type.Literal("PET_DOWNLOAD_FAILED"),
  Type.Literal("SKILL_DIRECTORY_UNAVAILABLE"),
  Type.Literal("PROVIDER_ERROR"),
  Type.Literal(ACP_PROJECT_CAPACITY),
  Type.Literal("ACP_AUTH_REQUIRED"),
  Type.Literal(ACP_AGENT_INSTALL_FAILED),
  Type.Literal("ACP_MODEL_UNAVAILABLE"),
  Type.Literal("GLOBAL_INSTRUCTIONS_CHANGED"),
  Type.Literal("TEXT_FILE_CONFLICT"),
  Type.Literal("TEXT_FILE_UNSUPPORTED"),
  Type.Literal("TEXT_FILE_UNAVAILABLE"),
  Type.Literal("ASYNC_QUESTION_NOT_FOUND"),
  Type.Literal("ASYNC_QUESTION_RESOLVED"),
]);

export const AgentMutationErrorSchema = Type.Object(
  {
    code: AgentMutationErrorCodeSchema,
    message: Type.String({ minLength: 1 }),
    retryable: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type AgentMutationError = Readonly<Static<typeof AgentMutationErrorSchema>>;
