import type { ProductLogoPreference } from "@codexly/frontend-core/product-logo-preference";
import { useRef, useState } from "react";
import { Button } from "./button.js";
import { toast } from "./notifications.js";
import { SettingsSaveStatus } from "./settings-save-status.js";
import { useSettingsAutosave } from "./use-settings-autosave.js";
import { ProductLogoImage, useProductLogo } from "./product-brand.js";

const acceptedTypes = ["image/png", "image/jpeg", "image/webp"];
const maxFileBytes = 2 * 1024 * 1024;
const maxSide = 128;

async function readLogo(file: File): Promise<string> {
  if (!acceptedTypes.includes(file.type) || file.size > maxFileBytes)
    throw new Error("Unsupported logo file");
  const bitmap = await createImageBitmap(file);
  try {
    // 保留透明度和宽高比，只保存角标所需的小图。
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Canvas is unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

export function ProductLogoInput({
  preference,
  labels,
}: Readonly<{
  preference: ProductLogoPreference;
  labels: {
    upload: string;
    remove: string;
    invalid: string;
    saving: string;
    saved: string;
    saveError: string;
    retry: string;
  };
}>) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<Promise<void> | undefined>(undefined);
  const [reading, setReading] = useState(false);
  const logo = useProductLogo(preference);
  const { queue, status } = useSettingsAutosave(async (value: string) => {
    await preference.set(value);
  });
  const busy = reading || status === "saving";
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <SettingsSaveStatus
        status={status}
        labels={labels}
        onRetry={() => void queue.retry()}
        beforeLeave={async () => {
          await upload.current;
          return queue.flush();
        }}
      />
      {logo ? <ProductLogoImage src={logo} /> : null}
      <input
        ref={input}
        type="file"
        accept={acceptedTypes.join(",")}
        aria-label={labels.upload}
        hidden
        disabled={busy}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file || upload.current) return;
          setReading(true);
          upload.current = readLogo(file)
            .then((value) => {
              queue.save(value);
            })
            .catch(() => {
              toast.error(labels.invalid);
            })
            .finally(() => {
              upload.current = undefined;
              setReading(false);
            });
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={(event) => {
          event.currentTarget.focus();
          input.current?.click();
        }}
      >
        {labels.upload}
      </Button>
      {logo ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            queue.save("");
          }}
        >
          {labels.remove}
        </Button>
      ) : null}
    </div>
  );
}
