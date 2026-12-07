import { createProductNamePreference } from "@codexly/frontend-core/product-name-preference";
import { appPreferenceStorage, persistAppPreference } from "../../platform/tauri/app-storage.js";

export const productNamePreference = createProductNamePreference(
  { getItem: appPreferenceStorage.getItem, setItem: persistAppPreference },
  "codeagent:product-name:v1",
);
