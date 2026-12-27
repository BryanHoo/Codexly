import { Type, type Static } from "@sinclair/typebox";

export {
  AgentMessagePhaseSchema,
  type AgentMessagePhase,
  AGENT_FILE_ACCEPT,
  AGENT_IMAGE_ACCEPT,
  MAX_AGENT_TEXT_BYTES,
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_IMAGE_BYTES,
  MAX_AGENT_IMAGE_TOTAL_BYTES,
  MAX_AGENT_HISTORY_IMAGES,
  MAX_AGENT_HISTORY_IMAGE_TOTAL_BYTES,
  AgentTaskSchema,
  type AgentTask,
  AgentItemStatusSchema,
  type AgentItemStatus,
  AgentReviewTargetSchema,
  type AgentReviewTarget,
  AgentImageMediaTypeSchema,
  type AgentImageMediaType,
  AgentAttachmentMediaTypeSchema,
  type AgentAttachmentMediaType,
  AgentAttachmentKindSchema,
  type AgentAttachmentKind,
  AgentImageDetailSchema,
  type AgentImageDetail,
  AgentMessageSkillSchema,
  type AgentMessageSkill,
  stripLeadingAgentSkillReferences,
  AgentMessageAttachmentSchema,
  type AgentMessageAttachment,
  OpenAgentTaskAttachmentRequestSchema,
  type OpenAgentTaskAttachmentRequest,
  OpenAgentTaskAttachmentResponseSchema,
  type OpenAgentTaskAttachmentResponse,
  AgentAsyncQuestionSchema,
  type AgentAsyncQuestion,
  AgentMessageItemSchema,
  AgentCommandOutputOmissionSchema,
  type AgentCommandOutputOmission,
  AgentCommandItemSchema,
  AgentBackgroundTerminalSchema,
  type AgentBackgroundTerminal,
  AgentBackgroundTerminalPageSchema,
  type AgentBackgroundTerminalPage,
} from "@codexly/protocol";

// IPC 仅确认已终止的身份，HTTP 兼容响应还会附带终端列表。
export const TerminateAgentBackgroundTerminalResponseSchema = Type.Object(
  {
    status: Type.Literal("terminated"),
    terminalId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type TerminateAgentBackgroundTerminalResponse = Readonly<
  Static<typeof TerminateAgentBackgroundTerminalResponseSchema>
>;
