import type { TextEditorNavigation } from "@codexly/frontend-core/text-editor-navigation";
import {
  ProjectSourcePanel as SourcePanel,
  type ProjectSourcePanelProps,
} from "@codexly/workbench/views/project-source-panel";
import { useRouter } from "@tanstack/react-router";
import { LazyMessageResponse } from "../../../shared/components/agent/lazy-message-response.js";
import { appPreferenceStorage } from "../../../platform/tauri/app-storage.js";
import { registerTextEditorCloseGuard } from "../../../platform/tauri/text-editor-close-guard.js";
import { notifyActionError } from "@codexly/workbench/action-notifications";

export function ProjectSourcePanel(props: ProjectSourcePanelProps) {
  const router = useRouter({ warn: false }) as { history: TextEditorNavigation } | undefined;
  return (
    <SourcePanel
      {...props}
      history={router?.history}
      renderMarkdown={(content) => (
        <LazyMessageResponse className="mx-auto max-w-4xl">{content}</LazyMessageResponse>
      )}
      isLanAccess={false}
      storage={appPreferenceStorage}
      registerCloseGuard={registerTextEditorCloseGuard}
      nativeOpenPdf={() => {
        // 私有资源地址只能在 WebView 内解析，外部打开通过宿主重新校验任务权限。
        void props.client
          .openProject(props.projectId, props.rootPath, {
            appId: "system-default",
            path: props.reference.path,
            ...(props.taskId === undefined ? {} : { taskId: props.taskId }),
          })
          .catch(notifyActionError);
      }}
    />
  );
}
