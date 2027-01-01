import type { AccessStatusResponse } from "@codexly/protocol";
import { createContext, useContext } from "react";

export type AccessError = "load" | null;

export type AccessState = Readonly<{
  error: AccessError;
  loading: boolean;
  pairing: boolean;
  status?: AccessStatusResponse;
}>;

export type AccessContextValue = AccessState &
  Readonly<{
    logout: () => Promise<void>;
    pair: (code: string) => Promise<void>;
    retry: () => void;
  }>;

export const AccessContext = createContext<AccessContextValue | undefined>(undefined);

export function useIsLanAccess(): boolean {
  return useContext(AccessContext)?.status?.mode === "lan";
}
