import type { TextEditorNavigation } from "@codexly/frontend-core/text-editor-navigation";
import {
  ProjectSourcePanel as SourcePanel,
  type ProjectSourcePanelProps,
} from "@codexly/workbench/views/project-source-panel";
import { useRouter } from "@tanstack/react-router";
import { LazyMessageResponse } from "@codexly/workbench/views/lazy-message-response";
import { useIsLanAccess } from "../../access/access-context.js";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";

export function ProjectSourcePanel(props: ProjectSourcePanelProps) {
  const router = useRouter({ warn: false }) as { history: TextEditorNavigation } | undefined;
  return (
    <SourcePanel
      {...props}
      history={router?.history}
      renderMarkdown={(content) => (
        <LazyMessageResponse className="mx-auto max-w-4xl">{content}</LazyMessageResponse>
      )}
      isLanAccess={useIsLanAccess()}
      storage={getDevicePreferenceStorage()}
    />
  );
}
