import type {
  ProjectGitStatus,
  PushProjectCommitsRequest,
  PushProjectCommitsResponse,
} from "@codexly/protocol";
import type { GitFailureKind } from "./git-recovery.js";

/** 提交前撤销在途检查，结束时只标记元数据过期，由当前快照在写队列空闲后统一读取。 */
export function projectGitRemoteMutationCallbacks(
  projectId: string,
  rootPath: string,
  cache: {
    cancelQueries(filters: { queryKey: readonly unknown[] }): Promise<void>;
    invalidateQueries(filters: {
      queryKey: readonly unknown[];
      refetchType: "none";
    }): Promise<void>;
  },
) {
  const queryKey = ["projects", projectId, rootPath, "git-remote"] as const;
  return {
    onMutate: () => cache.cancelQueries({ queryKey }),
    // 不捕获提交前的分支/快照键；写入期间提前到达的新快照也必须重新检查。
    onSettled: () => cache.invalidateQueries({ queryKey, refetchType: "none" }),
  };
}

/** 显式刷新可解除已重新核对的状态变化；本地检查不代表已修复网络或认证失败。 */
export function shouldClearGitFailureAfterInspect(
  previousKind: GitFailureKind,
  response: PushProjectCommitsResponse,
): boolean {
  return (
    response.pushStatus === "checked" &&
    response.remoteState !== undefined &&
    (previousKind === "state_changed" ||
      (response.remoteState.ahead === 0 && response.remoteState.behind === 0))
  );
}

export const gitPushChinese = {
  push: "推送",
  pushing: "推送中…",
  pushSucceeded: "推送成功",
  pushFailed: "推送失败",
  pushUpstreamMissing: "当前分支未配置上游，请先配置远端跟踪分支",
} as const;

export const gitPushEnglish = {
  push: "Push",
  pushing: "Pushing…",
  pushSucceeded: "Push succeeded",
  pushFailed: "Push failed",
  pushUpstreamMissing:
    "No upstream is configured for this branch. Configure a remote tracking branch first.",
} as const;

/** 在写队列轮到本次操作时读取状态，只更新快照，避免把用户的操作移到另一个分支。 */
export async function refreshGitSnapshot(
  branch: string | null,
  refreshStatus: () => Promise<ProjectGitStatus>,
) {
  const status = await refreshStatus();
  if (status.repositoryMode !== "root" || status.branch !== branch)
    throw new Error("Git HEAD or branch changed; check the remote status and retry");
  return status.snapshot;
}

export function projectPushMutationOptions(
  projectId: string,
  rootPath: string,
  client: {
    pushProjectCommits(
      projectId: string,
      rootPath: string,
      request: PushProjectCommitsRequest,
    ): Promise<PushProjectCommitsResponse>;
  },
  refreshSnapshot: () => Promise<string>,
) {
  return {
    // 推送与提交共用队列，失败结果由调用方区分网络失败与未配置上游。
    meta: { actionNotification: false },
    mutationFn: async (input: PushProjectCommitsRequest) => {
      // 拉取合并会写工作树，必须先取得新快照；推送、发布和获取还需核对 HEAD。
      const inspectHead = ["push", "publish", "fetch"].includes(input.action ?? "");
      if (!inspectHead && input.action !== "integrate")
        return client.pushProjectCommits(projectId, rootPath, input);
      // 根仓库的状态不能用作子仓库快照。
      const request =
        input.repository === undefined
          ? { ...input, expectedSnapshot: await refreshSnapshot() }
          : input;
      if (!inspectHead) return client.pushProjectCommits(projectId, rootPath, request);
      // 点击网络动作时重新读取当前提交，不使用提交前的缓存；执行端继续校验 HEAD，拒绝真正的并发变化。
      const checked = await client.pushProjectCommits(projectId, rootPath, {
        action: "inspect",
        expectedSnapshot: request.expectedSnapshot,
        ...(request.repository === undefined ? {} : { repository: request.repository }),
      });
      if (
        (request.expectedBranch !== undefined && checked.branch !== request.expectedBranch) ||
        (request.expectedHead !== undefined && checked.remoteState?.head !== request.expectedHead)
      )
        throw new Error("Git HEAD or branch changed; check the remote status and retry");
      return client.pushProjectCommits(projectId, rootPath, {
        ...request,
        ...(checked.remoteState?.head && checked.branch
          ? { expectedHead: checked.remoteState.head, expectedBranch: checked.branch }
          : {}),
      });
    },
    mutationKey: ["projects", projectId, rootPath, "git", "push"] as const,
    scope: { id: `project-git-mutation:${projectId}:${rootPath}` },
  };
}

/** 状态检查只读取 Git 主机的本地引用，复用远端接口但不触发 fetch/push。 */
export function projectGitRemoteQueryOptions(
  projectId: string,
  rootPath: string,
  branch: string | null,
  snapshot: string,
  client: {
    pushProjectCommits(
      projectId: string,
      rootPath: string,
      request: PushProjectCommitsRequest,
    ): Promise<PushProjectCommitsResponse>;
  },
  writing = false,
) {
  return {
    // 快照变化后不能复用旧 HEAD/同步状态；旧版本缓存短时回收，避免编辑过程中累积元数据。
    queryKey: ["projects", projectId, rootPath, "git-remote", branch, snapshot] as const,
    // 自动检查不进入写队列，也不在 Git 正在提交时争用接口；恢复后读取当前快照。
    enabled: !writing,
    queryFn: () =>
      client.pushProjectCommits(projectId, rootPath, {
        action: "inspect",
        expectedSnapshot: snapshot,
      }),
    staleTime: 15_000,
    gcTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  };
}
