import { createProductLogoPreference } from "@codexly/frontend-core/product-logo-preference";
import { createProductNamePreference } from "@codexly/frontend-core/product-name-preference";

const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => {
    window.localStorage.setItem(key, value);
  },
};

export const productNamePreference = createProductNamePreference(
  storage,
  "codexly:product-name:v1",
);
export const productLogoPreference = createProductLogoPreference(
  storage,
  "codexly:product-logo:v1",
);
