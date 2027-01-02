import { createContext } from "react";
import { v4 as uuid } from "uuid";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";

export type WorkbenchBackgroundMode = "bing" | "custom" | "none";

export type WorkbenchBackgroundPreference = Readonly<{
  blurPercentage: number;
  mode: WorkbenchBackgroundMode;
  overlayOpacity: number;
  selectedCustomImageId: string | null;
  selectedBingDay?: string | null;
}>;

export type CustomBackgroundImage = Readonly<{
  assetUrl?: string;
  blob: Blob | null;
  createdAt: number;
  id: string;
  name: string;
}>;

export type CustomBackgroundMutation = Readonly<{
  deletedImageIds: readonly string[];
  imagesToSave: readonly CustomBackgroundImage[];
}>;

export const DEFAULT_WORKBENCH_BACKGROUND: WorkbenchBackgroundPreference = {
  blurPercentage: 0,
  mode: "none",
  overlayOpacity: 60,
  selectedCustomImageId: null,
};

export const WORKBENCH_BACKGROUND_CHANGED_EVENT = "codexly:workbench-background-changed";

export const BACKGROUND_STORAGE_KEY = "codexly.workbench-background-preference";
const BACKGROUND_STORAGE_VERSION = 3;

export interface WallpaperStorage {
  list(): Promise<readonly CustomBackgroundImage[]>;
  read(id: string): Promise<Blob | string | null>;
  update(mutation: CustomBackgroundMutation): Promise<void>;
  resourceBase?: () => string;
  save?: (day: string) => Promise<{ status: "saved"; fileName: string } | { status: "cancelled" }>;
}

export const WallpaperStorageContext = createContext<WallpaperStorage | undefined>(undefined);

const MAX_CUSTOM_BACKGROUND_BYTES = 20 * 1024 * 1024;
const CUSTOM_BACKGROUND_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

type StorageReader = Readonly<{ getItem: (key: string) => string | null }>;
type StorageWriter = Readonly<{ setItem: (key: string, value: string) => void }>;

function isBackgroundMode(value: unknown): value is WorkbenchBackgroundMode {
  return value === "none" || value === "custom" || value === "bing";
}

export function readWorkbenchBackgroundPreference(
  storage: StorageReader,
): WorkbenchBackgroundPreference {
  try {
    const value: unknown = JSON.parse(storage.getItem(BACKGROUND_STORAGE_KEY) ?? "null");
    if (
      typeof value === "object" &&
      value !== null &&
      "version" in value &&
      (value.version === 2 || value.version === BACKGROUND_STORAGE_VERSION) &&
      "blurPercentage" in value &&
      typeof value.blurPercentage === "number" &&
      Number.isInteger(value.blurPercentage) &&
      value.blurPercentage >= 0 &&
      value.blurPercentage <= 95 &&
      "mode" in value &&
      isBackgroundMode(value.mode) &&
      "overlayOpacity" in value &&
      typeof value.overlayOpacity === "number" &&
      Number.isInteger(value.overlayOpacity) &&
      value.overlayOpacity >= 0 &&
      value.overlayOpacity <= 95 &&
      (value.version === 2
        ? "customImageName" in value &&
          (value.customImageName === null || typeof value.customImageName === "string")
        : "selectedCustomImageId" in value &&
          (value.selectedCustomImageId === null || typeof value.selectedCustomImageId === "string"))
    ) {
      return {
        blurPercentage: value.blurPercentage,
        mode: value.mode,
        overlayOpacity: value.overlayOpacity,
        // 单图版在 IndexedDB 使用固定键 custom；首次读取旧图库时仍按该键恢复选中图。
        selectedCustomImageId:
          value.version === 2
            ? value.mode === "custom" ||
              ("customImageName" in value && value.customImageName !== null)
              ? "custom"
              : null
            : "selectedCustomImageId" in value && typeof value.selectedCustomImageId === "string"
              ? value.selectedCustomImageId
              : null,
        ...("selectedBingDay" in value &&
        (value.selectedBingDay === null ||
          (typeof value.selectedBingDay === "string" &&
            /^\d{4}-\d{2}-\d{2}$/u.test(value.selectedBingDay)))
          ? { selectedBingDay: value.selectedBingDay }
          : {}),
      };
    }
  } catch {
    // 损坏或不可访问的本地偏好不能阻断工作台启动。
  }
  return DEFAULT_WORKBENCH_BACKGROUND;
}

export function saveWorkbenchBackgroundPreference(
  preference: WorkbenchBackgroundPreference,
  storage: StorageWriter,
): void {
  try {
    storage.setItem(
      BACKGROUND_STORAGE_KEY,
      JSON.stringify({ ...preference, version: BACKGROUND_STORAGE_VERSION }),
    );
  } catch {
    // 存储被禁用时仍应用当前页面偏好。
  }
}

export function isSupportedCustomBackgroundImage(
  image: Readonly<{ size: number; type: string }>,
): boolean {
  return (
    image.size > 0 &&
    image.size <= MAX_CUSTOM_BACKGROUND_BYTES &&
    CUSTOM_BACKGROUND_TYPES.has(image.type)
  );
}

// Windows WebKit 可能没有为本地图片提供 MIME 类型。只读取文件头，不凭扩展名放行。
export async function normalizeCustomBackgroundFile(file: File): Promise<File> {
  if (file.type || !file.size || file.size > MAX_CUSTOM_BACKGROUND_BYTES) return file;
  const header = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  let type: string;
  if (header.startsWith("RIFF") && header.endsWith("WEBP") && header.length === 12) {
    type = "image/webp";
  } else if (header.startsWith("\x89PNG\r\n\x1a\n")) {
    type = "image/png";
  } else if (header.startsWith("\xff\xd8\xff")) {
    type = "image/jpeg";
  } else if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) {
    type = "image/gif";
  } else {
    return file;
  }
  return new File([file], file.name, { type, lastModified: file.lastModified });
}

export function createCustomBackgroundImage(file: File, id = uuid()): CustomBackgroundImage {
  return { blob: file, createdAt: Date.now(), id, name: file.name };
}

export function removeCustomBackgroundFromDraft(
  images: readonly CustomBackgroundImage[],
  removedImageId: string,
  selectedCustomImageId: string | null,
): Readonly<{
  images: readonly CustomBackgroundImage[];
  selectedCustomImageId: string | null;
}> {
  const remainingImages = images.filter((image) => image.id !== removedImageId);
  return {
    images: remainingImages,
    selectedCustomImageId:
      selectedCustomImageId === removedImageId
        ? (remainingImages[0]?.id ?? null)
        : selectedCustomImageId,
  };
}

export function publishWorkbenchBackgroundPreference(
  preference: WorkbenchBackgroundPreference,
): void {
  saveWorkbenchBackgroundPreference(preference, getDevicePreferenceStorage());
  window.dispatchEvent(
    new CustomEvent<WorkbenchBackgroundPreference>(WORKBENCH_BACKGROUND_CHANGED_EVENT, {
      detail: preference,
    }),
  );
}

export type WorkbenchBackgroundSettingsProps = Readonly<{
  customImages: readonly CustomBackgroundImage[];
  disabled: boolean;
  loadError?: boolean;
  onRetry?: () => void;
  onCustomFilesAdd: (files: readonly File[]) => void;
  onCustomImageRemove: (imageId: string) => void;
  onCustomImageSelect: (imageId: string) => void;
  onPreferenceChange: (preference: WorkbenchBackgroundPreference) => void;
  preference: WorkbenchBackgroundPreference;
}>;
