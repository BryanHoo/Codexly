import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";

import {
  readCustomBackgroundImage,
  readWorkbenchBackgroundPreference,
  WORKBENCH_BACKGROUND_CHANGED_EVENT,
  type WorkbenchBackgroundPreference,
} from "../../settings/workbench-background-preference.js";
import {
  createWorkbenchBackgroundRenderKey,
  drawWorkbenchBackground,
  readWorkbenchBackgroundPixels,
} from "./workbench-background-canvas.js";

import { bingWallpaperUrl } from "@codexly/client/runtime/workbench-background";
import {
  getBackgroundToneFromPixels,
  getMillisecondsUntilNextLocalDay,
  getWorkbenchBackgroundBlurRadius,
  type WorkbenchBackgroundTone,
} from "@codexly/frontend-core/workbench-background";
export {
  getBackgroundToneFromPixels,
  getMillisecondsUntilNextLocalDay,
  getWorkbenchBackgroundBlurRadius,
  type WorkbenchBackgroundTone,
} from "@codexly/frontend-core/workbench-background";
const RESIZE_DRAW_DELAY_MS = 120;

export function WorkbenchBackgroundFrame({
  backgroundTone,
  canvasRef,
  children,
  imageLoaded,
  preference,
}: Readonly<{
  backgroundTone: WorkbenchBackgroundTone | null;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  children: ReactNode;
  imageLoaded: boolean;
  preference: WorkbenchBackgroundPreference;
}>) {
  return (
    <div
      className="workbench-background h-full min-h-0 overflow-hidden"
      data-background-mode={preference.mode}
      data-background-tone={backgroundTone ?? undefined}
      data-has-image={imageLoaded}
      data-workbench-background="true"
    >
      {preference.mode === "none" ? null : (
        <canvas
          aria-hidden="true"
          className="workbench-background__canvas"
          data-workbench-background-canvas="true"
          ref={canvasRef}
          style={{ opacity: imageLoaded ? 1 : 0 }}
        />
      )}
      {imageLoaded ? (
        <div
          aria-hidden="true"
          className="workbench-background__overlay"
          data-workbench-background-overlay="true"
          style={{ opacity: preference.overlayOpacity / 100 }}
        />
      ) : null}
      {children}
    </div>
  );
}

