import { useProjectRouteId } from "@codexly/ui/core/server-scope";
import {
  type useWorkbenchDocuments,
  openDocumentLink,
} from "@codexly/ui/core/workbench-inspector-documents";
import type { TextEditorNavigation } from "@codexly/frontend-core/text-editor-navigation";
import { useRouter } from "@tanstack/react-router";
import { useDocumentWorkspaceNavigation } from "@codexly/ui/core/document-workspace-navigation";
import { describeWorkbenchDocument } from "@codexly/frontend-core/document-presentation";
import { DocumentWorkspace } from "@codexly/ui/core/document-workspace";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  type WorkbenchInspectorDocumentProps,
  WorkbenchInspectorDocument,
} from "./workbench-inspector-document.js";

export function WorkbenchDocumentWorkspace({
  children,
  context: {
    client,
    documentWorkspace,
    removeInspectorDocument,
    openFileDiff,
    openInspectorDocument,
  },
  projectId,
  enabled,
}: Readonly<{
  children: ReactNode;
  context: ReturnType<typeof useWorkbenchDocuments> &
    Pick<WorkbenchInspectorDocumentProps, "client">;
  projectId: string;
  enabled: boolean;
}>) {
  const { t, i18n } = useTranslation("workbench");
  const router = useRouter({ warn: false }) as { history: TextEditorNavigation } | undefined;
  useDocumentWorkspaceNavigation(documentWorkspace, router?.history, useProjectRouteId(projectId));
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
          onClose={() => {
            void removeInspectorDocument(document.id);
          }}
          onOpenDiff={openFileDiff}
          onOpenProjectFile={(path) => {
            openDocumentLink(openInspectorDocument, document, path);
          }}
        />
      )}
    >
      {children}
    </DocumentWorkspace>
  );
}
