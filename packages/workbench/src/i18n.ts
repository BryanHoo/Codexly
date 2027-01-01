import i18next from "i18next";
import { initReactI18next, I18nextProvider, Trans, useTranslation } from "react-i18next";
import {
  createDeferredLanguageBackend,
  createDeferredLanguageLoader,
} from "@codexly/frontend-core/deferred-language";

import {
  applyLanguagePreference,
  readLanguagePreference,
  resolveInitialLanguage,
  saveLanguagePreference,
  type SupportedLanguage,
} from "./language-preference.js";
import { defaultNamespace, namespaces, resources } from "./resources.js";

import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";

function preferredLanguage() {
  return resolveInitialLanguage(
    getDevicePreferenceStorage(),
    typeof window === "undefined" || typeof navigator === "undefined" ? [] : navigator.languages,
  );
}
const initialLanguage = preferredLanguage();
const ensureLanguage = createDeferredLanguageLoader(
  async () => (await import("./resources-en.js")).englishResources,
  (language, namespace, values) => {
    i18next.addResourceBundle(language, namespace, values, true);
  },
);

const initialization = i18next
  .use(
    createDeferredLanguageBackend(ensureLanguage, (language, namespace) =>
      i18next.getResourceBundle(language, namespace),
    ),
  )
  .use(initReactI18next)
  .init({
    defaultNS: defaultNamespace,
    fallbackLng: "zh-CN",
    initAsync: false,
    interpolation: {
      // React 会转义插值后的文本，避免在 i18next 层重复转义。
      escapeValue: false,
    },
    lng: initialLanguage,
    ns: namespaces,
    resources,
    partialBundledLanguages: true,
    supportedLngs: ["zh-CN", "en"],
  });

if (typeof document !== "undefined") {
  applyLanguagePreference(initialLanguage, document.documentElement);
}

export async function changeAppLanguage(language: SupportedLanguage): Promise<void> {
  saveLanguagePreference(language, getDevicePreferenceStorage());
  if (typeof document !== "undefined") {
    applyLanguagePreference(language, document.documentElement);
  }
  await i18next.changeLanguage(language);
}

export async function initializeAppLanguage(): Promise<void> {
  // 首次挂载前等待资源就绪。原生窗口在此之前会从 Daemon 恢复设备偏好，不能让旧初始化覆盖它。
  await initialization;
  const language = preferredLanguage();
  if (typeof document !== "undefined") applyLanguagePreference(language, document.documentElement);
  if (language !== i18next.resolvedLanguage) await i18next.changeLanguage(language);
}

export function getCurrentLanguage(): SupportedLanguage {
  return (
    readLanguagePreference(getDevicePreferenceStorage()) ??
    (i18next.resolvedLanguage === "en" ? "en" : "zh-CN")
  );
}

export { I18nextProvider, Trans, i18next as i18n, useTranslation };
