import { ByteLru, deviceCacheBudget } from "@codexly/frontend-core/byte-lru";
import type { ProjectTextFile } from "@codexly/frontend-core/text-file-editor";
import {
  getTextEditorDraft,
  getTextEditorSessionCapacity,
  retainTextEditorDraft,
  reserveTextEditorSession,
  releaseTextEditorSession,
  TextEditorAutosave,
  type TextEditorSaveResult,
} from "./text-editor-autosave.js";
import {
  textEditorCapacity,
  type DraftReservation,
  type TextEditorCapacity,
} from "./text-editor-capacity.js";

type Callbacks = Readonly<{
  read: (signal: AbortSignal) => Promise<ProjectTextFile>;
  checkRevision: (signal: AbortSignal) => Promise<{ revision: string }>;
  save: ConstructorParameters<typeof TextEditorAutosave>[1];
  onSaved: () => void;
  notify: (result: TextEditorSaveResult | "load-error") => void;
}>;
interface Entry {
  users: number;
  session?: TextEditorAutosave | undefined;
  pending?: Promise<TextEditorAutosave> | undefined;
  unlisten?: (() => void) | undefined;
  reservation?: DraftReservation | undefined;
}

export class TextEditorSessionCache {
  private entries = new Map<string, Entry>();
  private idle: ByteLru<string, TextEditorAutosave>;
  private scope: object;
  private capacity: TextEditorCapacity;
  constructor(
    scope: object,
    maxEntries = deviceCacheBudget(16),
    maxBytes = deviceCacheBudget(64 * 1024 * 1024),
    capacity: TextEditorCapacity = textEditorCapacity,
  ) {
    this.scope = scope;
    this.idle = new ByteLru({
      maxEntries,
      maxBytes,
      getRetainedBytes: (_key, session) => session.retainedBytes,
    });
    this.capacity = capacity;
  }

  acquire(key: string, callbacks: Callbacks) {
    const entry: Entry = this.entries.get(key) ?? { users: 0 };
    const wasActive = entry.users > 0;
    entry.users++;
    this.entries.set(key, entry);
    if (!entry.pending) {
      entry.unlisten?.();
      entry.unlisten = undefined;
      // 读取由同一文件的所有视图共享，短暂切屏不会取消在途请求。
      const signal = new AbortController().signal;
      const draft = getTextEditorDraft(this.scope, key);
      const cached = draft ?? entry.session ?? this.idle.peek(key);
      // 已挂载或未保存的状态直接复用；草稿不能被外部磁盘版本覆盖。
      entry.pending = (async () => {
        // 读取前占位，在途请求、活动编辑和失败草稿共用同一份预留，容量满时回退只读。
        entry.reservation ??=
          (cached && getTextEditorSessionCapacity(cached)) ?? this.capacity.reserve();
        // 容量暂时不足时仍保留原闲置会话，释放其他草稿后重试可以继续撤销。
        this.idle.delete(key);
        let session = cached;
        if (!session || (!wasActive && !session.dirty && !session.saving)) {
          const unchanged =
            session?.revision !== undefined &&
            (await callbacks.checkRevision(signal)).revision === session.revision;
          if (!unchanged) {
            const file = await callbacks.read(signal);
            signal.throwIfAborted();
            // 元数据变化但正文相同时保留撤销和选择，只更新修订标记。
            if (session?.version === file.version) session.revision = file.revision;
            else
              session = new TextEditorAutosave(
                file,
                callbacks.save,
                callbacks.onSaved,
                callbacks.notify,
              );
          }
        }
        if (!session) throw new Error("Missing text editor session");
        signal.throwIfAborted();
        session.setCallbacks(callbacks.save, callbacks.onSaved, callbacks.notify);
        reserveTextEditorSession(session, entry.reservation, () => entry.users > 0);
        entry.session = session;
        return session;
      })()
        .catch((error: unknown) => {
          // 版本检查失败时不展示旧的已保存文本，下一次打开允许重新尝试。
          entry.session = undefined;
          entry.reservation?.release();
          entry.reservation = undefined;
          throw error;
        })
        .finally(() => {
          entry.pending = undefined;
          this.cacheIfIdle(key, entry);
        });
    }
    const ready = entry.pending;
    let released = false;
    return {
      ready,
      release: () => {
        if (released) return;
        released = true;
        entry.users--;
        this.cacheIfIdle(key, entry);
      },
    };
  }

  private cacheIfIdle(key: string, entry: Entry): void {
    if (entry.users || entry.pending) return;
    const { session } = entry;
    if (session && (session.dirty || session.saving)) {
      // 只监听已离开视图的草稿，等保存完成或明确放弃后再转入闲置缓存。
      // 活动文件逐键更新时无需扫描其他文档，也不会挤掉它们的撤销记录。
      if (!entry.unlisten) {
        if (session.dirty && session.retainedBytes > 4 * 1024 * 1024) session.compactDraft();
        retainTextEditorDraft(this.scope, key, session);
        entry.unlisten = session.subscribe(() => {
          this.cacheIfIdle(key, entry);
        });
      }
      return;
    }
    entry.unlisten?.();
    this.entries.delete(key);
    if (session) {
      releaseTextEditorSession(session);
      this.idle.set(key, session);
    }
  }
}

// 客户端身份隔离项目/主机，WeakMap 避免窗口或客户端释放后残留已保存文本。
const caches = new WeakMap<object, TextEditorSessionCache>();
export function getTextEditorSessionCache(scope: object): TextEditorSessionCache {
  let cache = caches.get(scope);
  if (!cache) {
    cache = new TextEditorSessionCache(scope);
    caches.set(scope, cache);
  }
  return cache;
}
