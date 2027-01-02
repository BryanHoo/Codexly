import { Type, type Static } from "@sinclair/typebox";

// 连接 ID 只用于本机寻址。服务身份、会话和密钥都不进入可同步的应用偏好。
const id = Type.String({ pattern: "^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$" });
const name = Type.String({ minLength: 1, maxLength: 64 });
const address = Type.String({ minLength: 1, maxLength: 128 });
const code = Type.String({ minLength: 1, maxLength: 512 });
const strict = { additionalProperties: false } as const;
const ServerConnectionSchema = Type.Object({ id, name, address, enabled: Type.Boolean() }, strict);
export type ServerConnection = Readonly<Static<typeof ServerConnectionSchema>>;
export const ServerConnectionsSchema = Type.Object(
  { revision: id, data: Type.Array(ServerConnectionSchema) },
  strict,
);
export type ServerConnections = Readonly<Static<typeof ServerConnectionsSchema>>;

export const ServerConnectionChangeSchema = Type.Union([
  Type.Object({ type: Type.Literal("add"), name, address, code }, strict),
  Type.Object({ type: Type.Literal("edit"), id, name, address, code: Type.Optional(code) }, strict),
  Type.Object({ type: Type.Literal("enable"), id, enabled: Type.Boolean() }, strict),
  Type.Object({ type: Type.Literal("remove"), id }, strict),
  Type.Object({ type: Type.Literal("order"), ids: Type.Array(id, { uniqueItems: true }) }, strict),
]);
export type ServerConnectionChange = Readonly<Static<typeof ServerConnectionChangeSchema>>;
