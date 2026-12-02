import { AppInfoResponseSchema, InstallAppUpdateResponseSchema } from "@codexly/protocol";
import { Type, type Static } from "@sinclair/typebox";

// 旧版服务仍可能附带两个引擎版本。仅在客户端接收时兼容，应用信息仍使用严格的新协议。
const legacyAppInfoFields = {
  codexVersion: Type.Optional(Type.Unknown()),
  claudeVersion: Type.Optional(Type.Unknown()),
};
export const CompatibleAppInfoResponseSchema = Type.Object(
  { ...AppInfoResponseSchema.properties, ...legacyAppInfoFields },
  { additionalProperties: false },
);
export const CompatibleInstallAppUpdateResponseSchema = Type.Object(
  { ...InstallAppUpdateResponseSchema.properties, ...legacyAppInfoFields },
  { additionalProperties: false },
);

export function discardLegacyAppInfoFields<
  T extends Static<typeof CompatibleAppInfoResponseSchema>,
>(response: T): Omit<T, keyof typeof legacyAppInfoFields> {
  const { codexVersion: _codexVersion, claudeVersion: _claudeVersion, ...appInfo } = response;
  return appInfo;
}
