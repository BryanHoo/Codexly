import { expect, it } from "vitest";
import { normalizeAllowedHost } from "./allowed-host.js";
it("rejects non-domain allowed Host values", () => {
  for (const invalid of [
    "*.example.com",
    "https://code.example.com",
    "code.example.com:443",
    "127.0.0.1",
    "bad..example.com",
  ]) {
    expect(() => normalizeAllowedHost(invalid)).toThrow(/allowed Host/u);
  }
});
