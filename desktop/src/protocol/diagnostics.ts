import { Type, type Static } from "@sinclair/typebox";

export const ExportDiagnosticsResponseSchema = Type.Union([
  Type.Object({ status: Type.Literal("cancelled") }),
  Type.Object({ fileName: Type.String(), status: Type.Literal("saved") }),
]);

export type ExportDiagnosticsResponse = Static<typeof ExportDiagnosticsResponseSchema>;
