import { TooltipLabel } from "./tooltip.js";
import type { ProductLogoPreference } from "@codexly/frontend-core/product-logo-preference";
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

const emptyLogo = () => "";

export function useProductLogo(preference: ProductLogoPreference) {
  return useSyncExternalStore(preference.subscribe, preference.getSnapshot, emptyLogo);
}

export function ProductLogoImage({ src }: Readonly<{ src: string }>) {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center">
      <img alt="" className="h-auto w-auto max-h-7 max-w-7 rounded-control" src={src} />
    </span>
  );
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
          src="/brand/codexly-mark.svg"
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

export function ProductBrand({
  preference,
  logoPreference,
}: Readonly<{ preference: ProductNamePreference; logoPreference: ProductLogoPreference }>) {
  const name = useProductName(preference);
  const logo = useProductLogo(logoPreference);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {name === DEFAULT_PRODUCT_NAME && !logo ? (
        <img
          alt={name}
          className="h-7 w-auto max-w-full"
          height="28"
          src="/brand/codexly-logo.svg"
          width="116"
        />
      ) : (
        <>
          {logo ? (
            <ProductLogoImage src={logo} />
          ) : (
            <img
              alt=""
              className="size-7 shrink-0"
              height="28"
              src="/brand/codexly-mark.svg"
              width="28"
            />
          )}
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
