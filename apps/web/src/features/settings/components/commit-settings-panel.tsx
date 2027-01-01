import type { AgentGlobalSettings } from "@codexly/protocol";
import { GenerationPromptsSettings } from "@codexly/ui/core/generation-prompts-settings";
import { getCurrentLanguage } from "@codexly/workbench/i18n";

export function CommitSettingsPanel<
  T extends Pick<
    AgentGlobalSettings,
    "commitMessagePrompt" | "taskTitlePrompt" | "promptOptimizationPrompt"
  >,
>({
  settings,
  onChange,
  onFlush,
  showSwitches,
}: Readonly<{
  settings: T;
  onChange: (update: (current: T) => T, debounce?: boolean) => void;
  onFlush: () => void;
  showSwitches: boolean;
}>) {
  return (
    <GenerationPromptsSettings
      settings={settings}
      language={getCurrentLanguage()}
      showSwitches={showSwitches}
      onChange={(patch, debounce) => {
        onChange((current) => ({ ...current, ...patch }), debounce);
      }}
      onFlush={onFlush}
    />
  );
}
