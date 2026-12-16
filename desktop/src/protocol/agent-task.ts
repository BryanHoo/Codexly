import { AcpSubagentItemSchema, AgentCompactionItemSchema } from "@codexly/protocol";
import { Type, type Static } from "@sinclair/typebox";
import {
  UnavailableQueueAttachmentSchema,
  AgentTurnSchema as SharedAgentTurnSchema,
} from "@codexly/protocol";

import {
  AgentAttachmentKindSchema,
  AgentAttachmentMediaTypeSchema,
  AgentImageDetailSchema,
  AgentCommandItemSchema,
  AgentItemStatusSchema,
  AgentMessageAttachmentSchema,
  AgentMessageItemSchema,
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_AGENT_HISTORY_IMAGES,
} from "./agent-attachments.js";
import { NullableDateTimeSchema } from "./project-files.js";
import { AgentFileChangeSchema } from "./project-git.js";

export const AgentFileChangeItemSchema = Type.Object(
  {
    changes: Type.Array(AgentFileChangeSchema),
    id: Type.String({ minLength: 1 }),
    status: AgentItemStatusSchema,
    type: Type.Literal("file_change"),
  },
  { additionalProperties: false },
);

export const AgentToolItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    input: Type.Optional(Type.Unknown()),
    liveOutputId: Type.Optional(Type.String({ pattern: "^[0-9a-f-]{36}$" })),
    name: Type.String({ minLength: 1 }),
    output: Type.Optional(Type.Unknown()),
    outputAttachments: Type.Optional(Type.Array(AgentMessageAttachmentSchema, { maxItems: 128 })),
    progress: Type.Optional(Type.String({ maxLength: 8_192 })),
    status: AgentItemStatusSchema,
    type: Type.Literal("tool"),
  },
  { additionalProperties: false },
);

export const AgentReasoningItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    text: Type.String(),
    type: Type.Literal("reasoning"),
  },
  { additionalProperties: false },
);

const AgentSafetyBufferingItemSchema = Type.Object(
  {
    fasterModel: Type.Optional(Type.String({ minLength: 1 })),
    id: Type.String({ minLength: 1 }),
    kind: Type.Literal("safety_buffering"),
    model: Type.String({ minLength: 1 }),
    status: AgentItemStatusSchema,
    type: Type.Literal("runtime_status"),
  },
  { additionalProperties: false },
);

const AgentModelReroutedItemSchema = Type.Object(
  {
    fromModel: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
    kind: Type.Literal("model_rerouted"),
    status: Type.Literal("completed"),
    toModel: Type.String({ minLength: 1 }),
    type: Type.Literal("runtime_status"),
  },
  { additionalProperties: false },
);

