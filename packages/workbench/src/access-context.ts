import type { CodexlyAccessClient } from "./project-query-contracts.js";
import { createContext, useContext } from "react";
import { WorkbenchClientContext } from "./project-query-contracts.js";

export type AccessError = "load" | null;

export type AccessState = Readonly<{
  error: AccessError;
  loading: boolean;
  pairing: boolean;
  status?: Awaited<ReturnType<CodexlyAccessClient["getAccessStatus"]>>;
}>;

export type AccessContextValue = AccessState &
  Readonly<{
    logout: () => Promise<void>;
    pair: (code: string) => Promise<void>;
    retry: () => void;
  }>;

export const AccessContext = createContext<AccessContextValue | undefined>(undefined);

export function useRemoteFiles(): boolean {
  const status = useContext(AccessContext)?.status;
  return (
    !!useContext(WorkbenchClientContext)?.connectionId ||
    status?.remoteFiles === true ||
    status?.mode === "lan"
  );
}
