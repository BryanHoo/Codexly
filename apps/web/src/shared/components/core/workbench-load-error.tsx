import type { WorkbenchLoadFailure } from "@codexly/frontend-core/workbench-load-failure";
import { WorkbenchLoadError as SharedWorkbenchLoadError } from "@codexly/ui/core/workbench-load-error";

import { useTranslation } from "../../../i18n/i18n.js";

export function WorkbenchLoadError({
  failure,
  onRetry,
}: Readonly<{ failure: WorkbenchLoadFailure; onRetry: () => void }>) {
  const { t } = useTranslation("common");
  return (
    <SharedWorkbenchLoadError
      description={t(`errors.workbenchLoad.${failure}.description`)}
      onRetry={onRetry}
      retryLabel={t("actions.retry")}
      title={t(`errors.workbenchLoad.${failure}.title`)}
    />
  );
}
