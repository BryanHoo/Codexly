import { useEffect, useRef, useState } from "react";
import { createSettingsDraftPersistence } from "@codexly/frontend-core/settings-autosave";
import { useSettingsAutosave } from "@codexly/ui/core/use-settings-autosave";
import { v4 as createUuid } from "uuid";

export function useGlobalSettingsDraft<T>(
  settings: T | undefined,
  onSave: (next: T, baseline: T, key: string) => Promise<void>,
) {
  const [draft, setDraft] = useState(settings);
  const draftRef = useRef(draft);
  const applied = useRef(settings);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const [persistence] = useState(() => {
    const state = createSettingsDraftPersistence<T>(
      (next, baseline, key) => saveRef.current(next, baseline, key),
      createUuid,
    );
    // 子组件可能在父 effect 前归一化缺省引擎，首次渲染就需要保存基线。
    if (settings !== undefined) state.reset(settings);
    return state;
  });
  const { queue, status } = useSettingsAutosave<T>((next) => persistence.save(next), settings);
  useEffect(() => {
    // 本地草稿清空后再接收最新快照。仅在实际接收时换基线，避免把其他端的字段当成本地改动。
    if (settings === undefined || applied.current === settings || !queue.reset(settings)) return;
    persistence.reset(settings);
    applied.current = draftRef.current = settings;
    setDraft(settings);
  }, [settings, queue, persistence, status, draft]);
  const update = (change: (current: T) => T, debounce = false) => {
    if (draftRef.current === undefined) return;
    const next = change(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    if (debounce) queue.schedule(next);
    else queue.save(next);
  };
  return { draft, update, queue, saveStatus: status };
}
