import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import {
  BACKGROUND_STORAGE_KEY,
  type CustomBackgroundImage,
  type CustomBackgroundMutation,
  type WallpaperStorage,
} from "@codexly/workbench/workbench-background-preference";

const BACKGROUND_DATABASE_NAME = "codexly-workbench";
const BACKGROUND_DATABASE_VERSION = 2;
const BACKGROUND_OBJECT_STORE = "background-images";

function openBackgroundDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(BACKGROUND_DATABASE_NAME, BACKGROUND_DATABASE_VERSION);
    request.onerror = () => {
      reject(request.error ?? new Error("Unable to open background image storage"));
    };
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(BACKGROUND_OBJECT_STORE)) {
        database.createObjectStore(BACKGROUND_OBJECT_STORE, { keyPath: "id" });
        return;
      }
      // 老图库没有 keyPath。沿用原仓库和键，在同一升级事务内转换 Blob；失败时由 IndexedDB 整体回滚。
      const store = request.transaction?.objectStore(BACKGROUND_OBJECT_STORE);
      if (!store) return;
      const previous = store.get("custom");
      previous.onsuccess = () => {
        const blob: unknown = previous.result;
        if (!(blob instanceof Blob)) return;
        let name = blob instanceof File ? blob.name : "custom";
        try {
          const preference: unknown = JSON.parse(
            getDevicePreferenceStorage().getItem(BACKGROUND_STORAGE_KEY) ?? "null",
          );
          if (
            preference &&
            typeof preference === "object" &&
            "customImageName" in preference &&
            typeof preference.customImageName === "string"
          )
            name = preference.customImageName;
        } catch {
          // 即使偏好已损坏，也保留原图，允许从图库重新选择。
        }
        store.put({ blob, createdAt: 0, id: "custom", name }, "custom");
      };
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
  });
}

function decodeImage(value: unknown): CustomBackgroundImage | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("blob" in value) ||
    !("createdAt" in value) ||
    typeof value.createdAt !== "number" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("name" in value) ||
    typeof value.name !== "string"
  )
    return null;
  let blob = value.blob;
  if (blob instanceof ArrayBuffer && "mediaType" in value && typeof value.mediaType === "string")
    blob = new Blob([blob], { type: value.mediaType });
  return blob instanceof Blob
    ? { blob, id: value.id, createdAt: value.createdAt, name: value.name }
    : null;
}

async function readImages(id?: string): Promise<CustomBackgroundImage[]> {
  const database = await openBackgroundDatabase();
  try {
    const values = await new Promise<unknown[]>((resolve, reject) => {
      const transaction = database.transaction(BACKGROUND_OBJECT_STORE, "readonly");
      const request = transaction.objectStore(BACKGROUND_OBJECT_STORE).getAll(id);
      request.onsuccess = () => {
        resolve(request.result);
      };
      transaction.onabort = () => {
        reject(transaction.error ?? new Error("Unable to read custom background images"));
      };
    });
    return values
      .map(decodeImage)
      .filter((image) => image !== null)
      .sort((first, second) => first.createdAt - second.createdAt);
  } finally {
    database.close();
  }
}

async function applyCustomBackgroundMutation({
  deletedImageIds,
  imagesToSave,
}: CustomBackgroundMutation): Promise<void> {
  const database = await openBackgroundDatabase();
  const write = (images: readonly { id: string }[]) =>
    new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(BACKGROUND_OBJECT_STORE, "readwrite");
      const store = transaction.objectStore(BACKGROUND_OBJECT_STORE);
      transaction.onabort = () => {
        reject(transaction.error ?? new Error("Unable to update custom background images"));
      };
      transaction.oncomplete = () => {
        resolve();
      };
      for (const id of deletedImageIds) store.delete(id);
      for (const image of images) {
        if (store.keyPath === null) store.put(image, image.id);
        else store.put(image);
      }
    });
  try {
    await write(imagesToSave);
  } catch (error) {
    // WebKit 临时会话可能不允许持久化 Blob。仅在原事务明确回滚后以二进制重试，不掩盖权限、容量等错误。
    if (!(error instanceof DOMException) || error.name !== "UnknownError" || !imagesToSave.length)
      throw error;
    const records = await Promise.all(
      imagesToSave.map(async (image) => {
        if (!image.blob) throw error;
        return { ...image, blob: await image.blob.arrayBuffer(), mediaType: image.blob.type };
      }),
    );
    await write(records);
  } finally {
    database.close();
  }
}

// 浏览器本地图片属于当前来源的设备外观，不作为项目附件上传或在同一 Daemon 的其他设备上公开。
export const browserWallpapers: WallpaperStorage = {
  list: readImages,
  read: async (id) => (await readImages(id))[0]?.blob ?? null,
  update: applyCustomBackgroundMutation,
};
