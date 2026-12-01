import { AcpAgentRegistrationSchema } from "@codexly/protocol";
import { Type, type Static } from "@sinclair/typebox";

const Installed = Type.Composite(
  [
    AcpAgentRegistrationSchema,
    Type.Object({
      autoEnablePending: Type.Optional(Type.Literal(true)),
      managed: Type.Optional(
        Type.Object(
          {
            version: Type.String(),
            revision: Type.String({ pattern: "^revision-[0-9a-f-]{36}$" }),
          },
          { additionalProperties: false },
        ),
      ),
    }),
  ],
  { additionalProperties: false },
);
export const CatalogRecordSchema = Type.Union([
  Installed,
  Type.Object(
    { engine: AcpAgentRegistrationSchema.properties.engine, removed: Type.Literal(true) },
    { additionalProperties: false },
  ),
]);
export type Installation = Static<typeof Installed>;
export type CatalogRecord = Static<typeof CatalogRecordSchema>;
export const registered = (record: CatalogRecord | undefined): Installation | undefined =>
  record && !("removed" in record) ? record : undefined;
