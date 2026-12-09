import { SettingsCard } from "@codexly/ui/core/settings-group";
import type { AgentModel } from "@/protocol/index.js";
import {
  Bookmark,
  Bot,
  GitBranch,
  ChevronDown,
  Info,
  FileText,
  PawPrint,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, type SelectHTMLAttributes } from "react";

import { useTranslation } from "../../../i18n/i18n.js";
import { PromptInputSelect } from "../../../shared/components/agent/prompt-input.js";
import { Checkbox } from "../../../shared/components/core/checkbox.js";

import type { SettingsSectionId as SharedSettingsSectionId } from "@codexly/frontend-core/settings-navigation";
export type SettingsSectionId = Exclude<SharedSettingsSectionId, "access">;

export const settingsSections: readonly Readonly<{
  icon: LucideIcon;
  id: SettingsSectionId;
}>[] = [
  { icon: Settings, id: "appearance" },
  { icon: Bookmark, id: "prompts" },
  { icon: PawPrint, id: "pets" },
  { icon: GitBranch, id: "git" },
  { icon: Bot, id: "acp" },
  { icon: FileText, id: "global-instructions" },
  { icon: Info, id: "about" },
];

export function SettingsPanel({
  activeSection,
  children,
  id,
  title,
}: Readonly<{
  activeSection: SettingsSectionId;
  children: ReactNode;
  id: SettingsSectionId;
  title: string;
}>) {
  if (activeSection !== id) return null;
  return (
    <section id={`settings-panel-${id}`}>
      <h1 className="mb-6 text-xl font-semibold">{title}</h1>
      <SettingsCard>{children}</SettingsCard>
    </section>
  );
}

export { SettingsGroup } from "@codexly/ui/core/settings-group";

export function SettingsField({
  alignStart = false,
  children,
  description,
  expandControl = false,
  label,
  wideControl = false,
}: Readonly<{
  alignStart?: boolean;
  children: ReactNode;
  description?: string;
  expandControl?: boolean;
  label: string;
  wideControl?: boolean;
}>) {
  // 默认配置的下拉框共用宽列，字段说明只影响文字区高度；窄屏上下排列。
  const columns = expandControl
    ? "grid-cols-[auto_minmax(0,1fr)]"
    : wideControl || description === undefined
      ? "sm:grid-cols-[minmax(9rem,1fr)_minmax(0,22rem)]"
      : "grid-cols-[minmax(0,1fr)_minmax(10rem,16rem)]";
  return (
    <div
      className={`settings-field-row grid min-h-14 ${columns} gap-4 py-3 ${alignStart ? "items-start" : "items-center"}`}
    >
      <div className={`min-w-0 ${alignStart ? "pt-2" : ""}`}>
        <span className="block text-body-small font-medium text-foreground">{label}</span>
        {description === undefined ? null : (
          <p className="mt-0.5 text-label leading-relaxed text-muted-foreground">{description}</p>
        )}
      </div>
      <div className="flex min-w-0 justify-end">{children}</div>
    </div>
  );
}

export function FastModeSettingsField({
  disabled = false,
  enabled,
  onChange,
}: Readonly<{ disabled?: boolean; enabled: boolean; onChange: (enabled: boolean) => void }>) {
  const { t } = useTranslation("settings");
  const label = t("fields.fastMode");
  return (
    <SettingsField label={label}>
      <Checkbox
        aria-label={label}
        checked={enabled}
        disabled={disabled}
        onCheckedChange={(checked) => {
          onChange(checked === true);
        }}
      />
    </SettingsField>
  );
}

export function ModelSelect({
  ariaLabel,
  disabled = false,
  models,
  onChange,
  value,
}: Readonly<{
  ariaLabel: string;
  disabled?: boolean;
  models: readonly AgentModel[];
  onChange: (modelId: string) => void;
  value: string;
}>) {
  return (
    <SettingsSelect
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={(event) => {
        onChange(event.currentTarget.value);
      }}
      value={value}
    >
      {models.map((model) => (
        <option key={model.id} value={model.id}>
          {model.displayName}
        </option>
      ))}
    </SettingsSelect>
  );
}

export function ReasoningSelect({
  ariaLabel,
  disabled,
  model,
  onChange,
  value,
}: Readonly<{
  ariaLabel: string;
  disabled: boolean;
  model: AgentModel | undefined;
  onChange: (effort: string) => void;
  value: string;
}>) {
  const { t } = useTranslation("settings");
  return (
    <SettingsSelect
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={(event) => {
        onChange(event.currentTarget.value);
      }}
      value={value}
    >
      {model?.supportedReasoningEfforts.map((effort) => (
        <option key={effort.id} value={effort.id}>
          {t(`effort.${effort.id}`, { defaultValue: effort.id })}
        </option>
      ))}
    </SettingsSelect>
  );
}

export function SettingsSelect({ wide, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { wide?: boolean }) {
  return (
    <div className={`relative max-w-full ${wide ? "w-64" : "w-40"}`}>
      <PromptInputSelect
        className="h-8 w-full max-w-none cursor-pointer !border !border-separator-strong !bg-panel px-2.5 pr-8 text-body-small text-foreground shadow-sm transition-colors hover:!bg-control-hover focus-visible:!border-brand focus-visible:shadow-focus"
        {...props}
      />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}
