import { useProjectData } from "@codexly/workbench/views/project-context-state";
import type { WorkbenchPetSettings } from "../../../protocol/index.js";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { configureDesktopPet } from "../../../platform/tauri/desktop-pet-client.js";
import { findReadyPet, petCatalogQueryOptions } from "@codexly/workbench/pet-catalog-query";

function DesktopPetConfiguration({ petId }: Readonly<{ petId: string | null }>) {
  useEffect(() => {
    // 原生窗口通过 Tauri 接收 Daemon 的活动快照，主窗口只负责同步宠物选择。
    void configureDesktopPet(petId).catch(() => undefined);
  }, [petId]);
  return null;
}

function EnabledDesktopPet({ settings }: Readonly<{ settings: WorkbenchPetSettings }>) {
  const { client } = useProjectData();
  const catalog = useQuery(petCatalogQueryOptions(client));
  const pet = findReadyPet(catalog.data, settings.selectedPetId);
  return <DesktopPetConfiguration petId={pet?.id ?? null} />;
}

export function WorkbenchPetLayer({
  settings,
}: Readonly<{ settings: WorkbenchPetSettings | undefined }>) {
  if (settings?.enabled !== true) return <DesktopPetConfiguration petId={null} />;
  return <EnabledDesktopPet settings={settings} />;
}
