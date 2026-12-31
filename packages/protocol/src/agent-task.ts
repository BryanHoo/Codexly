import { Type, type Static } from "@sinclair/typebox";

import {
  AgentAttachmentKindSchema,
  AgentAttachmentMediaTypeSchema,
  AgentCommandItemSchema,
  AgentItemStatusSchema,
  AgentMessageAttachmentSchema,
  AgentMessageItemSchema,
  AgentReasoningItemSchema,
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_AGENT_HISTORY_IMAGES,
} from "./agent-attachments.js";
import { AcpSubagentItemSchema } from "./acp-subagent.js";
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

export const AgentCompactionItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    type: Type.Literal("compaction"),
    // ACP 状态为开放枚举，未来状态由界面以通用文案呈现。
    status: Type.String(),
    summary: Type.Optional(Type.String()),
    error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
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
  AgentReasoningItemSchema,
  AgentCommandItemSchema,
  AgentFileChangeItemSchema,
  AgentToolItemSchema,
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
    acpBackground: Type.Optional(Type.Literal(true)),
    // ACP 原始停止原因独立于聊天展示状态；自动化成功必须明确检查 end_turn。
    // 可选以兼容旧历史及其他 Provider，不为缺少原因的旧数据推断成功。
    stopReason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    // 缺省沿用引擎能力；false 表示本回合没有可恢复的原生消息分叉点。
    forkable: Type.Optional(Type.Boolean()),
    // 执行终态与落盘状态独立；缺省表示没有待恢复写入，不能用写盘错误覆盖模型结果。
    persistence: Type.Optional(
      Type.Object(
        {
          status: Type.Union([Type.Literal("pending"), Type.Literal("failed")]),
          error: Type.Union([Type.String(), Type.Null()]),
        },
        { additionalProperties: false },
      ),
    ),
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

export const AgentMcpServerPageSchema = Type.Object(
  {
    data: Type.Array(AgentMcpServerSchema, { uniqueItems: true }),
    // 旧引擎可省略；历史快照必须显式标记，时间表示实际观测而非 HTTP 返回时间。
    statusSource: Type.Optional(Type.Union([Type.Literal("live"), Type.Literal("cached")])),
    observedAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { additionalProperties: false },
);

export type AgentMcpServerPage = Readonly<Static<typeof AgentMcpServerPageSchema>>;

export const AgentSkillReferenceSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type AgentSkillReference = Readonly<Static<typeof AgentSkillReferenceSchema>>;

const AgentAttachmentReferenceSchema = Type.Object(
  { id: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

const AgentPromptInputProperties = {
  attachments: Type.Array(AgentAttachmentReferenceSchema),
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
      attachments: Type.Array(AgentAttachmentReferenceSchema, { minItems: 1 }),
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

export const AgentQueuedSubmissionStatusSchema = Type.Union([
  Type.Literal("editing"),
  Type.Literal("queued"),
]);
export type AgentQueuedSubmissionStatus = Readonly<
  Static<typeof AgentQueuedSubmissionStatusSchema>
>;

// 仅队列允许旧版正文丢失的占位卡片，上传与历史消息仍然要求正数大小。
export const UnavailableQueueAttachmentSchema = Type.Object(
  {
    id: AgentMessageAttachmentSchema.properties.id,
    name: AgentMessageAttachmentSchema.properties.name,
    kind: Type.Literal("file"),
    mediaType: Type.Literal("application/octet-stream"),
    size: Type.Literal(0),
  },
  { additionalProperties: false },
);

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
    revision: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    skills: Type.Array(AgentSkillReferenceSchema),
    status: AgentQueuedSubmissionStatusSchema,
    text: Type.String({ maxLength: 100_000 }),
  },
  { additionalProperties: false },
);

export type AgentQueuedSubmission = Readonly<Static<typeof AgentQueuedSubmissionSchema>>;

export const AgentQueuedSubmissionPageSchema = Type.Object(
  {
    data: Type.Array(AgentQueuedSubmissionSchema),
    nextCursor: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export type AgentQueuedSubmissionPage = Readonly<Static<typeof AgentQueuedSubmissionPageSchema>>;

export const AgentQueuedSubmissionListSchema = Type.Object(
  { data: Type.Array(AgentQueuedSubmissionSchema) },
  { additionalProperties: false },
);

export type AgentQueuedSubmissionList = Readonly<Static<typeof AgentQueuedSubmissionListSchema>>;
