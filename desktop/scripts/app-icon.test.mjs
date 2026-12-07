import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const APP_ICON_SOURCE = new URL("../src-tauri/icons/macos-app-icon.svg", import.meta.url);
const BRAND_MARK_SOURCE = new URL("../public/brand/codeagent-mark.svg", import.meta.url);

const extractSymbol = (source) =>
  /<g id="codexly-symbol"[^>]*>([\s\S]*?)<\/g>/u.exec(source)?.[1]?.replace(/\s+/gu, " ").trim();

void test("macOS app icon should preserve the optical safe margin and share brand symbol", async () => {
  const [source, brandMark] = await Promise.all([
    readFile(APP_ICON_SOURCE, "utf8"),
    readFile(BRAND_MARK_SOURCE, "utf8"),
  ]);

  assert.match(source, /viewBox="0 0 512 512"/);
  assert.match(source, /transform="translate\(50 50\) scale\(6\.4375\)"/);
  assert.equal(extractSymbol(source), extractSymbol(brandMark));
});
