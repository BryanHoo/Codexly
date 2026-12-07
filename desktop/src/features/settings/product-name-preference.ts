import { createProductLogoPreference } from "@codexly/frontend-core/product-logo-preference";
import { createProductNamePreference } from "@codexly/frontend-core/product-name-preference";
import { appPreferenceStorage, persistAppPreference } from "../../platform/tauri/app-storage.js";

const storage = {
  getItem: (key: string) => appPreferenceStorage.getItem(key),
  setItem: persistAppPreference,
};

export const productNamePreference = createProductNamePreference(storage, "codeagent:product-name:v1");
export const productLogoPreference = createProductLogoPreference(storage, "codeagent:product-logo:v1");
