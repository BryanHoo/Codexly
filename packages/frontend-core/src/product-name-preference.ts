import { createProductPreference, type ProductPreferenceStorage } from "./product-preference.js";

export const DEFAULT_PRODUCT_NAME = "Codexly";

export function normalizeProductName(value: string): string {
  return value.trim() || DEFAULT_PRODUCT_NAME;
}

export function createProductNamePreference(storage: ProductPreferenceStorage, key: string) {
  return createProductPreference(storage, key, normalizeProductName);
}

export type ProductNamePreference = ReturnType<typeof createProductNamePreference>;
