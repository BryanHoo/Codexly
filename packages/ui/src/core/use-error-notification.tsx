import { useEffect } from "react";
import { toast } from "./notifications.js";

/** 将受控错误同步到全局通知；重试、切换内容或卸载时关闭对应的旧通知。 */
export function useErrorNotification(message: string | null | undefined, occurrence?: unknown) {
  useEffect(() => {
    if (!message) return;
    const id = toast.error(message);
    return () => {
      toast.close(id);
    };
  }, [message, occurrence]);
}
