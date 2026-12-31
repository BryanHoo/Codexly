import { GitDiffPages } from "@codexly/ui/core/git-diff-pages";
import { useTranslation } from "../../i18n/i18n.js";
import {
  PatchDiffViewer as SharedPatchDiffViewer,
  configureDiffLanguages,
} from "@codexly/ui/agent/patch-diff-viewer";

import {
  projectLanguageByExtension,
  projectLanguageByFileName,
} from "../../shared/components/agent/code-languages.js";
import { getFileChangeStats,type AgentFileChange } from "./file-change.js";

configureDiffLanguages(projectLanguageByExtension, projectLanguageByFileName);

export default function PatchDiffViewer({ change, inline }: Readonly<{ change: AgentFileChange; inline?: boolean }>) {
  // 桌面端预加载当前语言，避免首次挂载时高亮结果无法重放。
  const { t, i18n } = useTranslation("workbench");
  const stats = getFileChangeStats(change);
  const unavailableLabel = t("diff.previewUnavailable");
  return (
    <>
      {change.readPage ? (
        <GitDiffPages read={change.readPage} path={change.path} language={i18n.language} />
      ) : null}
      <SharedPatchDiffViewer
        unavailableLabel={unavailableLabel}
        emptyLabel={
          stats.additions === 0 && stats.removals === 0
            ? t("diff.noTextChanges")
            : unavailableLabel
        }
        path={change.path}
        kind={change.kind}
        patch={change.diff}
        inlineLimitLabel={inline ? t("diff.inlineLimit") : undefined}
        staged={change.stagedDiff === undefined ? undefined : {
          patch: change.stagedDiff,
          stagedLabel: t("commit.staged"),
          unstagedLabel: t("commit.unstaged"),
        }}
        preloadLanguage
      />
    </>
  );
}
