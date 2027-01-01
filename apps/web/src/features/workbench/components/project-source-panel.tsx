import type { TextEditorNavigation } from "@codexly/frontend-core/text-editor-navigation";
import {
  ProjectSourcePanel as SourcePanel,
  type ProjectSourcePanelProps,
} from "@codexly/workbench/views/project-source-panel";
import { useRouter } from "@tanstack/react-router";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { useIsLanAccess } from "../../access/access-context.js";
import { getSafeLocalStorage } from "../../../shared/lib/browser-storage.js";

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
      storage={getSafeLocalStorage()}
    />
  );
}
