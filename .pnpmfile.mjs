export const webTargets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];

export const hooks = {
  // 仅发布包依赖同版本的原生宿主，源码安装无需解析尚未发布的平台包。
  beforePacking(pkg) {
    if (pkg.name === "@bryanhu/codexly") {
      pkg.optionalDependencies ??= {};
      for (const target of webTargets) {
        pkg.optionalDependencies[`${pkg.name}-acp-host-${target}`] = pkg.version;
      }
    }
    return pkg;
  },
};
