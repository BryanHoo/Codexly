import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import { AgentLocaleProvider, type AgentTranslate } from "../agent/locale.js";
import type { createAcpQuestionDismissals } from "./acp-question-dismissals.js";
import type { PendingRequest, ResolvePendingRequestRequest } from "@codexly/protocol";
import { v4 as createUuid } from "uuid";

export type PendingRequestResolution = ResolvePendingRequestRequest["resolution"];

export type PendingRequestResolutionAttempt = Readonly<{
  fingerprint: string;
  key: string;
}>;

export type PendingRequestResolveHandler = (
  request: PendingRequest,
  resolution: PendingRequestResolution,
  idempotencyKey: string,
) => Promise<void>;

export function resolvePendingRequestAttempt(
  attempt: PendingRequestResolutionAttempt | undefined,
  resolution: PendingRequestResolution,
  createKey: () => string = createUuid,
): PendingRequestResolutionAttempt {
  const fingerprint = JSON.stringify(resolution);
  return attempt?.fingerprint === fingerprint ? attempt : { fingerprint, key: createKey() };
}

export interface PendingRequestActions {
  t: AgentTranslate;
  qt: AgentTranslate;
  notifyActionError: (error: unknown) => void;
  notifyActionSuccess: (message: { result: "approval" | "plugin" | "reply" }) => void;
  openExternalUrl: (url: string) => void | Promise<void>;
  acpQuestionDismissals: ReturnType<typeof createAcpQuestionDismissals>;
  LazyMessageResponse: ComponentType<{ children: string; mode: "static" }>;
}

const Context = createContext<PendingRequestActions | null>(null);
export function PendingRequestProvider({
  actions,
  children,
}: {
  actions: PendingRequestActions;
  children: ReactNode;
}) {
  return (
    <Context.Provider value={actions}>
      <AgentLocaleProvider translate={actions.qt}>{children}</AgentLocaleProvider>
    </Context.Provider>
  );
}

export function usePendingRequestActions() {
  const actions = useContext(Context);
  if (!actions) throw new Error("PendingRequestProvider is missing");
  return actions;
}
