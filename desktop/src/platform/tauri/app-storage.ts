import type { CustomBackgroundImage } from "@codexly/workbench/workbench-background-preference";
import { daemonFetch } from "./daemon-transport.js";
import { invoke as tauriInvoke } from "./native-invoke.js";

// WebView 仅保留同步内存镜像，持久化和原生壁纸由后台管理。

const CODEAGENT_KEY_PREFIXES = ["codeagent.", "codeagent:"] as const;
const LEGACY_BACKGROUND_DATABASE = "codeagent-workbench";
const LEGACY_BACKGROUND_STORE = "background-images";
const LEGACY_READ_TIMEOUT_MS = 5_000;

type AppStorageInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

type LegacyStorage = Readonly<{
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  length: number;
  removeItem: (key: string) => void;
}>;

type NativeCustomBackgroundMetadata = Omit<CustomBackgroundImage, "blob" | "assetUrl">;

type InitializeAppStorageOptions = Readonly<{
  invoke?: AppStorageInvoke;
  localStorage?: LegacyStorage;
  readLegacyBackgrounds?: () => Promise<readonly unknown[]>;
}>;

const values = new Map<string, string>();
let nativeInvoke: AppStorageInvoke = tauriInvoke;
let initialized = false;

function isCodeAgentKey(key: string): boolean {
  return CODEAGENT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function getLegacyStorage(): LegacyStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function collectLegacyPreferences(storage: LegacyStorage | undefined): Record<string, string> {
  const preferences: Record<string, string> = {};
  if (storage === undefined) return preferences;
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key === null || !isCodeAgentKey(key)) continue;
    const value = storage.getItem(key);
    if (value !== null) preferences[key] = value;
  }
  return preferences;
}

async function readLegacyBackgrounds(): Promise<readonly unknown[]> {
  if (typeof window === "undefined" || window.indexedDB === undefined) return [];
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(LEGACY_BACKGROUND_DATABASE);
    request.onerror = () => reject(request.error ?? new Error("Unable to read legacy backgrounds"));
    request.onblocked = () => reject(new Error("Legacy background storage is blocked"));
    request.onsuccess = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(LEGACY_BACKGROUND_STORE)) {
        database.close();
        resolve([]);
        return;
      }
      const transaction = database.transaction(LEGACY_BACKGROUND_STORE, "readonly");
      const readRequest = transaction.objectStore(LEGACY_BACKGROUND_STORE).getAll();
      readRequest.onerror = () =>
        reject(readRequest.error ?? new Error("Unable to read legacy backgrounds"));
      transaction.oncomplete = () => {
        database.close();
        resolve(readRequest.result);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error ?? new Error("Legacy background migration was aborted"));
      };
    };
  });
}

function isLegacyBackground(
  value: unknown,
): value is Readonly<{ blob: Blob; createdAt: number; id: string; name: string }> {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<{ blob: Blob; createdAt: number; id: string; name: string }>;
  return (
    candidate.blob instanceof Blob &&
    typeof candidate.createdAt === "number" &&
    typeof candidate.id === "string" &&
    typeof candidate.name === "string"
  );
}

function clearLegacyStorage(storage: LegacyStorage | undefined, keys: readonly string[]): void {
  if (storage !== undefined) {
    for (const key of keys) storage.removeItem(key);
  }
  if (typeof window !== "undefined" && window.indexedDB !== undefined) {
    window.indexedDB.deleteDatabase(LEGACY_BACKGROUND_DATABASE);
  }
}

function submitPreferenceUpdate(key: string, value: string | null): void {
  if (!initialized) return;
  // Rust actor 负责合并、限流、重试和原子落盘，WebView 只发送最新变化。
  void nativeInvoke("update_app_preferences", { updates: { [key]: value } }).catch(() => undefined);
}

// 共享视图统一使用 codexly 键。旧版桌面偏好与服务端白名单仍使用 codeagent，避免复制或改写历史文件。
function desktopPreferenceKey(key: string): string {
  return key.replace(/^codexly(?=[:.])/u, "codeagent");
}

