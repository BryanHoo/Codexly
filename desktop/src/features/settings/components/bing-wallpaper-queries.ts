import { bingImageQuery as imageQuery } from "@codexly/client/runtime/workbench-background";
import { nativeResourceBase } from "../../../platform/native-asset-url.js";

export function bingImageQuery(day: string | null | undefined, thumbnail: boolean) {
  return imageQuery(day, thumbnail, nativeResourceBase());
}
