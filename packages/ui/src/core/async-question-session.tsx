import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

export type QuestionAnswer = Readonly<{ choice: number | null; text: string }>;
export type QuestionDraft = Readonly<{
  answers: readonly QuestionAnswer[];
  status: "editing" | "sending" | "sent";
}>;

interface Session {
  enabled: boolean;
  submit: (id: string, answers: readonly string[]) => Promise<boolean>;
  drafts: ReadonlyMap<string, QuestionDraft>;
  save: (id: string, draft: QuestionDraft) => void;
}
const AsyncQuestionContext = createContext<Session | null>(null);

export function AsyncQuestionProvider({
  children,
  enabled,
  submit,
}: Pick<Session, "enabled" | "submit"> & { children: ReactNode }) {
  // 保留同一任务中切换组、折叠时的编辑内容。提交和关闭事实始终来自后台。
  const [drafts, setDrafts] = useState<ReadonlyMap<string, QuestionDraft>>(() => new Map());
  const value = useMemo(
    () => ({
      enabled,
      submit,
      drafts,
      save: (id: string, draft: QuestionDraft) => {
        setDrafts((previous) => {
          const next = new Map(previous);
          next.delete(id);
          next.set(id, draft);
          if (next.size > 128) {
            for (const [key, entry] of next) {
              if (key !== id && entry.status !== "sending") {
                next.delete(key);
                break;
              }
            }
          }
          return next;
        });
      },
    }),
    [drafts, enabled, submit],
  );
  return <AsyncQuestionContext value={value}>{children}</AsyncQuestionContext>;
}
export function useAsyncQuestionSession() {
  const session = useContext(AsyncQuestionContext);
  if (session === null) throw new Error("Missing question session");
  return session;
}
