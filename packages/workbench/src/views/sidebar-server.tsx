import { Button } from "@codexly/ui/core/button";
import { ChevronRight, Monitor, Server } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkbenchServer } from "./server-connections.js";

export function SidebarServer({
  server,
  onSettings,
  children,
}: Readonly<{
  server?: WorkbenchServer;
  onSettings?: () => void;
  children: ReactNode;
}>) {
  const { t } = useTranslation("settings");
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  const name = server?.name ?? t("serverStatus.local");
  const status = server?.session?.status ?? "connecting";
  const Icon = server ? Server : Monitor;
  return (
    <section
      aria-label={name}
      data-sidebar-server={server?.id ?? "local"}
      className="min-w-0 px-1 py-1"
    >
      <div className="flex items-center px-1">
        <Button
          variant="ghost"
          size="row"
          contentAlign="start"
          aria-controls={id}
          aria-expanded={expanded}
          type="button"
          className="min-w-0 flex-1 gap-2 font-semibold"
          onClick={() => {
            setExpanded((value) => !value);
          }}
        >
          <ChevronRight
            aria-hidden="true"
            className={
              expanded ? "size-3 rotate-90 text-muted-foreground" : "size-3 text-muted-foreground"
            }
          />
          <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span className="truncate">{name}</span>
        </Button>
        {server &&
          (status === "online" ? (
            <span className="pr-2 text-label text-task-completed">{t("serverStatus.online")}</span>
          ) : (
            <Button type="button" variant="ghost" size="sm" onClick={onSettings}>
              {t(`serverStatus.${status}`)}
            </Button>
          ))}
      </div>
      <div id={id} hidden={!expanded}>
        {expanded && children}
      </div>
    </section>
  );
}
