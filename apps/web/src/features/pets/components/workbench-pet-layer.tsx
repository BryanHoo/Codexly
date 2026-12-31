import type { WorkbenchPetSettings } from "@codexly/protocol";
import { lazy, Suspense } from "react";

// 未启用桌宠时无需下载画布、拖拽和气泡逻辑，保持工作台启动路径精简。
const EnabledWorkbenchPetLayer = lazy(() =>
  import("./workbench-pet-view.js").then(({ EnabledWorkbenchPetLayer: Layer }) => ({
    default: Layer,
  })),
);

export function WorkbenchPetLayer({
  settings,
}: Readonly<{ settings: WorkbenchPetSettings | undefined }>) {
  if (settings?.enabled !== true) return null;
  return (
    <Suspense fallback={null}>
      <EnabledWorkbenchPetLayer petId={settings.selectedPetId} />
    </Suspense>
  );
}
