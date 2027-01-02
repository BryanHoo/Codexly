import { SettingsDialog } from "@codexly/ui/core/settings-dialog";
import { SettingsSaveFeedbackProvider } from "@codexly/ui/core/settings-save-status";
import { Search, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useTranslation } from "react-i18next";
import { Button } from "@codexly/ui/core/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@codexly/ui/core/tooltip";
import { settingsSections, type SettingsSectionId } from "./global-settings-fields.js";
import type { SettingsAccessMode } from "../global-settings-page-contracts.js";
import { useServerConnections } from "./server-connections.js";

import {
  settingsSectionGroups as sectionGroups,
  settingsSectionSearchKeys as sectionSearchKeys,
} from "@codexly/frontend-core/settings-navigation";

export function SettingsPageFrame({
  agentRuntime = "legacy",
  activeSection,
  accessMode = "local",
  children,
  onBack,
  onSectionChange,
}: Readonly<{
  agentRuntime?: "pending" | "legacy" | "acp";
  activeSection: SettingsSectionId;
  accessMode?: SettingsAccessMode;
  children: ReactNode;
  onBack: () => void;
  onSectionChange: (section: SettingsSectionId) => void;
}>) {
  const { t } = useTranslation("settings");
  const connections = useServerConnections();
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const label = (id: SettingsSectionId) =>
    id === "access" && accessMode !== "lan" ? t("access.web") : t(`sections.${id}`);
  const matches = settingsSections
    .filter(({ id }) => id !== "servers" || connections?.available)
    .filter(({ id }) => id !== "global-instructions" || agentRuntime === "acp")
    .filter(({ id }) => id !== "access" || accessMode !== "proxy")
    .filter(({ id }) =>
      [
        label(id),
        ...sectionGroups
          .filter((group) => group.sections.some((section) => section === id))
          .map((group) => t(`groups.${group.id}`)),
        id === "access" && accessMode === "lan" ? t("access.logout") : t(`sectionKeywords.${id}`),
        ...sectionSearchKeys[id].map((key) => t(key)),
      ].some((label) => label.toLocaleLowerCase().includes(query)),
    );

  return (
    <SettingsSaveFeedbackProvider onBack={onBack}>
      {(requestBack, requestNavigation) => (
        <SettingsDialog title={t("title")} closeLabel={t("actions.close")} onClose={requestBack}>
          <div
            role="region"
            aria-label={t("title")}
            className="settings-page grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] sm:grid-cols-[var(--ui-layout-settings-sidebar-width)_minmax(0,1fr)] sm:grid-rows-1 overflow-hidden bg-window text-foreground"
          >
            <aside className="flex min-h-0 min-w-0 flex-col border-b border-separator bg-control px-3 py-3.5 sm:border-r sm:border-b-0 sm:py-4">
              <div className="settings-search-box mb-4 flex h-9 shrink-0 items-center gap-2 rounded-control px-2.5 sm:mb-5">
                <Search aria-hidden="true" className="size-3.5 text-subtle-foreground" />
                <input
                  aria-label={t("search.label")}
                  className="min-w-0 flex-1 bg-transparent text-body-small !outline-none placeholder:text-subtle-foreground [&::-webkit-search-cancel-button]:appearance-none"
                  onChange={(event) => {
                    setSearch(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && search !== "") {
                      event.preventDefault();
                      event.stopPropagation();
                      setSearch("");
                    }
                  }}
                  placeholder={t("search.placeholder")}
                  ref={searchRef}
                  type="search"
                  value={search}
                />
                {search === "" ? null : (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        aria-label={t("search.clear")}
                        className="shrink-0"
                        onClick={() => {
                          setSearch("");
                          searchRef.current?.focus();
                        }}
                        size="icon-toolbar"
                        type="button"
                        variant="ghost"
                      >
                        <X aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t("search.clear")}</TooltipContent>
                  </Tooltip>
                )}
              </div>
              <nav
                aria-label={t("navigationLabel")}
                className="settings-nav-scroll flex min-h-0 gap-4 overflow-x-auto overscroll-contain sm:block sm:space-y-5 sm:overflow-y-auto"
              >
                {sectionGroups.map((group) => {
                  const sections = matches.filter(({ id }) =>
                    group.sections.some((section) => section === id),
                  );
                  if (sections.length === 0) return null;
                  return (
                    <div key={group.id} role="group" aria-label={t(`groups.${group.id}`)}>
                      <p className="mb-1.5 px-2.5 text-meta font-medium text-subtle-foreground">
                        {t(`groups.${group.id}`)}
                      </p>
                      <div className="flex gap-1 sm:block sm:space-y-0.5">
                        {sections.map(({ icon: Icon, id }) => {
                          const active = activeSection === id;
                          return (
                            <Button
                              aria-current={active ? "page" : undefined}
                              contentAlign="start"
                              size="lg"
                              className={`settings-nav-item gap-2.5 text-body-small sm:w-full ${active ? "text-foreground" : "text-muted-foreground"}`}
                              key={id}
                              onClick={() => {
                                requestNavigation(() => {
                                  onSectionChange(id);
                                });
                                contentRef.current?.scrollTo({ top: 0 });
                              }}
                              type="button"
                              variant="ghost"
                            >
                              <Icon
                                aria-hidden="true"
                                className={
                                  active
                                    ? "size-4 text-foreground"
                                    : "size-4 text-subtle-foreground"
                                }
                              />
                              <span className="min-w-0 truncate">{label(id)}</span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {matches.length === 0 ? (
                  <p
                    className="px-2.5 py-4 text-center text-body-small text-muted-foreground"
                    role="status"
                  >
                    {t("search.empty")}
                  </p>
                ) : null}
              </nav>
            </aside>
            <main
              aria-label={t("title")}
              className={
                activeSection === "acp"
                  ? "min-h-0 min-w-0 overflow-hidden"
                  : "min-h-0 min-w-0 overflow-y-auto px-5 py-6 sm:px-10 sm:py-9"
              }
              ref={contentRef}
            >
              <div
                className={
                  activeSection === "acp" ? "h-full min-h-0 w-full" : "mx-auto w-full max-w-content"
                }
              >
                {children}
              </div>
            </main>
          </div>
        </SettingsDialog>
      )}
    </SettingsSaveFeedbackProvider>
  );
}
