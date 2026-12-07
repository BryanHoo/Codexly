import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const readRepoFile = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

const extractBrandSymbol = (source: string) => {
  const symbol = /<g id="codexly-symbol"[^>]*>([\s\S]*?)<\/g>/u.exec(source)?.[1];
  expect(symbol).toBeDefined();
  return symbol?.replace(/\s+/gu, " ").trim();
};

describe("CodeAgent brand assets", () => {
  it("reuses one AI prompt spark symbol across web and desktop logo, mark, and favicon", () => {
    const webMark = readRepoFile("apps/web/public/brand/codeagent-mark.svg");
    const webLogo = readRepoFile("apps/web/public/brand/codeagent-logo.svg");
    const webFavicon = readRepoFile("apps/web/public/favicon.svg");
    const desktopMark = readRepoFile("desktop/public/brand/codeagent-mark.svg");
    const desktopLogo = readRepoFile("desktop/public/brand/codeagent-logo.svg");
    const desktopFavicon = readRepoFile("desktop/public/favicon.svg");
    const trayIcon = readRepoFile("desktop/src-tauri/icons/tray-icon.svg");

    const symbols = [webMark, webLogo, webFavicon, desktopMark, desktopLogo, desktopFavicon].map(
      extractBrandSymbol,
    );

    expect(new Set(symbols).size).toBe(1);
    expect(symbols[0]?.match(/<path\b/gu)).toHaveLength(4);
    expect(symbols[0]).not.toContain("<rect");
    expect(
      [webMark, webLogo, webFavicon, desktopMark, desktopLogo, desktopFavicon].every((source) =>
        source.includes("#339cff"),
      ),
    ).toBe(true);
    expect(webLogo).toContain(">CodeAgent</text>");
    expect(desktopMark).toBe(webMark);
    expect(desktopLogo).toBe(webLogo);
    expect(desktopFavicon).toBe(webFavicon);
    expect(trayIcon).toContain('fill="#000000"');
    expect(trayIcon.match(/<path\b/gu)).toHaveLength(2);
  });
});
