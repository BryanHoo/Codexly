import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { ServerConnectionChangeSchema, ServerConnectionsSchema } from "./server-connections.js";

import {
  AccessStatusResponseSchema,
  LogoutAccessResponseSchema,
  PairAccessRequestSchema,
  PairAccessResponseSchema,
  WebAccessStatusSchema,
  WebAccessChangeSchema,
} from "./access.js";

it("keeps credentials out of connection lists and rejects nested or ambiguous changes", () => {
  const id = "09c93f3f-bcb8-4447-9dbe-46a76a784b0b";
  const connection = { id, name: "B", address: "http://192.168.1.2:3210", enabled: true };
  const list = { revision: id, data: [connection] };
  expect(Value.Check(ServerConnectionsSchema, list)).toBe(true);
  for (const extra of [{ session: "private" }, { code: "secret" }, { connections: list }]) {
    expect(
      Value.Check(ServerConnectionsSchema, { ...list, data: [{ ...connection, ...extra }] }),
    ).toBe(false);
  }
  expect(Value.Check(ServerConnectionChangeSchema, { type: "order", ids: [id, id] })).toBe(false);
  expect(
    Value.Check(ServerConnectionChangeSchema, {
      type: "add",
      name: "B",
      address: connection.address,
    }),
  ).toBe(false);
});

describe("Access protocol", () => {
  it("accepts only strict versioned access status responses", () => {
    expect(
      Value.Check(AccessStatusResponseSchema, { authenticated: true, mode: "local", version: 1 }),
    ).toBe(true);
    expect(
      Value.Check(AccessStatusResponseSchema, { authenticated: false, mode: "lan", version: 1 }),
    ).toBe(true);
    expect(
      Value.Check(AccessStatusResponseSchema, {
        authenticated: true,
        legacy: true,
        mode: "local",
        version: 1,
      }),
    ).toBe(false);
    expect(
      Value.Check(AccessStatusResponseSchema, {
        authenticated: true,
        mode: "remote",
        version: 1,
      }),
    ).toBe(false);
  });

  it("keeps pairing and logout payloads strict", () => {
    expect(Value.Check(PairAccessRequestSchema, { code: "pairing-code" })).toBe(true);
    expect(Value.Check(PairAccessRequestSchema, { code: "", extra: true })).toBe(false);
    expect(
      Value.Check(PairAccessResponseSchema, { authenticated: true, mode: "lan", version: 1 }),
    ).toBe(true);
    expect(
      Value.Check(LogoutAccessResponseSchema, { authenticated: false, mode: "lan", version: 1 }),
    ).toBe(true);
  });
});

it("keeps web settings, secrets and desktop-only service controls separate", () => {
  const status = {
    enabled: true,
    localUrl: "http://127.0.0.1:3210",
    lanPort: 3211,
    lanUrls: ["http://192.168.1.10:3211"],
    passwordSet: true,
    allowExternalFiles: false,
    workspaceRestricted: false,
    persistent: true,
    revision: "r",
  };
  expect(Value.Check(WebAccessStatusSchema, { enabled: false })).toBe(true);
  expect(Value.Check(WebAccessStatusSchema, status)).toBe(true);
  for (const extra of [
    { password: "secret" },
    { verifier: {} },
    { localUrl: "https://example.org" },
    { lanPort: 65536 },
  ]) {
    expect(Value.Check(WebAccessStatusSchema, { ...status, ...extra })).toBe(false);
  }
  expect(Value.Check(WebAccessChangeSchema, { enabled: true })).toBe(true);
  expect(
    Value.Check(WebAccessChangeSchema, { revision: "r", lanEnabled: true, password: "secret" }),
  ).toBe(true);
  for (const invalid of [
    { enabled: false, lanEnabled: true },
    { password: "secret" },
    { revision: "r" },
    { revision: "r", workspaceRestricted: false },
  ]) {
    expect(Value.Check(WebAccessChangeSchema, invalid)).toBe(false);
  }
});
