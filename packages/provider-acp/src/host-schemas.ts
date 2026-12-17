import { Type } from "@sinclair/typebox";
import { ApplicationGenerationRequestSchema } from "@codexly/protocol/application-generation";
import { ApplicationPreferencesSchema } from "@codexly/protocol/application-preferences";

export const Scope = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    kind: Type.Union([Type.Literal("project"), Type.Literal("temporary")]),
    rootPath: Type.String({ minLength: 1 }),
    runtimeWorkspaceRoots: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 32 }),
  },
  { additionalProperties: false },
);

export const ApplicationGeneration = Type.Object(
  { preferences: ApplicationPreferencesSchema, request: ApplicationGenerationRequestSchema },
  { additionalProperties: false },
);
