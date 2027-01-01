import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import type { SettingsSaveStatus } from "@codexly/frontend-core/settings-autosave";
import {
  WallpaperStorageContext,
  type CustomBackgroundMutation,
  createCustomBackgroundImage,
  publishWorkbenchBackgroundPreference,
  readWorkbenchBackgroundPreference,
  removeCustomBackgroundFromDraft,
  type CustomBackgroundImage,
  type WorkbenchBackgroundPreference,
} from "./workbench-background-preference.js";

export function useWorkbenchBackgroundDraft() {
  const storage = useContext(WallpaperStorageContext);
  const [background, updateBackground] = useState(() =>
    readWorkbenchBackgroundPreference(getDevicePreferenceStorage()),
  );
  const backgroundRef = useRef(background);
  const [customImages, setCustomImages] = useState<readonly CustomBackgroundImage[]>([]);
  const imagesRef = useRef(customImages);
  const [isLoading, setLoading] = useState(true);
  const [status, setStatus] = useState<SettingsSaveStatus>("idle");
  const pending = useRef<Promise<boolean> | null>(null);
  const failed = useRef<CustomBackgroundMutation | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadVersion, reload] = useState(0);

  useEffect(() => {
    // 无背景和 Bing 模式不读取自定义图库，切换模式时取消过期加载结果。
    if (!storage || background.mode !== "custom") {
      setLoading(false);
      return;
    }
    let disposed = false;
    setLoading(true);
    setLoadError(false);
    void storage
      .list()
      .then((images) => {
        if (disposed) return;
        imagesRef.current = images;
        setCustomImages(images);
      })
      .catch(() => {
        if (!disposed) setLoadError(true);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [background.mode, loadVersion, storage]);

  const setBackground = useCallback((next: WorkbenchBackgroundPreference) => {
    backgroundRef.current = next;
    updateBackground(next);
    // 纯外观调整同步预览，图库写入完成后以最新偏好为准，避免回滚刚刚调整的滑块。
    publishWorkbenchBackgroundPreference(next);
  }, []);

  const storeImages = (images: readonly CustomBackgroundImage[]) => {
    imagesRef.current = images;
    setCustomImages(images);
  };

  function save(mutation: CustomBackgroundMutation) {
    if (!storage || pending.current || isLoading || loadError) return;
    setStatus("saving");
    failed.current = null;
    pending.current = storage
      .update(mutation)
      .then(() => {
        const current = backgroundRef.current;
        const added = mutation.imagesToSave;
        const selected = added.at(-1);
        const removed = mutation.deletedImageIds[0];
        if (removed !== undefined) {
          const next = removeCustomBackgroundFromDraft(
            imagesRef.current,
            removed,
            current.selectedCustomImageId,
          );
          storeImages(next.images);
          setBackground({
            ...current,
            selectedCustomImageId: next.selectedCustomImageId,
            mode:
              current.mode === "custom" && next.selectedCustomImageId === null
                ? "none"
                : current.mode,
          });
        } else if (selected) {
          storeImages([...imagesRef.current, ...added]);
          // 只在图片已可读取后切换选中项。写入期间用户可能已关闭壁纸或改选每日风景。
          if (current.mode === "custom")
            setBackground({ ...current, selectedCustomImageId: selected.id });
          // 原生图库返回受控 URL，刷新后即可释放导入时持有的 Blob。
          reload((version) => version + 1);
        }
        setStatus("saved");
        return true;
      })
      .catch(() => {
        failed.current = mutation;
        setStatus("error");
        return false;
      })
      .finally(() => {
        pending.current = null;
      });
  }

  return {
    background,
    customImages,
    isLoading,
    isSavingImages: status === "saving",
    status,
    beforeLeave: () => pending.current ?? Promise.resolve(!failed.current),
    retrySave: () => {
      if (failed.current) save(failed.current);
    },
    loadError,
    retryLoad: () => {
      reload((version) => version + 1);
    },
    setBackground,
    addCustomBackgroundFiles: (files: readonly File[]) => {
      if (files.length)
        save({
          imagesToSave: files.map((file) => createCustomBackgroundImage(file)),
          deletedImageIds: [],
        });
    },
    removeCustomBackgroundImage: (imageId: string) => {
      save({ imagesToSave: [], deletedImageIds: [imageId] });
    },
    selectCustomBackgroundImage: (imageId: string) => {
      if (imagesRef.current.some((image) => image.id === imageId)) {
        setBackground({ ...backgroundRef.current, mode: "custom", selectedCustomImageId: imageId });
      }
    },
  } as const;
}
