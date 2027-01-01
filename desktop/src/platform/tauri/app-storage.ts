import { invoke as tauriInvoke } from "./native-invoke.js";

// WebView 仅保留同步内存镜像，所有持久化统一通过受限 Tauri 命令完成。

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

export type NativeCustomBackground = Readonly<{
  bytes: number[];
  createdAt: number;
  id: string;
  mediaType: string;
  name: string;
}>;

export type NativeCustomBackgroundMetadata = Omit<NativeCustomBackground, "bytes">;

type InitializeAppStorageOptions = Readonly<{
  invoke?: AppStorageInvoke;
  localStorage?: LegacyStorage;
  readLegacyBackgrounds?: () => Promise<readonly NativeCustomBackground[]>;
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

async function readLegacyBackgrounds(): Promise<readonly NativeCustomBackground[]> {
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
      readRequest.onsuccess = () => {
        void Promise.all(
          readRequest.result.map(async (record: unknown) => {
            if (!isLegacyBackground(record)) return null;
            return {
              bytes: Array.from(new Uint8Array(await record.blob.arrayBuffer())),
              createdAt: record.createdAt,
              id: record.id,
              mediaType: record.blob.type,
              name: record.name,
            } satisfies NativeCustomBackground;
          }),
        ).then(
          (backgrounds) => resolve(backgrounds.filter((item) => item !== null)),
          (error: unknown) => reject(error),
        );
      };
      transaction.oncomplete = () => database.close();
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
    stored = await nativeInvoke("initialize_app_storage", {
      legacyBackgrounds,
      legacyPreferences,
    }) as Record<string, string>;
  }
  values.clear();
  Object.entries(stored).forEach(([key, value]) => values.set(key, value));
  initialized = true;
  if (legacyPreferences !== undefined) clearLegacyStorage(legacyStorage, Object.keys(legacyPreferences));
}

export async function listNativeCustomBackgrounds(): Promise<readonly NativeCustomBackgroundMetadata[]> {
  return (await nativeInvoke("list_custom_backgrounds")) as NativeCustomBackgroundMetadata[];
}

export async function readNativeCustomBackground(id: string, mediaType?: string): Promise<Blob> {
  const response = (await nativeInvoke("read_custom_background", { id })) as ArrayBuffer;
  const resolvedMediaType =
    mediaType ?? (await listNativeCustomBackgrounds()).find((image) => image.id === id)?.mediaType;
  if (resolvedMediaType === undefined) throw new Error("Custom background metadata is unavailable");
  return new Blob([response], { type: resolvedMediaType });
}

export async function updateNativeCustomBackgrounds(
  deletedIds: readonly string[],
  images: readonly NativeCustomBackground[],
): Promise<void> {
  await nativeInvoke("update_custom_backgrounds", {
    deletedIds: [...deletedIds],
    images: [...images],
  });
}

export function resetAppStorageForTest(): void {
  values.clear();
  nativeInvoke = tauriInvoke;
  initialized = false;
}