export const appPreferenceStorage = {
  persistItem: persistAppPreference,
  getItem(key: string): string | null {
    return values.get(desktopPreferenceKey(key)) ?? null;
  },
  removeItem(key: string): void {
    const storedKey = desktopPreferenceKey(key);
    values.delete(storedKey);
    submitPreferenceUpdate(storedKey, null);
  },
  setItem(key: string, value: string): void {
    const storedKey = desktopPreferenceKey(key);
    values.set(storedKey, value);
    submitPreferenceUpdate(storedKey, value);
  },
};

export async function persistAppPreference(key: string, value: string): Promise<void> {
  // 等待原生写入队列接受更新；正常退出时同一队列会先完成落盘。
  if (!initialized) throw new Error("App storage is unavailable");
  const storedKey = desktopPreferenceKey(key);
  await nativeInvoke("update_app_preferences", { updates: { [storedKey]: value } });
  values.set(storedKey, value);
}

export async function initializeAppStorage(
  options: InitializeAppStorageOptions = {},
): Promise<void> {
  if (initialized) return;
  nativeInvoke = options.invoke ?? tauriInvoke;
  // 原生文件存在（包括空偏好）即已迁移，不再打开旧数据库或传输图片。
  let stored = await nativeInvoke("initialize_app_storage") as Record<string, string> | null;
  let legacyStorage: LegacyStorage | undefined;
  let legacyPreferences: Record<string, string> | undefined;
  if (stored === null) {
    legacyStorage = options.localStorage ?? getLegacyStorage();
    legacyPreferences = collectLegacyPreferences(legacyStorage);
    // 只给旧库读取设置时限；超时后沿用启动降级路径，迟到结果不得写入或清理旧数据。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const legacyBackgrounds = await Promise.race([
      (options.readLegacyBackgrounds ?? readLegacyBackgrounds)(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Legacy background read timed out")), LEGACY_READ_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    const valid = legacyBackgrounds.filter(isLegacyBackground);
    const imported = await sendBackgrounds("preferences", legacyPreferences, valid);
    // 确认迁移后再让原生层应用名称和菜单。并发初始化或无法识别的旧记录必须保留原件。
    stored = await nativeInvoke("initialize_app_storage") as Record<string, string> | null;
    if (stored === null) throw new Error("App storage migration failed");
    if (imported !== true || valid.length !== legacyBackgrounds.length) legacyPreferences = undefined;
  }
  values.clear();
  Object.entries(stored).forEach(([key, value]) => values.set(key, value));
  initialized = true;
  if (legacyPreferences !== undefined) clearLegacyStorage(legacyStorage, Object.keys(legacyPreferences));
}

async function sendBackgrounds(
  field: "preferences" | "deletedIds",
  values: Record<string,string> | readonly string[],
  images: readonly CustomBackgroundImage[],
): Promise<unknown> {
  const form = new FormData();
  form.set(field, JSON.stringify(values));
  for (const {id, createdAt, name, blob} of images) {
    if (!blob) throw new Error("Custom background content is unavailable");
    form.append("metadata", JSON.stringify({ id, createdAt, name, mediaType: blob.type }));
    form.append("image", blob, id);
  }
  const path = field === "preferences" ? "preferences" : "backgrounds";
  const response = await daemonFetch(`http://localhost/v1/system/${path}`, { method: "POST", body: form });
  if (!response.ok) throw new Error("Unable to save custom backgrounds");
  return response.json();
}

export async function listNativeCustomBackgrounds(): Promise<readonly NativeCustomBackgroundMetadata[]> {
  const response = await daemonFetch("http://localhost/v1/system/backgrounds");
  if (!response.ok) throw new Error("Unable to read custom backgrounds");
  return response.json() as Promise<NativeCustomBackgroundMetadata[]>;
}

export async function updateNativeCustomBackgrounds(
  deletedIds: readonly string[],
  images: readonly CustomBackgroundImage[],
): Promise<void> {
  await sendBackgrounds("deletedIds", deletedIds, images);
}

export function resetAppStorageForTest(): void {
  values.clear();
  nativeInvoke = tauriInvoke;
  initialized = false;
}
