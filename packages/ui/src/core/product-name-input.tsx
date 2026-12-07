import {
  normalizeProductName,
  type ProductNamePreference,
} from "@codexly/frontend-core/product-name-preference";
import { useState } from "react";
import { Input } from "./input.js";

export function ProductNameInput({
  label,
  preference,
  onSave,
}: Readonly<{
  label: string;
  preference: ProductNamePreference;
  onSave: (name: string) => void;
}>) {
  const [draft, setDraft] = useState(preference.getSnapshot);

  return (
    <Input
      aria-label={label}
      // 与常规设置的下拉框同宽，窄列时允许随可用空间收缩。
      className="h-8 w-40 max-w-full bg-control sm:h-8"
      dir="auto"
      onBlur={(event) => {
        // 失焦只提交规范化后的名称，保存状态由设置页统一反馈。
        const name = normalizeProductName(event.currentTarget.value);
        setDraft(name);
        onSave(name);
      }}
      onChange={(event) => {
        setDraft(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        // 中文输入法确认候选词时保留焦点，普通回车沿用失焦保存。
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      type="text"
      value={draft}
      variant="outline"
    />
  );
}
