import { Type } from "@sinclair/typebox";
import { TaskActivityPageSchema } from "@codexly/protocol";

export const DesktopPetSnapshotSchema = Type.Object(
  {
    petId: Type.String({ maxLength: 128, minLength: 1 }),
    // 使用与主窗口相同的活动页校验，未读项超过一页时不能丢弃整个快照。
    tasks: TaskActivityPageSchema.properties.data,
  },
  { additionalProperties: false },
);

export type DesktopPetDragStrategy = "native" | "webview";
export type DesktopPetPosition = Readonly<{ x: number; y: number }>;
export type DesktopPetTaskOpen = Readonly<{ projectId: string; taskId: string }>;
