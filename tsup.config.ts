import { defineConfig } from "tsup";

export default defineConfig([
  {
    format: ["esm"],
    platform: "node",
    target: "node24",
    bundle: false,
    outDir: "dist",
    clean: ["!web/**"],
    entry: {
      cli: "src/cli.ts",
    },
  },
  {
    // 仅打包隔离测试的进程启动器，数据库由 Rust 目录初始化。
    format: ["esm"],
    platform: "node",
    target: "node24",
    outDir: ".test-dist",
    clean: true,
    entry: { "rust-web-server": "src/rust-web-server.ts" },
  },
]);
