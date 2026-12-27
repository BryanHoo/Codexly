import type { TaskSearchQuery } from "@codexly/protocol";

export {
  SearchOccurrencesPageSchema,
  TaskSearchPageSchema,
  type SearchOccurrence,
  type SearchOccurrencesPage,
  type TaskSearchPage,
} from "@codexly/protocol";

export type TaskSearchInput = Omit<TaskSearchQuery, "kind"> & { readonly kind?: TaskSearchQuery["kind"] };