const AgentHookStatusItemSchema = Type.Object(
  {
    detail: Type.Optional(Type.String({ maxLength: 8_192 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    eventName: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
    kind: Type.Literal("hook"),
    status: AgentItemStatusSchema,
    type: Type.Literal("runtime_status"),
  },
  { additionalProperties: false },
);

export const AgentRuntimeStatusItemSchema = Type.Union([
  AgentSafetyBufferingItemSchema,
  AgentModelReroutedItemSchema,
  AgentHookStatusItemSchema,
]);

export const AgentPlanItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    text: Type.String(),
    type: Type.Literal("plan"),
  },
  { additionalProperties: false },
);

export const AgentActivityItemSchema = Type.Object(
  {
    detail: Type.Optional(Type.String()),
    id: Type.String({ minLength: 1 }),
    label: Type.String({ minLength: 1 }),
    status: Type.Optional(AgentItemStatusSchema),
    transient: Type.Optional(Type.Boolean()),
    type: Type.Literal("activity"),
  },
  { additionalProperties: false },
);

export const AgentApprovalReviewStatusSchema = Type.Union([
  Type.Literal("in_progress"),
  Type.Literal("approved"),
  Type.Literal("denied"),
  Type.Literal("timed_out"),
  Type.Literal("aborted"),
]);

export const AgentApprovalReviewActionSchema = Type.Union([
  Type.Object(
    {
      detail: Type.String(),
      type: Type.Union([
        Type.Literal("command"),
        Type.Literal("file_change"),
        Type.Literal("network_access"),
        Type.Literal("mcp_tool_call"),
        Type.Literal("permissions"),
      ]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      approvalId: Type.String({ minLength: 1 }),
      cwd: Type.String({ minLength: 1 }),
      detail: Type.String(),
      processId: Type.String({ minLength: 1 }),
      type: Type.Literal("terminal_input"),
    },
    { additionalProperties: false },
  ),
]);

export const AgentApprovalReviewItemSchema = Type.Object(
  {
    action: AgentApprovalReviewActionSchema,
    id: Type.String({ minLength: 1 }),
    rationale: Type.Optional(Type.String()),
    riskLevel: Type.Optional(
      Type.Union([
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("critical"),
      ]),
    ),
    status: AgentApprovalReviewStatusSchema,
    targetItemId: Type.Optional(Type.String({ minLength: 1 })),
    type: Type.Literal("approval_review"),
    userAuthorization: Type.Optional(
      Type.Union([
        Type.Literal("unknown"),
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
      ]),
    ),
  },
  { additionalProperties: false },
);

const AgentReviewItemTargetSchema = Type.Union([
  Type.Object({ type: Type.Literal("uncommitted_changes") }, { additionalProperties: false }),
  Type.Object(
    { branch: Type.String({ minLength: 1 }), type: Type.Literal("base_branch") },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sha: Type.String({ minLength: 1 }),
      title: Type.Optional(Type.String({ minLength: 1 })),
      type: Type.Literal("commit"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      instructions: Type.String({ minLength: 1 }),
      type: Type.Literal("custom"),
    },
    { additionalProperties: false },
  ),
]);

export const AgentReviewItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    // 响应判别 Union 保持展开，兼容旧客户端。
    target: AgentReviewItemTargetSchema,
    type: Type.Literal("review"),
  },
  { additionalProperties: false },
);

export const AgentItemSchema = Type.Union([
  AgentMessageItemSchema,
  AgentCommandItemSchema,
  AgentFileChangeItemSchema,
  AgentToolItemSchema,
  AgentReasoningItemSchema,
  AgentPlanItemSchema,
  AgentActivityItemSchema,
  AgentCompactionItemSchema,
  AcpSubagentItemSchema,
  AgentApprovalReviewItemSchema,
  AgentReviewItemSchema,
  AgentRuntimeStatusItemSchema,
]);

export type AgentItem = Readonly<Static<typeof AgentItemSchema>>;

export const AgentTurnStatusSchema = Type.Union([
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("interrupted"),
]);

export const AgentTurnSchema = Type.Object(
  {
    // 原生链路保留停止原因，并复用共享字段约束，避免两端协议漂移。
    stopReason: SharedAgentTurnSchema.properties.stopReason,
    acpBackground: SharedAgentTurnSchema.properties.acpBackground,
    // 与共享协议一致：无原生回复位置的命令回合不提供分叉。
    forkable: Type.Optional(Type.Boolean()),
    processCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 8_192 })),
    completedAt: NullableDateTimeSchema,
    error: Type.Union([Type.String(), Type.Null()]),
    id: Type.String({ minLength: 1 }),
    itemTimings: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object(
          {
            completedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
            startedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    items: Type.Array(AgentItemSchema),
    startedAt: NullableDateTimeSchema,
    status: AgentTurnStatusSchema,
  },
  { additionalProperties: false },
);

export type AgentTurn = Readonly<Static<typeof AgentTurnSchema>>;

export const AgentAttachmentSchema = Type.Object(
  {
    detail: Type.Optional(AgentImageDetailSchema),
    id: Type.String({ minLength: 1 }),
    kind: AgentAttachmentKindSchema,
    mediaType: AgentAttachmentMediaTypeSchema,
    name: Type.String({ maxLength: 255, minLength: 1 }),
    size: Type.Integer({ maximum: MAX_AGENT_ATTACHMENT_BYTES, minimum: 1 }),
  },
  { additionalProperties: false },
);

export type AgentAttachment = Readonly<Static<typeof AgentAttachmentSchema>>;

export const AgentAttachmentUploadResponseSchema = Type.Object(
  { attachment: AgentAttachmentSchema },
  { additionalProperties: false },
);

