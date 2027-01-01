import { ComposerCommandMenu as SharedComposerCommandMenu } from "@codexly/ui/core/composer-command-menu";

import { useTranslation } from "react-i18next";
import { PromptCommandIcon } from "./workbench-composer-toolbar.js";
import type { WorkbenchComposerViewProps } from "../workbench-composer-view-contracts.js";

export function ComposerCommandMenu({ props }: Readonly<{ props: WorkbenchComposerViewProps }>) {
  const { t } = useTranslation("workbench");
  return <SharedComposerCommandMenu CommandIcon={PromptCommandIcon} props={props} t={t} />;
}
