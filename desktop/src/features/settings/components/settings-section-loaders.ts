import { lazy } from "react";

// 每个分类独立拆包；声明 lazy 不触发下载，只有实际渲染才加载对应模块。
export const GeneralSettingsPanel = lazy(() => import("./general-settings-panel.js").then((module) => ({ default: module.GeneralSettingsPanel })));
export const CommitSettingsPanel = lazy(() => import("./commit-settings-panel.js").then((module) => ({ default: module.CommitSettingsPanel })));
export const GlobalSettingsAbout = lazy(() => import("@codexly/workbench/views/global-settings-about").then((module) => ({ default: module.GlobalSettingsAbout })));
export const GlobalSettingsPets = lazy(() => import("@codexly/workbench/views/global-settings-pets").then((module) => ({ default: module.GlobalSettingsPets })));

export const SavedPromptsSettings = lazy(() => import("@codexly/ui/core/saved-prompts-settings").then((module) => ({ default: module.SavedPromptsSettings })));
