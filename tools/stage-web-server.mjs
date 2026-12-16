import { copyFile, mkdir } from "node:fs/promises";

const binary = process.platform === "win32" ? "codexly-web-server.exe" : "codexly-web-server";
await mkdir("dist", { recursive: true });
await copyFile(
  "crates/target/release/" + binary,
  `dist/codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
);
