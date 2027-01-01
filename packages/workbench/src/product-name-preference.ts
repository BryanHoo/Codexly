import { createProductLogoPreference } from "@codexly/frontend-core/product-logo-preference";
import { createProductNamePreference } from "@codexly/frontend-core/product-name-preference";

import {
  getDevicePreferenceStorage,
  persistDevicePreference,
} from "@codexly/frontend-core/device-preferences";

const storage = {
  getItem: (key: string) => getDevicePreferenceStorage().getItem(key),
  setItem: persistDevicePreference,
};

export const productNamePreference = createProductNamePreference(
  storage,
  "codexly:product-name:v1",
);
export const productLogoPreference = createProductLogoPreference(
  storage,
  "codexly:product-logo:v1",
);
