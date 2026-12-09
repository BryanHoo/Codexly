import { Type, type Static } from "@sinclair/typebox";

const SemanticVersionSchema = Type.String({
  pattern:
    "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-(?:(?:0|[1-9][0-9]*)|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:(?:0|[1-9][0-9]*)|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
});

export const AppUpdateStatusSchema = Type.Union([
  Type.Literal("current"),
  Type.Literal("unchecked"),
  Type.Literal("downloading"),
  Type.Literal("download-failed"),
  Type.Literal("ready"),
  Type.Literal("available"),
  Type.Literal("check-failed"),
  Type.Literal("connection-failed"),
]);
export type AppUpdateStatus = Static<typeof AppUpdateStatusSchema>;

export const AutomaticUpdateSchema = Type.Union([
  Type.Literal("download"),
  Type.Literal("restart"),
  Type.Literal("notify"),
  Type.Literal("off"),
]);
export type AutomaticUpdate = Static<typeof AutomaticUpdateSchema>;

export const AppInfoResponseSchema = Type.Object(
  {
    appVersion: SemanticVersionSchema,
    automaticUpdate: Type.Optional(AutomaticUpdateSchema),
    canInstallUpdate: Type.Optional(Type.Boolean()),
    checkedAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
    system: Type.Optional(Type.String()),
    changelogUrl: Type.String({ maxLength: 256, pattern: "^https://github\\.com/" }),
    latestVersion: Type.Union([SemanticVersionSchema, Type.Null()]),
    releaseNotes: Type.String({ maxLength: 32_768 }),
    releaseNotesVersion: SemanticVersionSchema,
    repositoryUrl: Type.String({ maxLength: 256, pattern: "^https://github\\.com/" }),
    status: AppUpdateStatusSchema,
    updateAvailable: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type AppInfoResponse = Readonly<Static<typeof AppInfoResponseSchema>>;

export type AppUpdateInstallProgress = Readonly<{
  downloadedBytes: number;
  sequence: number;
  totalBytes: number | null;
}>;
