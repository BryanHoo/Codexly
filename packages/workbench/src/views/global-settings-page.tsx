import { SettingsActions } from "@codexly/ui/core/settings-group";
import { AcpGlobalInstructionsSettings } from "@codexly/ui/core/personalization-instructions-editor";
import type { AgentEngine } from "@codexly/protocol";
import { SettingsField, SettingsSelect } from "./global-settings-fields.js";
import type { ApplicationPreferences } from "@codexly/protocol/application-preferences";
import { useGlobalSettingsDraft } from "../use-global-settings-draft.js";
import { AcpGenerationSettings } from "@codexly/ui/core/acp-generation-settings";
import { LoadingSkeleton } from "@codexly/ui/core/loading-skeleton";
import { ProjectDataContext } from "./project-context-state.js";
import { DefaultGenerationSettings } from "@codexly/ui/core/default-generation-settings";
import { useSettingsAutosave } from "@codexly/ui/core/use-settings-autosave";
import { SettingsSaveStatus } from "@codexly/ui/core/settings-save-status";
import {
  resolveSettingsSection,
  settingsSectionEngine,
} from "@codexly/frontend-core/settings-navigation";
import type { AgentGlobalSettings } from "@codexly/protocol";
import { lazy, Suspense, useCallback, useContext, useRef, useState } from "react";
import { changeAppLanguage, getCurrentLanguage, useTranslation } from "../i18n.js";
import "../settings-personalization.js";
import { Button } from "@codexly/ui/core/button";
import { setThemePreference } from "@codexly/frontend-core/theme-preference";
import { productNamePreference } from "../product-name-preference.js";
import {
  getNotificationPreference,
  setNotificationPreference,
} from "@codexly/frontend-core/notification-preference";
import { readInitialTheme } from "../global-settings-model.js";
import type { GlobalSettingsPageProps } from "../global-settings-page-contracts.js";
import { SettingsPageFrame } from "./settings-page-frame.js";
import type { SettingsSectionId } from "./global-settings-fields.js";
import { GeneralSettingsPanel } from "./general-settings-panel.js";
import { GlobalSettingsAccess } from "./global-settings-access.js";

const WebAccessSettings = lazy(() => import("./web-access-settings.js"));
const ServerSettings = lazy(() => import("./server-settings.js"));
const SavedPromptsSettings = lazy(() =>
  import("@codexly/ui/core/saved-prompts-settings").then((module) => ({
    default: module.SavedPromptsSettings,
  })),
);
const GenerationPromptsSettings = lazy(() =>
  import("@codexly/ui/core/generation-prompts-settings").then((module) => ({
    default: module.GenerationPromptsSettings,
  })),
);
const GlobalSettingsPets = lazy(() =>
  import("./global-settings-pets.js").then((module) => ({
    default: module.GlobalSettingsPets,
  })),
);
const GlobalSettingsAbout = lazy(() =>
  import("./global-settings-about.js").then((module) => ({
    default: module.GlobalSettingsAbout,
  })),
);

const AcpSettingsPanel = lazy(() =>
  import("@codexly/ui/core/acp-settings-panel").then((module) => ({
    default: module.AcpSettingsPanel,
  })),
);

export function GlobalSettingsPage<
  T extends AgentGlobalSettings | ApplicationPreferences = AgentGlobalSettings,
