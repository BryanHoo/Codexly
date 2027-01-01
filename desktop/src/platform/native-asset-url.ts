import { convertFileSrc } from "@tauri-apps/api/core";

export function nativeResourceBase(): string {
  return convertFileSrc("", "task-attachment").replace(/\/$/u, "");
}

export function buildNativeBackgroundUrl(id: string): string {
  return nativeResourceBase() + "/v1/system/backgrounds/" + encodeURIComponent(id);
}
