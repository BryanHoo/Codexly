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
import type { AgentFileChange } from "./file-change.js";

configureDiffLanguages(projectLanguageByExtension, projectLanguageByFileName);

export default function PatchDiffViewer({
  change,
  inline,
}: Readonly<{ change: AgentFileChange; inline?: boolean }>) {
  const { t, i18n } = useTranslation("workbench");
  return (
    <>
      {change.truncated ? (
        <p
          className="sticky left-0 top-0 z-10 border-b border-separator bg-warning px-3 py-2 text-caption text-warning-foreground"
          role="status"
        >
          {i18n.t("gitHistory.diffTruncated", { ns: "conversation" })}
        </p>
      ) : null}
      {change.readPage ? (
        <GitDiffPages read={change.readPage} path={change.path} language={i18n.language} />
      ) : null}
      <SharedPatchDiffViewer
        unavailableLabel={t("diff.previewUnavailable")}
        emptyLabel={t("diff.noTextChanges")}
        path={change.path}
        kind={change.kind}
        patch={change.diff}
        inlineLimitLabel={inline ? t("diff.inlineLimit") : undefined}
        staged={
          change.stagedDiff === undefined
            ? undefined
            : {
                patch: change.stagedDiff,
                stagedLabel: t("commit.staged"),
                unstagedLabel: t("commit.unstaged"),
              }
        }
      />
    </>
  );
}
