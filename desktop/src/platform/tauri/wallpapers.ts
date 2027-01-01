import {
  listNativeCustomBackgrounds,
  updateNativeCustomBackgrounds,
  type NativeCustomBackground,
} from "./app-storage.js";
import { buildNativeBackgroundUrl, nativeResourceBase } from "../native-asset-url.js";

import type { CustomBackgroundImage, CustomBackgroundMutation, WallpaperStorage } from "@codexly/workbench/workbench-background-preference";
import { downloadWorkbenchBackground } from "./application-commands.js";

async function readCustomBackgroundImages(): Promise<readonly CustomBackgroundImage[]> {
  const metadata = await listNativeCustomBackgrounds();
  return metadata.map((image) => ({
    assetUrl: buildNativeBackgroundUrl(image.id),
    blob: null,
    createdAt: image.createdAt,
    id: image.id,
    name: image.name,
  }));
}

async function readCustomBackgroundImageSource(id: string): Promise<string | null> {
  const image = (await listNativeCustomBackgrounds()).find((candidate) => candidate.id === id);
  return image === undefined ? null : buildNativeBackgroundUrl(image.id);
}

async function applyCustomBackgroundMutation(mutation: CustomBackgroundMutation): Promise<void> {
  if (mutation.deletedImageIds.length === 0 && mutation.imagesToSave.length === 0) return;
  const images: NativeCustomBackground[] = await Promise.all(
    mutation.imagesToSave.map(async (image) => {
      if (image.blob === null) throw new Error("Custom background content is unavailable");
      return {
        bytes: Array.from(new Uint8Array(await image.blob.arrayBuffer())),
        createdAt: image.createdAt,
        id: image.id,
        mediaType: image.blob.type,
        name: image.name,
      };
    }),
  );
  await updateNativeCustomBackgrounds(mutation.deletedImageIds, images);
}

export const nativeWallpapers: WallpaperStorage = {
  list: readCustomBackgroundImages,
  read: readCustomBackgroundImageSource,
  update: applyCustomBackgroundMutation,
  resourceBase: nativeResourceBase,
  save: downloadWorkbenchBackground,
};
