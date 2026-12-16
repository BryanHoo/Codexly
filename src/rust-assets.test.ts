import { expect, test } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRustWebServer } from "./rust-web-server.js";

test("共享背景缓存和宠物只发布已验证的资源，配对前阻止读取与下载", async () => {
  const root = await mkdtemp(join(tmpdir(), "web-assets-"));
  const server = createRustWebServer(
    { staticRoot: join(root, "web"), access: { pairingCode: "assets-test" } },
    root,
    { ...process.env, CODEX_HOME: root },
  );
  try {
    const pets = join(root, "cache/tui-pets/v1/assets");
    const cache = join(root, "cache/workbench-background/bing-v2/originals");
    await mkdir(pets, { recursive: true });
    await mkdir(cache, { recursive: true });
    const image = Buffer.from(
      "524946461600000057454250565038580a00000000000000ff05004f0700",
      "hex",
    );
    await writeFile(join(pets, "codex-spritesheet-v4.webp"), image);
    await writeFile(join(cache, "bing-2026-03-01.jpg"), Buffer.from([255, 216, 255, 217]));
    const origin = await server.listen({ host: "127.0.0.1", port: 0 });
    const url = origin + "/v1/pets";
    for (const [method, path] of [
      ["GET", ""],
      ["GET", "/assets/" + "0".repeat(64)],
      ["POST", "/downloads"],
    ] as const) {
      expect((await fetch(url + path, { method, headers: { origin } })).status).toBe(401);
    }
    const pair = await fetch(origin + "/v1/access/pair", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code: "assets-test" }),
    });
    const cookie = pair.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("pair failed");
    const headers = { cookie, origin };
    const catalog = (await (await fetch(url, { headers })).json()) as {
      data: { assetId: string; id: string }[];
    };
    expect(JSON.stringify(catalog)).not.toContain(root);
    const pet = catalog.data.find((p) => p.id === "codex");
    expect(pet).toMatchObject({
      availability: "ready",
      displayName: "Codex",
      frame: { width: 192 },
      animations: { idle: { loopStart: 0 } },
    });
    if (!pet) throw new Error("missing pet");
    const asset = url + "/assets/" + pet.assetId;
    const response = await fetch(asset, { headers });
    expect(Buffer.from(await response.arrayBuffer())).toEqual(image);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = response.headers.get("etag");
    if (!etag) throw new Error("missing ETag");
    expect((await fetch(asset, { headers: { ...headers, "if-none-match": etag } })).status).toBe(
      304,
    );
    const download = (petId: string, key?: string) =>
      fetch(url + "/downloads", {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({ petId }),
      });
    expect((await download("codex")).status).toBe(400);
    expect((await download("unknown", "unknown")).status).toBe(404);
    expect(await (await download("codex", "cached")).json()).toEqual({ pets: catalog });
    const wallpaper = origin + "/v1/workbench-background/bing";
    for (const path of ["", "/image"])
      expect(
        Buffer.from(
          await (await fetch(wallpaper + path + "?day=2026-03-01", { headers })).arrayBuffer(),
        ),
      ).toEqual(Buffer.from([255, 216, 255, 217]));
    expect((await fetch(wallpaper + "?day=2026-02-30", { headers })).status).toBe(400);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
