type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const unavailableStorage: PreferenceStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

type DeviceStorage = PreferenceStorage & {
  persistItem(key: string, value: string): Promise<void>;
};
let deviceStorage: DeviceStorage | undefined;

// 这里只保存设备偏好。桌面在首次挂载前注入 Daemon 偏好镜像，浏览器保留当前来源私有的偏好。
export function configureDevicePreferences(storage: DeviceStorage): void {
  deviceStorage = storage;
}

export function getDevicePreferenceStorage(): PreferenceStorage {
  if (deviceStorage) return deviceStorage;
  try {
    // 属性 getter 本身也可能抛出 SecurityError，必须在保护范围内获取。
    return typeof window === "undefined" ? unavailableStorage : window.localStorage;
  } catch {
    // 无法持久化时按缺省偏好读取，交互状态仍由各功能在当前页面维护。
    return unavailableStorage;
  }
}

// 本机沿用既有键。来自不同服务器的同名项目、临时对话和待办不共享设备草稿。
export function getServerPreferenceStorage(connectionId?: string): PreferenceStorage {
  const storage = getDevicePreferenceStorage();
  if (!connectionId) return storage;
  const prefix = `codexly:server:${connectionId}:`;
  return {
    getItem: (key) => storage.getItem(prefix + key),
    setItem: (key, value) => {
      storage.setItem(prefix + key, value);
    },
    removeItem: (key) => {
      storage.removeItem(prefix + key);
    },
  };
}

// 产品名称与手动关闭记录需要写入回执。存储关闭或队列拒绝时将错误交给调用方，保留重试入口。
export async function persistDevicePreference(key: string, value: string): Promise<void> {
  if (deviceStorage) return deviceStorage.persistItem(key, value);
  window.localStorage.setItem(key, value);
}
