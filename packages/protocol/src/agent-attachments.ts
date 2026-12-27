import { Type, type Static } from "@sinclair/typebox";

import { ClaudePermissionModeSchema } from "./agent-engine.js";
import { ProjectRootPathSchema } from "./project-root.js";
import { AgentTaskBaseSchema } from "./task-common.js";
export { AgentTaskBaseSchema } from "./task-common.js";

export const AgentThreadConfigurationSchema = Type.Object(
  {
    permissionMode: Type.Optional(ClaudePermissionModeSchema),
    model: Type.Union([Type.String(), Type.Null()]),
    reasoningEffort: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const AgentTaskSchema = Type.Object(
  {
    ...AgentTaskBaseSchema.properties,
    threadConfiguration: Type.Optional(AgentThreadConfigurationSchema),
    workspacePath: Type.Optional(ProjectRootPathSchema),
  },
  { additionalProperties: false },
);

export type AgentTask = Readonly<Static<typeof AgentTaskSchema>>;

export const AgentItemStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("running"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("declined"),
  Type.Literal("interrupted"),
]);

export type AgentItemStatus = Static<typeof AgentItemStatusSchema>;

const AgentReviewTargetFieldsSchema = Type.Object(
  {
    branch: Type.Optional(Type.String({ minLength: 1 })),
    instructions: Type.Optional(Type.String({ minLength: 1 })),
    sha: Type.Optional(Type.String({ minLength: 1 })),
    title: Type.Optional(Type.String({ minLength: 1 })),
    type: Type.Union([
      Type.Literal("uncommitted_changes"),
      Type.Literal("base_branch"),
      Type.Literal("commit"),
      Type.Literal("custom"),
    ]),
  },
  { additionalProperties: false },
);

// 分支只声明条件必填字段；字段白名单由前一个 Schema 统一控制，避免 Ajv 删除其他分支字段。
export const AgentReviewTargetSchema = Type.Intersect([
  AgentReviewTargetFieldsSchema,
  Type.Union([
    Type.Object({ type: Type.Literal("uncommitted_changes") }),
    Type.Object({ branch: Type.String({ minLength: 1 }), type: Type.Literal("base_branch") }),
    Type.Object({ sha: Type.String({ minLength: 1 }), type: Type.Literal("commit") }),
    Type.Object({
      instructions: Type.String({ minLength: 1 }),
      type: Type.Literal("custom"),
    }),
  ]),
]);
export type AgentReviewTarget = Readonly<Static<typeof AgentReviewTargetSchema>>;

export const MAX_AGENT_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_AGENT_FILE_TOTAL_BYTES = 1024 ** 3;
export const MAX_AGENT_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_AGENT_IMAGES = 50;
export const MAX_AGENT_IMAGE_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_AGENT_TEXT_BYTES = 1024 * 1024;
export const MAX_AGENT_ATTACHMENT_BYTES = Math.max(MAX_AGENT_FILE_BYTES, MAX_AGENT_IMAGE_BYTES);
export const MAX_AGENT_HISTORY_IMAGES = 1_500;
export const MAX_AGENT_HISTORY_IMAGE_TOTAL_BYTES = 512 * 1024 * 1024;

export const AGENT_IMAGE_ACCEPT = ".png,.jpg,.jpeg,.webp,.gif";
// 空 accept 允许选择任意普通文件；Provider 对非原生输入统一传递本地路径。
export const AGENT_FILE_ACCEPT = "";

export const AgentImageMediaTypeSchema = Type.Union([
  Type.Literal("image/gif"),
  Type.Literal("image/jpeg"),
  Type.Literal("image/png"),
  Type.Literal("image/webp"),
]);

export type AgentImageMediaType = Readonly<Static<typeof AgentImageMediaTypeSchema>>;

export const AgentAttachmentMediaTypeSchema = Type.String({ maxLength: 255, minLength: 1 });

export type AgentAttachmentMediaType = Readonly<Static<typeof AgentAttachmentMediaTypeSchema>>;

export const AgentAttachmentKindSchema = Type.Union([
  Type.Literal("directory"),
  Type.Literal("file"),
  Type.Literal("image"),
  Type.Literal("text"),
]);

export type AgentAttachmentKind = Readonly<Static<typeof AgentAttachmentKindSchema>>;

export const AgentImageDetailSchema = Type.Union([
  Type.Literal("auto"),
  Type.Literal("low"),
  Type.Literal("high"),
  Type.Literal("original"),
]);

export type AgentImageDetail = Readonly<Static<typeof AgentImageDetailSchema>>;

export const AgentMessageSkillSchema = Type.Object(
  { name: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

export type AgentMessageSkill = Readonly<Static<typeof AgentMessageSkillSchema>>;

export function stripLeadingAgentSkillReferences(
  text: string,
  skills: readonly Pick<AgentMessageSkill, "name">[],
): string {
  const skillNames = new Set(skills.map((skill) => skill.name));
  let remainingText = text;
  let removedReference = false;

  while (remainingText.length > 0) {
    const reference = /^\s*\$([^\s$]+)/u.exec(remainingText);
    const skillName = reference?.[1];
    if (reference === null || skillName === undefined || !skillNames.has(skillName)) {
      break;
    }

    // Codex 可能把结构化 Skill 复制成开头的 `$name` 文本；逐个移除后只保留真实正文。
    remainingText = remainingText.slice(reference[0].length);
    removedReference = true;
  }

  return removedReference ? remainingText.trimStart() : text;
}

// Snapshot 只保存可授权读取的附件元数据，避免历史二进制随消息缓存复制。
export const AgentMessageAttachmentSchema = Type.Object(
  {
    detail: Type.Optional(AgentImageDetailSchema),
    continuationSourceTaskId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    id: Type.String({ minLength: 1 }),
    kind: AgentAttachmentKindSchema,
    mediaType: AgentAttachmentMediaTypeSchema,
    name: Type.String({ maxLength: 255, minLength: 1 }),
    size: Type.Integer({ maximum: MAX_AGENT_ATTACHMENT_BYTES, minimum: 1 }),
  },
  { additionalProperties: false },
);

export type AgentMessageAttachment = Readonly<Static<typeof AgentMessageAttachmentSchema>>;

export const OpenAgentTaskAttachmentRequestSchema = Type.Object(
  {},
  { additionalProperties: false },
);

export type OpenAgentTaskAttachmentRequest = Readonly<
  Static<typeof OpenAgentTaskAttachmentRequestSchema>
>;

export const OpenAgentTaskAttachmentResponseSchema = Type.Object(
  {
    attachmentId: Type.String({ minLength: 1 }),
    status: Type.Literal("opened"),
  },
  { additionalProperties: false },
);

export type OpenAgentTaskAttachmentResponse = Readonly<
  Static<typeof OpenAgentTaskAttachmentResponseSchema>
>;

export const AgentMessagePhaseSchema = Type.Union([
  Type.Literal("commentary"),
  // 部分答案是可展示的稳定正文，但仍允许后续工具与消息，不能据此结束回合。
  Type.Literal("partial_answer"),
  Type.Literal("final_answer"),
]);

export type AgentMessagePhase = Readonly<Static<typeof AgentMessagePhaseSchema>>;

export const AgentAsyncQuestionSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 100000 }),
    options: Type.Union([
      Type.Array(Type.String({ maxLength: 100000 }), { maxItems: 100 }),
      Type.Null(),
    ]),
  },
  { additionalProperties: false },
);
export type AgentAsyncQuestion = Readonly<Static<typeof AgentAsyncQuestionSchema>>;
export const AgentAsyncQuestionsSchema = Type.Array(AgentAsyncQuestionSchema, {
  minItems: 1,
  maxItems: 100,
});