>({
  agentRuntime = "legacy",
  client,
  accessMode = "local",
  initialSection = "appearance",
  settings,
  models,
  onSave,
  onClose,
  error,
  isPending,
  apps,
  onRetry,
  ...props
}: GlobalSettingsPageProps<T>) {
  const { t } = useTranslation("settings");
  const projectData = useContext(ProjectDataContext);
  const getGenerationModels = useCallback(
    async (engine: AgentEngine) => {
      if (engine === "codex") return models;
      if (!client.getEngineProfile) throw new Error("Agent profile is unavailable");
      return (await client.getEngineProfile(engine)).models.data;
    },
    [models, client],
  );
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() =>
    resolveSettingsSection(initialSection),
  );
  const { draft, update, queue, saveStatus } = useGlobalSettingsDraft(
    settings,
    (next, baseline, key) => (agentRuntime === "acp" ? onSave(next, baseline, key) : onSave(next)),
  );
  const [theme, setTheme] = useState(readInitialTheme);
  const [language, setLanguage] = useState(getCurrentLanguage);
  const [notificationsEnabled, setNotificationsEnabled] = useState(getNotificationPreference);
  const closing = useRef(false);
  const [initialProductName] = useState(productNamePreference.getSnapshot);
  const browserDraft = useRef({
    theme,
    language,
    notificationsEnabled,
    productName: initialProductName,
  });
  const browserSave = useSettingsAutosave<typeof browserDraft.current>(async (next) => {
    await productNamePreference.set(next.productName);
    if (readInitialTheme() !== next.theme) setThemePreference(next.theme);
    if (getNotificationPreference() !== next.notificationsEnabled)
      setNotificationPreference(next.notificationsEnabled);
    if (getCurrentLanguage() !== next.language) await changeAppLanguage(next.language);
  });
  const updateBrowser = (patch: Partial<typeof browserDraft.current>) => {
    browserDraft.current = { ...browserDraft.current, ...patch };
    setTheme(browserDraft.current.theme);
    setLanguage(browserDraft.current.language);
    setNotificationsEnabled(browserDraft.current.notificationsEnabled);
    browserSave.queue.save(browserDraft.current);
  };
  const status = <LoadingSkeleton variant="settings" className="p-0" label={t("loading")} />;
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    // 返回前等待最新设置落盘；失败时保留当前页面，供用户重试。
    void Promise.all([queue.flush(), browserSave.queue.flush()]).then(
      ([backendSaved, browserSaved]) => {
        closing.current = false;
        if (backendSaved && browserSaved) onClose();
      },
    );
  };
  const failure = (
    <div role="alert">
      <p className="text-danger">{t("errors.load")}</p>
      <SettingsActions>
        <Button variant="ghost" onClick={() => void onRetry()}>
          {t("common:actions.retry")}
        </Button>
      </SettingsActions>
    </div>
  );
  const ready = error === null && !isPending && settings !== undefined && draft !== undefined;
  return (
    <SettingsPageFrame
      agentRuntime={agentRuntime}
      activeSection={activeSection}
      accessMode={accessMode}
      onBack={close}
      onSectionChange={setActiveSection}
    >
      {activeSection === "appearance" ||
      activeSection === "pets" ||
      activeSection === "agent" ||
      activeSection === "git" ? (
        <SettingsSaveStatus
          status={saveStatus}
          beforeLeave={queue.flush}
          labels={{
            saving: t("actions.saving"),
            saved: t("actions.saved"),
            saveError: t("errors.save"),
            retry: t("common:actions.retry"),
          }}
          onRetry={() => {
            void queue.retry();
          }}
        />
      ) : null}
      {activeSection === "appearance" ? (
        <SettingsSaveStatus
          status={browserSave.status}
          beforeLeave={browserSave.queue.flush}
          labels={{
            saving: t("actions.saving"),
            saved: t("actions.saved"),
            saveError: t("errors.save"),
            retry: t("common:actions.retry"),
          }}
          onRetry={() => {
            void browserSave.queue.retry();
          }}
        />
      ) : null}
      <Suspense fallback={status}>
        {activeSection === "acp" ? (
          agentRuntime === "pending" ? (
            <LoadingSkeleton variant="settings" label={t("loading")} className="p-0" />
          ) : (
            <AcpSettingsPanel
              client={client}
              language={language === "zh-CN" ? "zh-CN" : "en"}
              initialEngine={settingsSectionEngine(initialSection)}
              onDone={close}
              Field={SettingsField}
              Select={SettingsSelect}
            />
          )
        ) : activeSection === "global-instructions" && agentRuntime === "acp" ? (
          <AcpGlobalInstructionsSettings
            language={language === "zh-CN" ? "zh-CN" : "en"}
            label={t("sections.global-instructions")}
            content={
              settings === undefined
                ? undefined
                : (("globalInstructions" in settings ? settings.globalInstructions : undefined) ??
                  "")
            }
            failed={error !== null}
            onRetry={() => {
              void onRetry();
            }}
            client={client}
          />
        ) : activeSection === "prompts" ? (
          <SavedPromptsSettings
            language={language}
            projects={projectData?.projects}
            projectsUnavailable={!projectData || projectData.isPending || !!projectData.error}
          />
        ) : activeSection === "about" ? (
          <GlobalSettingsAbout
            activeSection="about"
            onExportDiagnostics={props.onExportDiagnostics}
            {...(props.onAutomaticUpdate ? { onAutomaticUpdate: props.onAutomaticUpdate } : {})}
            {...(props.appInfo === undefined ? {} : { appInfo: props.appInfo })}
            error={props.appInfoError ?? null}
            isPending={props.isAppInfoPending ?? false}
            isUpdatePending={props.isAppUpdatePending ?? false}
            onRetry={props.onRetryAppInfo ?? (() => undefined)}
            onUpdate={props.onUpdate ?? (() => Promise.resolve())}
            {...(props.appUpdateProgress === undefined
              ? {}
              : { updateProgress: props.appUpdateProgress })}
          />
        ) : activeSection === "servers" ? (
          <ServerSettings />
        ) : activeSection === "access" && accessMode === "lan" ? (
          <GlobalSettingsAccess
            activeSection="access"
            {...(props.onLogoutAccess === undefined ? {} : { onLogout: props.onLogoutAccess })}
          />
        ) : activeSection === "access" && accessMode !== "proxy" ? (
          <WebAccessSettings desktop={accessMode === "desktop"} />
        ) : activeSection === "git" ? (
          <section id="settings-panel-git" className="space-y-6">
            <h1 className="text-xl font-semibold">{t("sections.git")}</h1>
            {ready ? (
              <>
                {agentRuntime === "acp" ? (
                  <AcpGenerationSettings
                    client={client}
                    settings={draft}
                    language={language}
                    onChange={(patch) => {
                      update((current) => ({ ...current, ...patch }));
                    }}
                  />
                ) : agentRuntime === "legacy" && typeof draft.defaultModel === "string" ? (
                  <DefaultGenerationSettings
                    settings={{
                      defaultModel: draft.defaultModel,
                      ...(draft.defaultAgent === undefined
                        ? {}
                        : { defaultAgent: draft.defaultAgent }),
                    }}
                    language={language}
                    getModels={getGenerationModels}
                    onChange={(patch) => {
                      update((current) => ({ ...current, ...patch }));
                    }}
                  />
                ) : null}
                <GenerationPromptsSettings
                  language={language}
                  showSwitches={agentRuntime === "acp"}
                  settings={draft}
                  onChange={(patch, debounce) => {
                    update((current) => ({ ...current, ...patch }), debounce);
                  }}
                  onFlush={() => {
                    // 失焦只提前提交正在防抖的草稿，失败后由重试按钮复用原请求。
                    void queue.flush();
                  }}
                />
              </>
            ) : error ? (
              failure
            ) : (
              status
            )}
          </section>
        ) : !ready ? (
          error ? (
            failure
          ) : (
            status
          )
        ) : activeSection === "appearance" ? (
          <GeneralSettingsPanel
            systemSettings={props.systemSettings}
            apps={apps}
            settings={draft}
            theme={theme}
            language={language}
            notificationsEnabled={notificationsEnabled}
            onProductNameChange={(productName) => {
              if (productName !== browserDraft.current.productName) updateBrowser({ productName });
            }}
            onDefaultOpenAppChange={(defaultOpenAppId) => {
              update((current) => ({ ...current, defaultOpenAppId }));
            }}
            onFollowUpChange={(followUpBehavior) => {
              update((current) => ({ ...current, followUpBehavior }));
            }}
            onThemeChange={(value) => {
              updateBrowser({ theme: value });
            }}
            onLanguageChange={(value) => {
              updateBrowser({ language: value });
            }}
            onNotificationsChange={(value) => {
              updateBrowser({ notificationsEnabled: value });
            }}
          />
        ) : activeSection === "pets" ? (
          <GlobalSettingsPets
            settings={draft.pet}
            onChange={(pet) => {
              update((current) => ({ ...current, pet }));
            }}
          />
        ) : null}
      </Suspense>
    </SettingsPageFrame>
  );
}
