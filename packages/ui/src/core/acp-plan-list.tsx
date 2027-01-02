import { displayError } from "@codexly/frontend-core/action-feedback";
import type { AcpPlanPage } from "@codexly/protocol/acp-plan-api";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AcpPlanUiClient } from "./acp-plan-contract.js";

// 每台主机的刷新、订阅、分页与失败均独立。切换服务器筛选时只卸载消失的列表，不替换编辑会话。
export function useAcpPlanList(client: AcpPlanUiClient, language: string) {
  const [page, setPage] = useState<AcpPlanPage>({ data: [], nextCursor: null });
  const [listPending, setListPending] = useState(false);
  const [listError, setListError] = useState("");
  const listController = useRef<AbortController | undefined>(undefined);
  const refreshQueued = useRef(false);
  const active = useRef(true);
  const load = useCallback(
    async function readList(after?: string, background = false): Promise<void> {
      if (!active.current) return;
      if (background && listController.current) {
        refreshQueued.current = true;
        return;
      }
      // await 期间外部事件可能重新置位；读取函数获取最新的失效信号。
      const needsRefresh = () => refreshQueued.current;
      refreshQueued.current = false;
      listController.current?.abort();
      const request = new AbortController();
      listController.current = request;
      setListPending(true);
      setListError("");
      try {
        const result = await client.listAcpPlans(
          { limit: 100, ...(after === undefined ? {} : { after }) },
          { signal: request.signal },
        );
        if (!request.signal.aborted)
          setPage((current) =>
            after === undefined
              ? result
              : {
                  data: [
                    ...current.data,
                    ...result.data.filter(
                      (row) => !current.data.some((r) => r.scheduleId === row.scheduleId),
                    ),
                  ],
                  nextCursor: result.nextCursor,
                },
          );
      } catch (cause) {
        if (!request.signal.aborted) setListError(displayError(cause, language));
      } finally {
        if (listController.current === request) {
          listController.current = undefined;
          setListPending(false);
          // 连续失效最多补读一次；不打断编辑加载，也不把列表数据写入草稿。
          if (needsRefresh()) void readList(undefined, true);
        }
      }
    },
    [client, language],
  );
  useEffect(() => {
    active.current = true;
    const unsubscribe = client.subscribeAcpPlans(() => {
      void load(undefined, true);
    });
    void load(undefined, true);
    return () => {
      active.current = false;
      listController.current?.abort();
      listController.current = undefined;
      refreshQueued.current = false;
      unsubscribe();
    };
  }, [client, load]);
  return { page, listPending, listError, load };
}
