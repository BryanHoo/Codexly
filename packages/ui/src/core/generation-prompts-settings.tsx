import { useState } from "react";
import { GitCommitHorizontal, PencilLine, TextCursorInput } from "lucide-react";
import {
  GENERATION_PROMPT_MAX_LENGTH,
  isGenerationEnabled,
  type ApplicationPreferences,
} from "@codexly/protocol/application-preferences";
import { Switch } from "./switch.js";

const features = [
  {
    toggle: "autoTaskTitleEnabled",
    field: "taskTitlePrompt",
    icon: TextCursorInput,
    zh: ["自动生成标题", "根据首条消息为新任务命名。", "任务标题提示词"],
    en: ["Auto-generate titles", "Name new tasks from the first message.", "Task title prompt"],
  },
  {
    toggle: "commitMessageGenerationEnabled",
    field: "commitMessagePrompt",
    icon: GitCommitHorizontal,
    zh: ["生成 Git 提交信息", "根据选中的文件变更生成提交信息。", "Git message 提示词"],
    en: [
      "Generate Git commit messages",
      "Draft a message from the selected changes.",
      "Git commit message prompt",
    ],
  },
  {
    toggle: "promptOptimizationEnabled",
    field: "promptOptimizationPrompt",
    icon: PencilLine,
    zh: ["优化提示词", "在聊天输入框中改写草稿，发送前可继续编辑。", "输入优化提示词"],
    en: [
      "Optimize prompts",
      "Refine a draft in the composer before sending.",
      "Prompt optimization instructions",
    ],
  },
] as const;

type Feature = (typeof features)[number];
type PromptField = Feature["field"];
type Settings = Partial<Pick<ApplicationPreferences, PromptField | Feature["toggle"]>>;

/** 开关和规则共用同一偏好草稿，收起编辑框时保留已保存的内容。 */
export function GenerationPromptsSettings({
  settings,
  language,
  onChange,
  onFlush,
  showSwitches = true,
}: Readonly<{
  settings: Settings;
  language: string;
  onChange: (patch: Settings, debounce?: boolean) => void;
  onFlush: () => void;
  showSwitches?: boolean;
}>) {
  const zh = language.startsWith("zh");
  const [longDrafts, setLongDrafts] = useState<
    Partial<Record<PromptField, { source: string; text: string }>>
  >({});
  const maxLength = GENERATION_PROMPT_MAX_LENGTH;
  // 旧版设置仅显示分组标题，文本框由下方的字段标签独立命名。
  const FeatureLabel = showSwitches ? "label" : "span";
  return (
    <div
      data-slot="generation-prompts-settings"
      className="divide-y divide-separator rounded-surface border border-separator bg-panel"
    >
      {features.map(({ toggle, field, icon: Icon, zh: chinese, en: english }) => {
        const [label, description, promptLabel] = zh ? chinese : english;
        const enabled = !showSwitches || isGenerationEnabled(settings, toggle);
        const source = settings[field] ?? "";
        const draft = longDrafts[field];
        const value = draft?.source === source ? draft.text : source;
        const overLimit = value.length > maxLength;
        return (
          <section key={field} className="space-y-3 px-3 py-3.5 sm:px-4">
            <div className="flex items-center gap-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-control bg-control-hover text-brand">
                <Icon className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <FeatureLabel
                  htmlFor={showSwitches ? toggle : undefined}
                  className="block text-body-small font-semibold"
                >
                  {label}
                </FeatureLabel>
                <p id={`${toggle}-description`} className="text-label text-muted-foreground">
                  {description}
                </p>
              </div>
              {showSwitches ? (
                <Switch
                  id={toggle}
                  checked={enabled}
                  aria-describedby={`${toggle}-description`}
                  onCheckedChange={(checked) => {
                    onChange({ [toggle]: checked });
                  }}
                />
              ) : null}
            </div>
            {enabled ? (
              <div className="space-y-1.5 sm:pl-11">
                <div className="flex items-baseline justify-between gap-2">
                  <label htmlFor={field} className="text-label font-medium text-muted-foreground">
                    {promptLabel}
                  </label>
                  <span
                    id={`${field}-count`}
                    className="shrink-0 text-label tabular-nums text-muted-foreground"
                  >
                    {value.length} / {maxLength}
                  </span>
                </div>
                <textarea
                  id={field}
                  aria-describedby={overLimit ? `${field}-count ${field}-limit` : `${field}-count`}
                  className="block min-h-16 w-full resize-y rounded-control border border-separator-strong bg-panel px-3 py-2 text-body-small leading-5 text-foreground outline-none placeholder:text-muted-foreground focus:border-focus focus:shadow-focus"
                  placeholder={
                    zh
                      ? "留空时使用应用内置提示词。"
                      : "Leave blank to use the app’s built-in prompt."
                  }
                  rows={2}
                  maxLength={maxLength}
                  value={value}
                  onBlur={onFlush}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    // 旧规则可以逐步缩短，达到上限以内才触发自动保存。
                    if (text.length > maxLength) {
                      setLongDrafts((current) => ({ ...current, [field]: { source, text } }));
                      return;
                    }
                    if (draft) {
                      setLongDrafts((current) => ({ ...current, [field]: undefined }));
                    }
                    onChange({ [field]: text }, true);
                  }}
                />
                {overLimit ? (
                  <p id={`${field}-limit`} className="text-label text-muted-foreground">
                    {zh
                      ? `将原有提示词缩短至 ${String(maxLength)} 字符以内即可保存。`
                      : `Shorten the existing prompt to ${String(maxLength)} characters to save.`}
                  </p>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
