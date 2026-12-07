export const DEFAULT_PRODUCT_NAME = "CodeAgent";

type ProductNameStorage = Pick<Storage, "getItem"> & {
  setItem: (key: string, value: string) => void | Promise<void>;
};

export function normalizeProductName(value: string): string {
  return value.trim() || DEFAULT_PRODUCT_NAME;
}

export function createProductNamePreference(storage: ProductNameStorage, key: string) {
  let name: string | undefined;
  const listeners = new Set<() => void>();

  function getSnapshot(): string {
    // 首次读取发生在平台偏好初始化后，后续渲染直接使用内存快照。
    if (name === undefined) {
      try {
        name = normalizeProductName(storage.getItem(key) ?? "");
      } catch {
        name = DEFAULT_PRODUCT_NAME;
      }
    }
    return name;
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
      const next = normalizeProductName(value);
      if (next === getSnapshot()) return next;
      // 等待平台接收保存，失败由设置页保留草稿并提供重试。
      await storage.setItem(key, next);
      name = next;
      listeners.forEach((listener) => {
        listener();
      });
      return next;
    },
  };
}

export type ProductNamePreference = ReturnType<typeof createProductNamePreference>;
