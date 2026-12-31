/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans",
      severity: "warn",
      from: {
        orphan: true,
        // 声明文件可由同名 JS 模块隐式加载类型，不要求出现独立的运行时导入边。
        pathNot: ["(^|/)(index|main|cli|.*\\.config)\\.[cm]?[jt]sx?$", "\\.d\\.[cm]?ts$"],
      },
      to: {},
    },
    {
      name: "protocol-is-independent",
      severity: "error",
      from: { path: "^packages/protocol/src" },
      to: {
        path: "^(packages/(client|frontend-core|ui|workbench)|apps|desktop|src)/",
      },
    },
    {
      name: "client-is-independent-from-server-runtime",
      severity: "error",
      from: { path: "^packages/client/src" },
      to: { path: "^(crates|src|apps|desktop|packages/(ui|workbench))/" },
    },
    {
      name: "frontend-core-is-platform-independent",
      severity: "error",
      from: { path: "^packages/frontend-core/src" },
      to: {
        path: "^(apps|desktop|src|packages/(client|workbench)|crates)/",
      },
    },
    {
      name: "ui-is-platform-independent",
      severity: "error",
      from: { path: "^packages/ui/src" },
      to: {
        path: "^(apps|desktop|src|packages/(client|workbench)|crates)/",
      },
    },
    {
      name: "workbench-does-not-depend-on-application-shells",
      severity: "error",
      from: { path: "^packages/workbench/src" },
      to: { path: "^(apps|desktop|src|crates)/" },
    },
    {
      name: "web-is-independent-from-server-runtime",
      severity: "error",
      from: { path: "^apps/web/src" },
      to: { path: "^(crates|src|desktop)/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(dist|coverage|node_modules)/" },
    // 分析编译前的 TypeScript 类型依赖，避免纯类型契约被误判为 orphan。
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      conditionNames: ["types", "import", "default"],
      exportsFields: ["exports"],
    },
    reporterOptions: {
      dot: { collapsePattern: "node_modules/[^/]+" },
    },
  },
};
