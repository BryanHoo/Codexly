import { useSyncExternalStore } from "react";

export function createPersistentDismissals(
  prefix: string,
  read: (key: string) => string | null,
  write: (key: string, value: string) => void | Promise<void>,
) {
  let revision = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getRevision = () => revision;
  return {
    has(id: string) {
      try {
        return read(prefix + id) === "1";
      } catch {
        return false;
      }
    },
    dismiss: async (id: string) => {
      await write(prefix + id, "1");
      revision++;
      for (const listener of listeners) listener();
    },
    useRevision() {
      return useSyncExternalStore(subscribe, getRevision, getRevision);
    },
  };
}
