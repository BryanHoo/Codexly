import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppUpdateInstallProgress } from "@codexly/protocol";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import {
  appInfoQueryOptions,
  appInfoQueryKey,
  appUpdateProgressQueryOptions,
  calculateUpdatePercentage,
  refreshAppInfo,
  type NativeUpdater,
} from "../app-update-query-options.js";
import type { CodexlyAppUpdateClient } from "../project-query-contracts.js";
import type { SidebarUpdate } from "./project-sidebar-actions.js";

interface Install {
  version: string;
  onProgress?: (progress: AppUpdateInstallProgress) => void;
}

function useAppUpdates(client: CodexlyAppUpdateClient, native: NativeUpdater | undefined) {
  const queryClient = useQueryClient();
  const source = native ?? client;
  const appInfoQuery = useQuery(appInfoQueryOptions(source));
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const refresh = () => {
      if (!disposed) void queryClient.invalidateQueries({ queryKey: appInfoQueryKey });
    };
    void native
      .subscribe(refresh)
      .then((cleanup) => {
        if (disposed) cleanup();
        else {
          unsubscribe = cleanup;
          // 注册完成之前可能已有后台检查结束，补读一次当前安装器状态。
          refresh();
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [native, queryClient]);
  const install = useMutation({
    meta: { actionNotification: false },
    mutationKey: ["app-update", "install"],
    scope: { id: "app-update" },
    mutationFn: async ({ version, onProgress }: Install) => {
      if (native) return native.install(version, onProgress ? { onProgress } : {});
      const response = await client.installAppUpdate(version);
      queryClient.setQueryData(appInfoQueryKey, response);
    },
  });
  const poll = native === undefined && install.isPending;
  const progress = useQuery(appUpdateProgressQueryOptions(client, poll));
  const updateProgress = poll ? progress.data?.progress : undefined;
  const sidebar: SidebarUpdate = {
    isUpdatePending: install.isPending,
    onUpdate: (version, reportProgress) =>
      install.mutateAsync({
        version,
        onProgress: (value) => {
          reportProgress(calculateUpdatePercentage(value));
        },
      }),
    ...(updateProgress ? { updatePercentage: updateProgress.percent } : {}),
  };
  return {
    appInfoQuery,
    checkForUpdates: () => refreshAppInfo(queryClient, source),
    install,
    updateProgress,
    sidebar,
  };
}

const Context = createContext<ReturnType<typeof useAppUpdates> | null>(null);

// 侧栏与设置页共用外层检查、安装锁及进度。分屏窗格不注册监听器，也不订阅下载进度。
export function WorkbenchUpdatesProvider({
  children,
  client,
  native,
}: Readonly<{ children: ReactNode; client: CodexlyAppUpdateClient; native?: NativeUpdater }>) {
  const updates = useAppUpdates(client, native);
  return <Context value={updates}>{children}</Context>;
}
export function useWorkbenchUpdates() {
  const updates = useContext(Context);
  if (!updates) throw new Error("Missing workbench updates provider");
  return updates;
}
