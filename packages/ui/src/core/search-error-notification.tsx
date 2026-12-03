import { useEffect, useRef } from "react";
import { toast } from "./notifications.js";
import "./sidebar-dialogs.css";

export function useSearchErrorNotification(
  message: string | null,
  retryLabel: string,
  retry: () => void,
) {
  const retryRef = useRef(retry);
  useEffect(() => {
    retryRef.current = retry;
  }, [retry]);

  useEffect(() => {
    if (message === null) return;
    // 查询切换、重试或关闭时移除旧通知，避免对过时的结果再次发起请求。
    const id = toast.error(message, {
      action: {
        label: retryLabel,
        onClick: () => {
          retryRef.current();
        },
      },
    });
    return () => {
      toast.close(id);
    };
  }, [message, retryLabel]);
}
