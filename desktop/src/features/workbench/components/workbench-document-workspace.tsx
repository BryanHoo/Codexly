import { openDocumentLink } from "@codexly/ui/core/workbench-inspector-documents";
import { useRouter } from "@tanstack/react-router";
import { useDocumentWorkspaceNavigation } from "@codexly/ui/core/document-workspace-navigation";
import { describeWorkbenchDocument } from "@codexly/frontend-core/document-presentation";
import { DocumentWorkspace } from "@codexly/ui/core/document-workspace";
import type { ReactNode } from "react";
import { useTranslation } from "../../../i18n/i18n.js";
import { WorkbenchInspectorDocument } from "./workbench-inspector-document.js";
import type { useWorkbenchShellController } from "./workbench-shell-controller.js";

export function WorkbenchDocumentWorkspace({ children, context, projectId, enabled }: Readonly<{
  children: ReactNode;
  context: ReturnType<typeof useWorkbenchShellController>;
  projectId: string;
  enabled: boolean;
}>) {
  const { t, i18n } = useTranslation("workbench");
  const router = useRouter({ warn: false });
  useDocumentWorkspaceNavigation(context.documentWorkspace, router.history, projectId);
  return <DocumentWorkspace workspace={context.documentWorkspace} locale={i18n.language} enabled={enabled}
    describe={(document) => describeWorkbenchDocument(document, t("diff.reviewTitle"))}
    renderDocument={(document) => <WorkbenchInspectorDocument
      client={context.client} document={document} projectId={projectId}
      loadDiff={context.loadProjectFileDiff}
      onClose={() => { void context.removeInspectorDocument(document.id); }} onOpenDiff={context.openFileDiff}
      onOpenProjectFile={(path) => { openDocumentLink(context.openInspectorDocument, document, path); }}
    />}>
    {children}
  </DocumentWorkspace>;
}