export type AgentAttachmentUploadResponse = Readonly<
  Static<typeof AgentAttachmentUploadResponseSchema>
>;

export const AgentSkillScopeSchema = Type.Union([
  Type.Literal("user"),
  Type.Literal("repo"),
  Type.Literal("system"),
  Type.Literal("admin"),
]);

export const AgentSkillSchema = Type.Object(
  {
    description: Type.String(),
    displayName: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    scope: AgentSkillScopeSchema,
  },
  { additionalProperties: false },
);

export type AgentSkill = Readonly<Static<typeof AgentSkillSchema>>;

export const AgentMcpServerConnectionStatusSchema = Type.Union([
  Type.Literal("notStarted"),
  Type.Literal("starting"),
  Type.Literal("connected"),
  Type.Literal("authenticationRequired"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("disabled"),
  Type.Literal("unknown"),
]);

export type AgentMcpServerConnectionStatus = Readonly<
  Static<typeof AgentMcpServerConnectionStatusSchema>
>;

export const AgentMcpServerStartupStatusSchema = Type.Union([
  Type.Literal("starting"),
  Type.Literal("ready"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
]);

export type AgentMcpServerStartupStatus = Readonly<
  Static<typeof AgentMcpServerStartupStatusSchema>
>;

export const AgentMcpServerFailureReasonSchema = Type.Literal("reauthenticationRequired");

export type AgentMcpServerFailureReason = Readonly<
  Static<typeof AgentMcpServerFailureReasonSchema>
>;

export const AgentMcpServerSchema = Type.Object(
  {
    displayName: Type.String({ minLength: 1 }),
    httpOrigin: Type.Optional(Type.String({ minLength: 1 })),
    name: Type.String({ minLength: 1 }),
    status: AgentMcpServerConnectionStatusSchema,
    toolCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type AgentMcpServer = Readonly<Static<typeof AgentMcpServerSchema>>;

// MCP 快照与操作协议由两端共享，避免缓存语义在桌面副本中漂移。
export { AgentMcpServerPageSchema, type AgentMcpServerPage } from "@codexly/protocol";

export const AgentSkillReferenceSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type AgentSkillReference = Readonly<Static<typeof AgentSkillReferenceSchema>>;

const AgentPromptInputProperties = {
  attachments: Type.Array(AgentMessageAttachmentSchema),
  skills: Type.Array(AgentSkillReferenceSchema),
  text: Type.String({ maxLength: 100_000 }),
  type: Type.Literal("prompt"),
};

export const AgentPromptInputSchema = Type.Union([
  Type.Object(
    {
      ...AgentPromptInputProperties,
      text: Type.String({ maxLength: 100_000, minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...AgentPromptInputProperties,
      attachments: Type.Array(AgentMessageAttachmentSchema, { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...AgentPromptInputProperties,
      skills: Type.Array(AgentSkillReferenceSchema, { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
]);

export type AgentPromptInput = Readonly<Static<typeof AgentPromptInputSchema>>;

export const AgentQueuedSubmissionStatusSchema = Type.Literal("queued");
export type AgentQueuedSubmissionStatus = Readonly<
  Static<typeof AgentQueuedSubmissionStatusSchema>
>;

export const AgentQueuedSubmissionSchema = Type.Object(
  {
    attachments: Type.Array(
      Type.Union([AgentMessageAttachmentSchema, UnavailableQueueAttachmentSchema]),
      {
        maxItems: MAX_AGENT_HISTORY_IMAGES,
      },
    ),
    clientUserMessageId: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
    skills: Type.Array(AgentSkillReferenceSchema),
    status: AgentQueuedSubmissionStatusSchema,
    text: Type.String({ maxLength: 100_000 }),
  },
  { additionalProperties: false },
);

export type AgentQueuedSubmission = Readonly<Static<typeof AgentQueuedSubmissionSchema>>;

export const AgentQueuedSubmissionSnapshotSchema = Type.Object(
  {
    data: Type.Array(AgentQueuedSubmissionSchema, { maxItems: 10_000 }),
  },
  { additionalProperties: false },
);

export type AgentQueuedSubmissionSnapshot = Readonly<
  Static<typeof AgentQueuedSubmissionSnapshotSchema>
>;
