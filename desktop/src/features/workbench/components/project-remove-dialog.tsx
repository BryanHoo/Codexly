import { ProjectRemovalDialog } from "@codexly/ui/core/project-removal-dialog";
import type { Project } from "@/protocol/index.js";

import { useTranslation } from "../../../i18n/i18n.js";

type ProjectRemoveDialogProps = Readonly<{
  isPending: boolean;
  onClose: () => void;
  onRemove: (permanent: boolean) => void;
  project: Project;
}>;

export function ProjectRemoveDialog({
  isPending,
  onClose,
  onRemove,
  project,
}: ProjectRemoveDialogProps) {
  const { t } = useTranslation("workbench");

  return (
    <ProjectRemovalDialog
      isPending={isPending}
      onClose={onClose}
      onRemove={onRemove}
      closeLabel={t("actions.close")}
      cancelLabel={t("actions.cancel")}
      removeLabel={t("projectDialog.remove")}
      removeDescription={t("projectDialog.removeDescription", { name: project.name })}
      deleteLabel={t("projectDialog.delete")}
      deleteDescription={t("projectDialog.deleteDescription", { name: project.name })}
    />
  );
}
