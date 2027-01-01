import { TemporaryWorkspaceSettingsField } from "./temporary-workspace-settings-field.js";
import { AutostartSettingsField } from "./autostart-settings-field.js";
import { TraySettingsField } from "./tray-settings-field.js";

/** 仅宿主可以请求系统授权或打开目录选择器，偏好和工作区规则仍由后台保存。 */
export default function SystemSettings() {
  return (
    <>
      <AutostartSettingsField />
      <TraySettingsField />
      <TemporaryWorkspaceSettingsField />
    </>
  );
}