export const AgentMessageItemSchema = Type.Object(
  {
    // Node 确认同一实体的旧 ID，客户端仅据此迁移渲染键，不再猜测消息身份。
    identityAliases: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { maxItems: 256, uniqueItems: true }),
    ),
    attachments: Type.Optional(
      Type.Array(AgentMessageAttachmentSchema, { maxItems: MAX_AGENT_HISTORY_IMAGES }),
    ),
    id: Type.String({ minLength: 1 }),
    phase: Type.Optional(AgentMessagePhaseSchema),
    questions: Type.Optional(AgentAsyncQuestionsSchema),
    // 按规范化前的消息分类，不能从空正文反推是否为技能展开。
    skillExpansion: Type.Optional(Type.Literal(true)),
    role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
    skills: Type.Optional(Type.Array(AgentMessageSkillSchema)),
    text: Type.String(),
    type: Type.Literal("message"),
  },
  { additionalProperties: false },
);

export const AgentReasoningItemSchema = Type.Object(
  {
    content: Type.String(),
    id: Type.String({ minLength: 1 }),
    summary: Type.String(),
    type: Type.Literal("reasoning"),
  },
  { additionalProperties: false },
);

export const AgentCommandOutputOmissionSchema = Type.Object(
  {
    bytes: Type.Integer({ minimum: 0 }),
    lines: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type AgentCommandOutputOmission = Readonly<Static<typeof AgentCommandOutputOmissionSchema>>;

export const AgentCommandItemSchema = Type.Object(
  {
    command: Type.String(),
    cwd: Type.String(),
    exitCode: Type.Optional(Type.Integer()),
    id: Type.String({ minLength: 1 }),
    output: Type.Optional(Type.String()),
    outputOmitted: AgentCommandOutputOmissionSchema,
    status: AgentItemStatusSchema,
    type: Type.Literal("command"),
  },
  { additionalProperties: false },
);

export const AgentBackgroundTerminalSchema = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    cwd: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
    itemId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type AgentBackgroundTerminal = Readonly<Static<typeof AgentBackgroundTerminalSchema>>;

export const AgentBackgroundTerminalPageSchema = Type.Object(
  { data: Type.Array(AgentBackgroundTerminalSchema) },
  { additionalProperties: false },
);

export type AgentBackgroundTerminalPage = Readonly<
  Static<typeof AgentBackgroundTerminalPageSchema>
>;

export const TerminateAgentBackgroundTerminalResponseSchema = Type.Object(
  {
    status: Type.Literal("terminated"),
    terminalId: Type.String({ minLength: 1 }),
    terminals: AgentBackgroundTerminalPageSchema,
  },
  { additionalProperties: false },
);

export type TerminateAgentBackgroundTerminalResponse = Readonly<
  Static<typeof TerminateAgentBackgroundTerminalResponseSchema>
>;
