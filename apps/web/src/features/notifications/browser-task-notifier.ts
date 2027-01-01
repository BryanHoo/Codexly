import type { AgentEvent } from "@codexly/protocol";
import { subscribeTaskNotificationsRead } from "@codexly/frontend-core/task-notification-read";

import { i18n } from "@codexly/workbench/i18n";
import { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";
import { NOTIFICATION_PREFERENCE_CHANGED } from "@codexly/frontend-core/notification-preference";

export type BrowserNotificationHandle = Readonly<{
  addClickListener: (listener: () => void) => void;
  addCloseListener?: (listener: () => void) => void;
  close: () => void;
}>;

export type BrowserNotificationApi = Readonly<{
  getPermission: () => NotificationPermission;
  requestPermission: () => Promise<NotificationPermission>;
  show: (title: string, options: NotificationOptions) => BrowserNotificationHandle;
}>;

import type { TaskNotifier } from "@codexly/client/runtime/project-runtime-history";
export type { TaskNotifier };

type BrowserTaskNotifierOptions = Readonly<{
  api?: BrowserNotificationApi | undefined;
  focusPage?: (() => void) | undefined;
  isEnabled?: (() => boolean) | undefined;
  isPageForeground?: (() => boolean) | undefined;
  navigateToTask?: ((projectId: string, taskId: string) => void) | undefined;
  preferenceEvents?: EventTarget;
}>;

function createDefaultNotificationApi(): BrowserNotificationApi | undefined {
  if (typeof globalThis.Notification === "undefined") {
    return undefined;
  }
  const BrowserNotification = globalThis.Notification;
  return {
    getPermission: () => BrowserNotification.permission,
    requestPermission: () => BrowserNotification.requestPermission(),
    show(title, options) {
      const notification = new BrowserNotification(title, options);
      return {
        addClickListener(listener) {
          notification.addEventListener("click", listener, { once: true });
        },
        addCloseListener(listener) {
          notification.addEventListener("close", listener, { once: true });
        },
        close() {
          notification.close();
        },
      };
    },
  };
}

class BrowserTaskNotifier implements TaskNotifier {
  readonly #handles = new Map<string, { handle: BrowserNotificationHandle; requestId?: string }>();
  readonly #disposeListeners: (() => void)[] = [];
  #disposed = false;
  readonly #api: BrowserNotificationApi | undefined;
  readonly #focusPage: () => void;
  readonly #isEnabled: () => boolean;
  readonly #isPageForeground: () => boolean;
  readonly #navigateToTask: (projectId: string, taskId: string) => void;
  #permissionRequest: Promise<void> | undefined;

  public constructor(options: BrowserTaskNotifierOptions) {
    this.#api = options.api;
    this.#focusPage =
      options.focusPage ??
      (() => {
        globalThis.window.focus();
      });
    this.#isEnabled = options.isEnabled ?? (() => true);
    this.#isPageForeground =
      options.isPageForeground ??
      (() => globalThis.document.visibilityState === "visible" && globalThis.document.hasFocus());
    this.#navigateToTask = options.navigateToTask ?? (() => undefined);
    this.#disposeListeners.push(
      subscribeTaskNotificationsRead((tasks) => {
        for (const task of tasks) this.#close(JSON.stringify([task.projectId, task.taskId]));
      }),
    );
    const events = options.preferenceEvents ?? (typeof window === "undefined" ? undefined : window);
    if (events) {
      const changed = () => {
        if (!this.#isEnabled()) this.#closeAll();
      };
      events.addEventListener(NOTIFICATION_PREFERENCE_CHANGED, changed);
      events.addEventListener("storage", changed);
      this.#disposeListeners.push(() => {
        events.removeEventListener(NOTIFICATION_PREFERENCE_CHANGED, changed);
        events.removeEventListener("storage", changed);
      });
    }
  }

  #close(key: string): void {
    const entry = this.#handles.get(key);
    this.#handles.delete(key);
    try {
      entry?.handle.close();
    } catch (error) {
      recordInternalWarning("browser_notification_close_failed", error);
    }
  }

  #closeAll(): void {
    for (const key of this.#handles.keys()) this.#close(key);
  }

  public dispose(): void {
    this.#disposed = true;
    for (const stop of this.#disposeListeners.splice(0)) stop();
    this.#closeAll();
  }

  public notify(projectId: string, event: AgentEvent, taskTitle: string): void {
    const notice = event.notification;
    if (this.#disposed || !notice) return;
    if (!this.#isEnabled()) {
      this.#closeAll();
      return;
    }
    const key = JSON.stringify([projectId, event.taskId]);
    if (notice.kind === "dismiss") {
      this.#close(key);
      return;
    }
    if (notice.kind === "resolved") {
      if (this.#handles.get(key)?.requestId === notice.identity) this.#close(key);
      return;
    }
    if (this.#api?.getPermission() !== "granted" || this.#isPageForeground()) return;
    const tag =
      notice.kind === "waitingAsyncAnswer"
        ? JSON.stringify([
            projectId,
            event.taskId,
            event.sessionId,
            notice.identity,
            "async-question",
          ])
        : "identity" in notice
          ? `${projectId}:${event.taskId}:${notice.identity}:request`
          : `${projectId}:${event.taskId}:${"turnId" in event ? event.turnId : String(event.sequence)}:terminal`;
    try {
      const normalizedTaskTitle = taskTitle.trim() || "Task";
      const notification = this.#api.show(`Codexly · ${normalizedTaskTitle}`, {
        body: i18n.t(`notification.${notice.kind}`, {
          ns: "conversation",
          ...("message" in notice ? { message: notice.message } : {}),
        }),
        data: { projectId, taskId: event.taskId },
        tag,
      });
      this.#close(key);
      // 系统通知按任务替换，常驻页面最多保留 64 条回调资源，不创建轮询或每条通知的定时器。
      if (this.#handles.size >= 64) {
        const oldest = this.#handles.keys().next().value;
        if (oldest !== undefined) this.#close(oldest);
      }
      const entry = {
        handle: notification,
        ...(notice.kind === "waitingInput" || notice.kind === "waitingApproval"
          ? { requestId: notice.identity }
          : {}),
      };
      this.#handles.set(key, entry);
      notification.addCloseListener?.(() => {
        if (this.#handles.get(key) === entry) this.#handles.delete(key);
      });
      notification.addClickListener(() => {
        if (this.#handles.get(key) !== entry) return;
        this.#close(key);
        this.#focusPage();
        this.#navigateToTask(projectId, event.taskId);
      });
    } catch (error) {
      recordInternalWarning("browser_notification_show_failed", error, {
        projectId,
        taskId: event.taskId,
      });
    }
  }

  public requestPermission(): Promise<void> {
    if (this.#disposed || !this.#isEnabled() || this.#api === undefined) {
      return Promise.resolve();
    }
    if (this.#permissionRequest !== undefined) {
      return this.#permissionRequest;
    }
    let browserPermissionRequest: Promise<NotificationPermission>;
    try {
      if (this.#api.getPermission() !== "default") {
        return Promise.resolve();
      }
      browserPermissionRequest = this.#api.requestPermission();
    } catch (error) {
      recordInternalWarning("notification_permission_failed", error);
      return Promise.resolve();
    }
    this.#permissionRequest = browserPermissionRequest
      .then(() => undefined)
      .catch((error: unknown) => {
        recordInternalWarning("notification_permission_failed", error);
      })
      .finally(() => {
        this.#permissionRequest = undefined;
      });
    return this.#permissionRequest;
  }
}

export function createBrowserTaskNotifier(options: BrowserTaskNotifierOptions = {}): TaskNotifier {
  return new BrowserTaskNotifier({
    ...options,
    api: options.api ?? createDefaultNotificationApi(),
  });
}
