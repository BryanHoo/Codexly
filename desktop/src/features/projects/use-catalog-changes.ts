import { catalogQueryChanged } from "@codexly/frontend-core";
import { CatalogChangeSchema } from "@codexly/protocol";
import { Value } from "@sinclair/typebox/value";
import type { QueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";

export function useCatalogChanges(client: QueryClient, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void listen<unknown>("catalog://changed", ({ payload }) => {
      if (disposed || !Value.Check(CatalogChangeSchema, payload)) return;
      void client.invalidateQueries({ predicate: ({ queryKey }) => catalogQueryChanged(queryKey, payload) });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(() => {
      if (!disposed) console.warn("Catalog listener unavailable");
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [client, enabled]);
}
