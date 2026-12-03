import { Search, X } from "lucide-react";
import { Input } from "./input.js";

/** 定时任务共享搜索框：统一 Web、桌面端与 ACP 工作区的搜索图标、行内清空按钮及 Escape 快捷键重置。 */
export function ScheduledTaskSearchInput({
  clearLabel,
  label,
  onChange,
  value,
}: Readonly<{
  clearLabel: string;
  label: string;
  onChange: (value: string) => void;
  value: string;
}>) {
  return (
    <div className="scheduled-task-search">
      <Search aria-hidden="true" />
      <Input
        aria-label={label}
        onChange={(event) => {
          onChange(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value) {
            event.preventDefault();
            onChange("");
          }
        }}
        placeholder={label}
        type="search"
        value={value}
      />
      {value ? (
        <button
          aria-label={clearLabel}
          className="scheduled-task-search__clear"
          onClick={() => {
            onChange("");
          }}
          type="button"
        >
          <X aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
