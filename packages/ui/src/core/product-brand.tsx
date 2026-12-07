import { TooltipLabel } from "./tooltip.js";
import {
  DEFAULT_PRODUCT_NAME,
  type ProductNamePreference,
} from "@codexly/frontend-core/product-name-preference";
import { useSyncExternalStore } from "react";

function getDefaultProductName() {
  return DEFAULT_PRODUCT_NAME;
}

export function useProductName(preference: ProductNamePreference) {
  return useSyncExternalStore(preference.subscribe, preference.getSnapshot, getDefaultProductName);
}

export function ProductStartup({
  language,
  name = DEFAULT_PRODUCT_NAME,
}: Readonly<{ language: string; name?: string }>) {
  return (
    <main className="fixed inset-0 grid place-items-center bg-window px-6 text-foreground">
      <div
        aria-label={language.startsWith("zh") ? "正在启动…" : "Starting up…"}
        className="flex min-w-0 max-w-full items-center gap-3"
        role="status"
      >
        <img
          alt=""
          className="size-10 shrink-0"
          height="40"
          src="/brand/codeagent-mark.svg"
          width="40"
        />
        <TooltipLabel tip={name}>
          <span className="min-w-0 truncate text-xl font-semibold tracking-tight" dir="auto">
            {name}
          </span>
        </TooltipLabel>
      </div>
    </main>
  );
}

export function ProductBrand({ preference }: Readonly<{ preference: ProductNamePreference }>) {
  const name = useProductName(preference);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {name === DEFAULT_PRODUCT_NAME ? (
        <img
          alt={name}
          className="h-7 w-auto max-w-full"
          height="28"
          src="/brand/codeagent-logo.svg"
          width="116"
        />
      ) : (
        <>
          <img
            alt=""
            className="size-7 shrink-0"
            height="28"
            src="/brand/codeagent-mark.svg"
            width="28"
          />
          {/* 长名称在侧栏内省略，完整名称仍可通过悬停和辅助技术读取。 */}
          <TooltipLabel tip={name}>
            <span className="min-w-0 truncate text-body font-semibold" dir="auto">
              {name}
            </span>
          </TooltipLabel>
        </>
      )}
    </div>
  );
}
