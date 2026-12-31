import { useRouter } from "@tanstack/react-router";
import { useDocumentWorkspaceNavigation } from "@codexly/ui/core/document-workspace-navigation";
import { describeWorkbenchDocument } from "@codexly/frontend-core/document-presentation";
import { DocumentWorkspace } from "@codexly/ui/core/document-workspace";
import type { ReactNode } from "react";
import { useTranslation } from "../../../i18n/i18n.js";
import { WorkbenchInspectorDocument } from "./workbench-inspector-document.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

export function WorkbenchDocumentWorkspace({
  children,
  context: {
    client,
    documentWorkspace,
    selectedRootPath,
    removeInspectorDocument,
    openFileDiff,
    openProjectFile,
  },
  projectId,
  taskId,
  enabled,
}: Readonly<{
  children: ReactNode;
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  taskId?: string | undefined;
  enabled: boolean;
}>) {
  const { t, i18n } = useTranslation("workbench");
  const router = useRouter({ warn: false });
  useDocumentWorkspaceNavigation(documentWorkspace, router.history, projectId);
  return (
    <DocumentWorkspace
      workspace={documentWorkspace}
      locale={i18n.language}
      enabled={enabled}
      describe={(document) => describeWorkbenchDocument(document, t("diff.reviewTitle"))}
      renderDocument={(document) => (
        <WorkbenchInspectorDocument
          client={client}
          document={document}
          projectId={projectId}
          taskId={taskId}
          rootPath={selectedRootPath}
          onClose={() => {
            void removeInspectorDocument(document.id);
          }}
          onOpenDiff={openFileDiff}
          onOpenProjectFile={openProjectFile}
        />
      )}
    >
      {children}
    </DocumentWorkspace>
  );
}
