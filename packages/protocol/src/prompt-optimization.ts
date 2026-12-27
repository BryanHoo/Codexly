import { Type, type Static } from "@sinclair/typebox";

export const MAX_OPTIMIZE_LENGTH = 100_000;
export const OptimizePromptRequestSchema = Type.Object(
  { text: Type.String({ minLength: 1, maxLength: MAX_OPTIMIZE_LENGTH, pattern: "\\S" }) },
  { additionalProperties: false },
);
export const OptimizePromptResponseSchema = Type.Object(
  { text: Type.String({ minLength: 1, maxLength: MAX_OPTIMIZE_LENGTH }) },
  { additionalProperties: false },
);
export type OptimizePromptRequest = Static<typeof OptimizePromptRequestSchema>;
export type OptimizePromptResponse = Static<typeof OptimizePromptResponseSchema>;