export function WorkbenchBackground({ children }: Readonly<{ children: ReactNode }>) {
  const [backgroundTone, setBackgroundTone] = useState<WorkbenchBackgroundTone | null>(null);
  const [preference, setPreference] = useState<WorkbenchBackgroundPreference>(() =>
    readWorkbenchBackgroundPreference(getDevicePreferenceStorage()),
  );
  const [customImageUrl, setCustomImageUrl] = useState<string | null>(null);
  const [bingImageUrl, setBingImageUrl] = useState(() => bingWallpaperUrl(null));
  const [imageLoaded, setImageLoaded] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const handlePreferenceChange = (event: Event) => {
      if (event instanceof CustomEvent) {
        const nextPreference = event.detail as WorkbenchBackgroundPreference;
        setPreference(nextPreference);
      }
    };
    window.addEventListener(WORKBENCH_BACKGROUND_CHANGED_EVENT, handlePreferenceChange);
    return () => {
      window.removeEventListener(WORKBENCH_BACKGROUND_CHANGED_EVENT, handlePreferenceChange);
    };
  }, []);

  useEffect(() => {
    // 每次图片修订都重建 Object URL，并在模式切换或卸载时立即释放浏览器内存。
    if (preference.mode !== "custom") {
      setCustomImageUrl(null);
      return;
    }
    let disposed = false;
    let objectUrl: string | null = null;
    const selectedImageId = preference.selectedCustomImageId;
    if (selectedImageId === null) {
      setCustomImageUrl(null);
      return;
    }
    void readCustomBackgroundImage(selectedImageId)
      .then((image) => {
        if (disposed || image === null) return;
        objectUrl = URL.createObjectURL(image);
        setCustomImageUrl(objectUrl);
      })
      .catch(() => {
        if (!disposed) setCustomImageUrl(null);
      });
    return () => {
      disposed = true;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [preference.mode, preference.selectedCustomImageId]);

  useEffect(() => {
    // 使用浏览器本地午夜作为换日边界，避免长时间打开工作台后继续显示昨日壁纸。
    if (preference.mode !== "bing") return;
    let timeoutId: ReturnType<typeof setTimeout>;
    const scheduleNextDay = () => {
      timeoutId = setTimeout(() => {
        setBingImageUrl(bingWallpaperUrl(null));
        scheduleNextDay();
      }, getMillisecondsUntilNextLocalDay(new Date()));
    };
    scheduleNextDay();
    return () => {
      clearTimeout(timeoutId);
    };
  }, [preference.mode]);

  const imageSource =
    preference.mode === "custom"
      ? customImageUrl
      : preference.mode === "bing"
        ? preference.selectedBingDay
          ? bingWallpaperUrl(preference.selectedBingDay)
          : bingImageUrl
        : null;
  useEffect(() => {
    setImageLoaded(false);
    setBackgroundTone(null);
    renderKeyRef.current = null;
  }, [imageSource]);

  useEffect(() => {
    if (imageSource === null) return;
    let disposed = false;
    let resizeTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let renderGeneration = 0;
    let resolutionQuery: MediaQueryList | undefined;

    const draw = () => {
      const canvas = canvasRef.current;
      if (canvas === null || canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
      const bounds = canvas.getBoundingClientRect();
      const input = {
        blurRadius: getWorkbenchBackgroundBlurRadius(preference.blurPercentage),
        devicePixelRatio: Math.max(1, window.devicePixelRatio || 1),
        height: bounds.height,
        source: imageSource,
        width: bounds.width,
      };
      const renderKey = createWorkbenchBackgroundRenderKey(input);
      if (renderKeyRef.current === renderKey) return;
      const generation = ++renderGeneration;
      void drawWorkbenchBackground(canvas, input)
        .then(() => {
          if (disposed || generation !== renderGeneration) return;
          renderKeyRef.current = renderKey;
          const pixels = readWorkbenchBackgroundPixels(canvas);
          setBackgroundTone(pixels === null ? null : getBackgroundToneFromPixels(pixels));
          setImageLoaded(true);
        })
        .catch(() => {
          if (disposed || generation !== renderGeneration) return;
          renderKeyRef.current = null;
          setBackgroundTone(null);
          setImageLoaded(false);
        });
    };
    const scheduleDraw = () => {
      clearTimeout(resizeTimeoutId);
      resizeTimeoutId = setTimeout(draw, RESIZE_DRAW_DELAY_MS);
    };
    const watchDevicePixelRatio = () => {
      resolutionQuery?.removeEventListener("change", handleResolutionChange);
      resolutionQuery = window.matchMedia(`(resolution: ${String(window.devicePixelRatio)}dppx)`);
      resolutionQuery.addEventListener("change", handleResolutionChange);
    };
    function handleResolutionChange() {
      watchDevicePixelRatio();
      scheduleDraw();
    }

    draw();
    watchDevicePixelRatio();
    window.addEventListener("resize", scheduleDraw);
    return () => {
      disposed = true;
      renderGeneration += 1;
      clearTimeout(resizeTimeoutId);
      window.removeEventListener("resize", scheduleDraw);
      resolutionQuery?.removeEventListener("change", handleResolutionChange);
    };
  }, [imageSource, preference.blurPercentage]);

  return (
    <WorkbenchBackgroundFrame
      backgroundTone={backgroundTone}
      canvasRef={canvasRef}
      imageLoaded={imageLoaded}
      preference={preference}
    >
      {children}
    </WorkbenchBackgroundFrame>
  );
}
