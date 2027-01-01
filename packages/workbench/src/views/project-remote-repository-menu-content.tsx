import { ProjectRemoteRepositoryMenuItem as SharedItem } from "@codexly/ui/core/project-remote-repository-menu-item";
import { useWorkbenchClient } from "./project-context-state.js";
import { useTranslation } from "react-i18next";
import type { RemoteRepositoryTarget } from "@codexly/ui/core/project-remote-repository-menu-item";

export default function ProjectRemoteRepositoryMenuContent(props: {
  target: RemoteRepositoryTarget;
  variant: "context" | "dropdown";
}) {
  const { t } = useTranslation("workbench");
  return (
    <SharedItem
      {...props}
      client={useWorkbenchClient()}
      label={t("openMenu.openRemoteRepository")}
    />
  );
}
