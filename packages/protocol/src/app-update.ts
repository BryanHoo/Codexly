import { Type, type Static } from "@sinclair/typebox";

const SemanticVersionSchema = Type.String({
  pattern:
    "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-(?:(?:0|[1-9][0-9]*)|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:(?:0|[1-9][0-9]*)|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
});

export const AppUpdateStatusSchema = Type.Union([
  Type.Literal("current"),
  Type.Literal("available"),
  Type.Literal("restart-required"),
  Type.Literal("check-failed"),
]);
export type AppUpdateStatus = Static<typeof AppUpdateStatusSchema>;

export const AppUpdateProgressPhaseSchema = Type.Union([
  Type.Literal("checking"),
  Type.Literal("backing-up"),
  Type.Literal("downloading"),
  Type.Literal("installing"),
  Type.Literal("rolling-back"),
  Type.Literal("completed"),
]);
export type AppUpdateProgressPhase = Static<typeof AppUpdateProgressPhaseSchema>;

export const AppUpdateProgressSchema = Type.Object(
  {
    percent: Type.Integer({ maximum: 100, minimum: 0 }),
    phase: AppUpdateProgressPhaseSchema,
  },
  { additionalProperties: false },
);
export type AppUpdateProgress = Readonly<Static<typeof AppUpdateProgressSchema>>;

export const AppUpdateProgressResponseSchema = Type.Object(
  { progress: Type.Union([AppUpdateProgressSchema, Type.Null()]) },
  { additionalProperties: false },
);
export type AppUpdateProgressResponse = Readonly<Static<typeof AppUpdateProgressResponseSchema>>;

/** 手动检查显式刷新服务端版本缓存，普通读取继续复用缓存。 */
export const AppInfoQuerySchema = Type.Object(
  { refresh: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);
export type AppInfoQuery = Readonly<Static<typeof AppInfoQuerySchema>>;

export const AppInfoResponseSchema = Type.Object(
  {
    appVersion: SemanticVersionSchema,
    latestVersion: Type.Union([SemanticVersionSchema, Type.Null()]),
    releaseNotes: Type.Union([Type.String({ maxLength: 32_768 }), Type.Null()]),
    status: AppUpdateStatusSchema,
    updateAvailable: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type AppInfoResponse = Readonly<Static<typeof AppInfoResponseSchema>>;

export const InstallAppUpdateRequestSchema = Type.Object(
  { version: SemanticVersionSchema },
  { additionalProperties: false },
);
export type InstallAppUpdateRequest = Readonly<Static<typeof InstallAppUpdateRequestSchema>>;

export const InstallAppUpdateResponseSchema = Type.Object(
  {
    appVersion: SemanticVersionSchema,
    latestVersion: SemanticVersionSchema,
    releaseNotes: Type.Null(),
    status: Type.Literal("restart-required"),
    updateAvailable: Type.Literal(false),
  },
  { additionalProperties: false },
);
export type InstallAppUpdateResponse = Readonly<Static<typeof InstallAppUpdateResponseSchema>>;

// 系统安装器使用本机安装包元数据。上述 v1 服务更新响应仍按原来的字段集校验。
export const NativeAppUpdateStatusSchema = Type.Union([
  Type.Literal("current"),
  Type.Literal("unchecked"),
  Type.Literal("downloading"),
  Type.Literal("download-failed"),
  Type.Literal("ready"),
  Type.Literal("available"),
  Type.Literal("check-failed"),
  Type.Literal("connection-failed"),
]);
export type NativeAppUpdateStatus = Static<typeof NativeAppUpdateStatusSchema>;

export const AutomaticUpdateSchema = Type.Union([
  Type.Literal("restart"),
  Type.Literal("notify"),
  Type.Literal("off"),
]);
export type AutomaticUpdate = Static<typeof AutomaticUpdateSchema>;

export const NativeAppInfoResponseSchema = Type.Object(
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
    status: NativeAppUpdateStatusSchema,
    updateAvailable: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type NativeAppInfoResponse = Readonly<Static<typeof NativeAppInfoResponseSchema>>;

export type AppUpdateInstallProgress = Readonly<{
  downloadedBytes: number;
  sequence: number;
  totalBytes: number | null;
}>;
