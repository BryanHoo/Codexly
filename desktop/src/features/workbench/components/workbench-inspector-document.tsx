import { lazy } from "react";
import {
  WorkbenchInspectorDocument as InspectorDocumentView,
  type WorkbenchInspectorDocumentProps,
} from "@codexly/workbench/views/workbench-inspector-document";
import { appPreferenceStorage } from "../../../platform/tauri/app-storage.js";

const SourcePanel = lazy(async () => {
  const module = await import("./project-source-panel.js");
  return { default: module.ProjectSourcePanel };
});
export function WorkbenchInspectorDocument(props: WorkbenchInspectorDocumentProps) {
  return (
    <InspectorDocumentView {...props} SourcePanel={SourcePanel} storage={appPreferenceStorage} />
  );
}
