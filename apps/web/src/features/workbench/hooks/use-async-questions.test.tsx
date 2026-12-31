import { QueryClient } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { useAsyncQuestions } from "@codexly/ui/core/use-async-questions";
import { codexlyClient } from "../../projects/project-queries.js";
import { notifyActionError } from "../../notifications/action-notifications.js";
import { useActionErrorToast } from "../../notifications/use-action-error-toast.js";

const query = vi.hoisted(() => ({
  error: null as Error | null,
  options: undefined as
    | {
        enabled: boolean;
        refetchInterval: (query: { state: { data?: { data: unknown[] } } }) => number;
        refetchIntervalInBackground: boolean;
      }
    | undefined,
}));
const invalidateQueries = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
let cache = new QueryClient();

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQuery: (options: NonNullable<typeof query.options>) => {
    query.options = options;
    return { data: undefined, error: query.error };
  },
  useQueryClient: () => ({
    invalidateQueries,
    cancelQueries: cache.cancelQueries.bind(cache),
    setQueryData: cache.setQueryData.bind(cache),
  }),
}));
vi.mock("../../notifications/action-notifications.js", () => ({ notifyActionError: vi.fn() }));
vi.mock("../../notifications/use-action-error-toast.js", () => ({ useActionErrorToast: vi.fn() }));

function renderQuestions(taskId: string | undefined, isTaskRunning = false) {
  let questions: ReturnType<typeof useAsyncQuestions> | undefined;
  function Probe() {
    questions = useAsyncQuestions(
      codexlyClient,
      notifyActionError,
      "project-a",
      taskId,
      () => vi.fn(),
      isTaskRunning,
    );
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (questions === undefined) throw new Error("Question hook was not rendered");
  return questions;
}

beforeEach(() => {
  cache.clear();
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  query.error = null;
  vi.mocked(notifyActionError).mockClear();
  vi.mocked(useActionErrorToast).mockClear();
  invalidateQueries.mockClear();
});

test("question polling waits for a task ID", () => {
  renderQuestions(undefined);
  expect(query.options?.enabled).toBe(false);
  renderQuestions("task-a");
  expect(query.options?.enabled).toBe(true);
});

test("idle questions use a slow fallback and active or pending questions stay responsive", () => {
  renderQuestions("task-a");
  expect(query.options?.refetchInterval({ state: { data: { data: [] } } })).toBe(60_000);
  expect(query.options?.refetchInterval({ state: { data: { data: [{}] } } })).toBe(10_000);
  renderQuestions("task-a", true);
  expect(query.options?.refetchInterval({ state: {} })).toBe(10_000);
  expect(query.options?.refetchIntervalInBackground).toBe(false);
});

test("question polling errors stay silent while polling continues", () => {
  query.error = new Error("Task is not ready");
  renderQuestions("task-a");
  expect(query.options?.enabled).toBe(true);
  expect(useActionErrorToast).not.toHaveBeenCalled();
  expect(notifyActionError).not.toHaveBeenCalled();
});

test("dismiss failure uses a toast and refreshes the question cache", async () => {
  const error = new Error("Dismiss failed");
  vi.spyOn(codexlyClient, "dismissAsyncQuestions").mockRejectedValueOnce(error);
  await renderQuestions("task-a").dismiss(["question-a"]);
  expect(notifyActionError).toHaveBeenCalledWith(error);
  expect(invalidateQueries).toHaveBeenCalledOnce();
});

test("answer failure uses a toast and keeps the failure available to the form", async () => {
  const error = new Error("Answer failed");
  vi.spyOn(codexlyClient, "answerAsyncQuestion").mockRejectedValueOnce(error);
  await expect(renderQuestions("task-a").answer("question-a", ["answer"])).rejects.toBe(error);
  expect(notifyActionError).toHaveBeenCalledWith(error);
  expect(invalidateQueries).toHaveBeenCalledOnce();
});

test("关闭成功后取消在途旧查询，防止问题重新出现", async () => {
  const queryKey = ["async-questions", "project-a", "task-a"];
  cache.setQueryData(queryKey, { data: [] });
  let finish!: (value: { data: { id: string }[] }) => void;
  const refresh = cache
    .fetchQuery({
      queryKey,
      queryFn: () =>
        new Promise<{ data: { id: string }[] }>((resolve) => {
          finish = resolve;
        }),
    })
    .catch(() => undefined);
  vi.spyOn(codexlyClient, "dismissAsyncQuestions").mockResolvedValueOnce({ data: [] });
  await renderQuestions("task-a").dismiss(["question-a"]);
  finish({ data: [{ id: "question-a" }] });
  await refresh;
  expect(cache.getQueryData(queryKey)).toEqual({ data: [] });
});
