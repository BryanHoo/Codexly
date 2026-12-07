import { createProductPreference, type ProductPreferenceStorage } from "./product-preference.js";

const pngPrefix = "data:image/png;base64,";
const maxLogoLength = 96 * 1024;

export function createProductLogoPreference(storage: ProductPreferenceStorage, key: string) {
  return createProductPreference(storage, key, (value) =>
    value.length <= maxLogoLength && value.startsWith(pngPrefix) ? value : "",
  );
}

export type ProductLogoPreference = ReturnType<typeof createProductLogoPreference>;
