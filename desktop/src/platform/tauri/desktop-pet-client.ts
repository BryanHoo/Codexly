import { invoke } from "./native-invoke.js";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type {
  DesktopPetDragStrategy,
  DesktopPetPosition,
  DesktopPetTaskOpen,
} from "../../protocol/desktop-pet.js";
import { Value } from "@sinclair/typebox/value";
import { DesktopPetSnapshotSchema } from "../../protocol/desktop-pet.js";
import { presentPetActivity, type WorkbenchPetActivity } from "@codexly/workbench/pet-activity";
import { projectTaskActivitySnapshot } from "@codexly/frontend-core/task-activity-sync";

const DESKTOP_PET_STATE_EVENT = "desktop-pet://state";
const DESKTOP_PET_MOVED_EVENT = "desktop-pet://moved";

export async function configureDesktopPet(petId: string | null): Promise<void> {
  await invoke("configure_desktop_pet", { petId });
}

export type DesktopPetState = WorkbenchPetActivity & Readonly<{ petId: string }>;

function presentSnapshot(value: unknown): DesktopPetState {
  if (!Value.Check(DesktopPetSnapshotSchema, value)) throw new Error("INVALID_PET_SNAPSHOT");
  return {
    petId: value.petId,
    ...presentPetActivity(
      value.tasks.map((task) => ({
        ...projectTaskActivitySnapshot(task),
        ...(task.rootPath === undefined ? {} : { rootPath: task.rootPath }),
      })),
    ),
  };
}

export async function getDesktopPetState(): Promise<DesktopPetState | null> {
  const value = await invoke<unknown>("get_desktop_pet_state");
  return value === null ? null : presentSnapshot(value);
}

export async function listenDesktopPetState(
  listener: (state: DesktopPetState) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(DESKTOP_PET_STATE_EVENT, (event) => {
    listener(presentSnapshot(event.payload));
  });
}

export async function listenDesktopPetMoved(
  listener: (position: DesktopPetPosition) => void,
): Promise<UnlistenFn> {
  return listen<DesktopPetPosition>(DESKTOP_PET_MOVED_EVENT, (event) => {
    listener(event.payload);
  });
}

export async function showDesktopPet(): Promise<void> {
  await invoke("show_desktop_pet");
}

export async function getDesktopPetPosition(): Promise<DesktopPetPosition> {
  return invoke<DesktopPetPosition>("get_desktop_pet_position");
}

export async function getDesktopPetDragStrategy(): Promise<DesktopPetDragStrategy> {
  return invoke<DesktopPetDragStrategy>("get_desktop_pet_drag_strategy");
}

export async function layoutDesktopPet(bubbleHeight: number): Promise<void> {
  await invoke("layout_desktop_pet", { bubbleHeight });
}

export async function openDesktopPetTask(target: DesktopPetTaskOpen): Promise<void> {
  await invoke("open_desktop_pet_task", target);
}

export async function setDesktopPetDragPosition(position: DesktopPetPosition): Promise<void> {
  await invoke("set_desktop_pet_drag_position", position);
}

export async function startDesktopPetNativeDrag(): Promise<void> {
  await invoke("start_desktop_pet_native_drag");
}

export async function moveDesktopPet(
  input: Readonly<{
    deltaX: number;
    deltaY: number;
    reset: boolean;
  }>,
): Promise<void> {
  await invoke("move_desktop_pet", input);
}
