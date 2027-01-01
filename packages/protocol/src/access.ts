import { Type, type Static } from "@sinclair/typebox";

export const AccessModeSchema = Type.Union([Type.Literal("local"), Type.Literal("lan")]);
export type AccessMode = Static<typeof AccessModeSchema>;

export const AccessStatusResponseSchema = Type.Object(
  {
    authenticated: Type.Boolean(),
    mode: AccessModeSchema,
    version: Type.Literal(1),
  },
  { additionalProperties: false },
);
export type AccessStatusResponse = Readonly<Static<typeof AccessStatusResponseSchema>>;

export const PairAccessRequestSchema = Type.Object(
  { code: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type PairAccessRequest = Readonly<Static<typeof PairAccessRequestSchema>>;

export const PairAccessResponseSchema = AccessStatusResponseSchema;
export type PairAccessResponse = AccessStatusResponse;

export const LogoutAccessResponseSchema = AccessStatusResponseSchema;
export type LogoutAccessResponse = AccessStatusResponse;

// 入口设置独立于配对协议和跨设备偏好。读取只披露是否已有密钥，关闭时没有活动地址。
export const WebAccessStatusSchema = Type.Union([
  Type.Object({ enabled: Type.Literal(false) }, { additionalProperties: false }),
  Type.Object(
    {
      enabled: Type.Literal(true),
      localUrl: Type.String({ pattern: "^http://127[.]0[.]0[.]1:[0-9]{1,5}$" }),
      lanPort: Type.Union([Type.Null(), Type.Integer({ minimum: 1, maximum: 65535 })]),
      lanUrls: Type.Array(Type.String({ pattern: "^http://[0-9.]+:[0-9]{1,5}$" })),
      passwordSet: Type.Boolean(),
      allowExternalFiles: Type.Boolean(),
      workspaceRestricted: Type.Boolean(),
      persistent: Type.Boolean(),
      revision: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
]);
export type WebAccessStatus = Readonly<Static<typeof WebAccessStatusSchema>>;

export const WebAccessChangeSchema = Type.Union([
  // 仅桌面主窗口可切换整个服务，浏览器只能管理当前入口的局域网设置。
  Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
  Type.Object(
    {
      revision: Type.String({ minLength: 1 }),
      lanEnabled: Type.Optional(Type.Boolean()),
      password: Type.Optional(Type.String({ minLength: 1 })),
      allowExternalFiles: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false, minProperties: 2 },
  ),
]);
export type WebAccessChange = Readonly<Static<typeof WebAccessChangeSchema>>;
