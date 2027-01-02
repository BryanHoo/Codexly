import { useServerScope } from "@codexly/ui/core/server-scope";
import { isValidProjectDirectoryName } from "@codexly/protocol";
import { v4 as createUuid } from "uuid";
import { NewProjectDialog, type NewProjectClient } from "@codexly/ui/core/new-project-dialog";
import { useTranslation } from "react-i18next";
import { ProjectDirectoryPickerDialog } from "./project-directory-picker-dialog.js";
import { useRemoteFiles } from "../access-context.js";
import type { ComponentProps } from "react";

interface Props {
  client: NewProjectClient & ComponentProps<typeof ProjectDirectoryPickerDialog>["client"];
  onAdd: (paths: readonly string[]) => Promise<boolean>;
  onClose: () => void;
}

export function ProjectCreateDialog({ client, onAdd, onClose }: Props) {
  const { t } = useTranslation("workbench");
  const server = useServerScope();
  const hostLabel =
    useRemoteFiles() && typeof location !== "undefined"
      ? t("newProject.host", { host: server?.name ?? location.host })
      : t("newProject.localHost");
  return (
    <NewProjectDialog
      client={client}
      labels={{
        title: t("newProject.title"),
        parent: t("newProject.parent"),
        name: t("newProject.name"),
        path: t("newProject.path"),
        choose: t("newProject.choose"),
        cancel: t("newProject.cancel"),
        close: t("actions.close"),
        create: t("newProject.create"),
        creating: t("newProject.creating"),
        invalidName: t("newProject.invalidName"),
        loadError: t("newProject.loadError"),
        createError: t("newProject.createError"),
        addError: t("newProject.addError"),
        existsDirectory: t("newProject.existsDirectory"),
        existsFile: t("newProject.existsFile"),
        addExisting: t("newProject.addExisting"),
        retryAdd: t("newProject.retryAdd"),
        retry: t("newProject.retry"),
        loading: t("newProject.loading"),
      }}
      createRequestId={createUuid}
      hostLabel={hostLabel}
      validateName={isValidProjectDirectoryName}
      onAdd={onAdd}
      onClose={onClose}
      renderDirectoryPicker={({ initialPath, onSelect, onCancel }) => (
        <ProjectDirectoryPickerDialog
          client={client}
          initialPath={initialPath}
          mode="parent"
          hostLabel={hostLabel}
          isAdding={false}
          onAdd={(paths) => {
            if (paths[0]) onSelect(paths[0]);
          }}
          onClose={onCancel}
        />
      )}
    />
  );
}
