import { useMemo, useSyncExternalStore } from "react";

export type FileNavigationViewMode = "list" | "tree";
export type FileNavigationViewScope = "changes" | "review";

function preferenceKey(scope: FileNavigationViewScope) {
  return "codeagent:workbench:file-navigation-view:" + scope + ":v1";
}

export type FileNavigationViewStorage = Readonly<{
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}>;

type FileNavigationViewPreference = Readonly<{
  mode: FileNavigationViewMode;
  version: 1;
}>;

export function readFileNavigationViewPreference(
  scope: FileNavigationViewScope,
  storage: Pick<FileNavigationViewStorage, "getItem"> | undefined,
): FileNavigationViewMode {
  if (storage === undefined) return "tree";

  try {
    const key = preferenceKey(scope);
    const value: unknown = JSON.parse(
      storage.getItem(key) ?? storage.getItem(key.replace("codeagent:", "codexly:")) ?? "null",
    );
    return isFileNavigationViewPreference(value) ? value.mode : "tree";
  } catch {
    return "tree";
  }
}

export function writeFileNavigationViewPreference(
  scope: FileNavigationViewScope,
  mode: FileNavigationViewMode,
  storage: Pick<FileNavigationViewStorage, "setItem"> | undefined,
): void {
  if (storage === undefined) return;

  const preference: FileNavigationViewPreference = { mode, version: 1 };
  try {
    storage.setItem(preferenceKey(scope), JSON.stringify(preference));
  } catch {
    // 配额不足或隐私模式禁止写入时，不阻断当前页面切换。
  }
}

// 同一窗口的所有审阅页共用偏好。按存储实例隔离，受限浏览器无法写盘时也能切换视图。
function createView(
  scope: FileNavigationViewScope,
  storage: FileNavigationViewStorage | undefined,
) {
  let mode = readFileNavigationViewPreference(scope, storage);
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => mode,
    update: (next: FileNavigationViewMode) => {
      if (next === mode) return;
      mode = next;
      writeFileNavigationViewPreference(scope, next, storage);
      for (const notify of listeners) notify();
    },
  };
}
const views = new WeakMap<
  FileNavigationViewStorage,
  Partial<Record<FileNavigationViewScope, ReturnType<typeof createView>>>
>();

export function useFileNavigationViewPreference(
  scope: FileNavigationViewScope,
  storage?: FileNavigationViewStorage,
) {
  const view = useMemo(() => {
    if (!storage) return createView(scope, storage);
    const current = views.get(storage) ?? {};
    views.set(storage, current);
    return (current[scope] ??= createView(scope, storage));
  }, [scope, storage]);
  return [
    useSyncExternalStore(view.subscribe, view.read, () => "tree" as const),
    view.update,
  ] as const;
}

function isFileNavigationViewPreference(value: unknown): value is FileNavigationViewPreference {
  if (typeof value !== "object" || value === null) return false;

  const candidate = value as Partial<FileNavigationViewPreference>;
  return candidate.version === 1 && (candidate.mode === "tree" || candidate.mode === "list");
}
