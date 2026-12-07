export type ProductPreferenceStorage = Pick<Storage, "getItem"> & {
  setItem: (key: string, value: string) => void | Promise<void>;
};

export function createProductPreference(
  storage: ProductPreferenceStorage,
  key: string,
  normalize: (value: string) => string,
) {
  let snapshot: string | undefined;
  const listeners = new Set<() => void>();

  function getSnapshot(): string {
    // 首次读取发生在平台偏好初始化后，后续渲染直接使用内存快照。
    if (snapshot === undefined) {
      try {
        snapshot = normalize(storage.getItem(key) ?? "");
      } catch {
        snapshot = normalize("");
      }
    }
    return snapshot;
  }

  return {
    getSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async set(value: string) {
      const next = normalize(value);
      if (next === getSnapshot()) return next;
      // 等待平台接收保存，失败由设置页保留草稿并提供重试。
      await storage.setItem(key, next);
      snapshot = next;
      listeners.forEach((listener) => {
        listener();
      });
      return next;
    },
  };
}
