import { describe, expect, it, vi } from "vitest";

import {
  providerConnectionQueryOptions,
  providerConnectionRefetchInterval,
} from "@codexly/workbench/provider-connection-queries";

const pendingStatus = {
  account: null,
  customBaseUrl: null,
  mode: "official" as const,
  pendingLogin: { error: null, loginId: "login-1", state: "pending" as const },
  state: "pending" as const,
};

describe("provider connection queries", () => {
  it("polls only while an official login is pending", () => {
    const client = { getProviderConnection: vi.fn(() => Promise.resolve(pendingStatus)) };
    const options = providerConnectionQueryOptions(client);
    expect(options.queryKey).toEqual(["provider-connection"]);
    expect(providerConnectionRefetchInterval(pendingStatus)).toBe(1_000);
    expect(
      providerConnectionRefetchInterval({
        ...pendingStatus,
        pendingLogin: null,
        state: "connected",
      }),
    ).toBe(false);
  });
});
