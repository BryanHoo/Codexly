/** Tauri 的目标架构可能不同于构建宿主（例如 Apple Silicon 上构建 Intel 包）。 */
export function acpBuildTarget(triple, platform = process.platform, arch = process.arch) {
  if (!triple) return { platform, arch };
  const match = /^(aarch64|x86_64)-(?:apple-darwin|pc-windows-msvc|unknown-linux-gnu)$/u.exec(
    triple,
  );
  if (!match) throw new Error(`Unsupported ACP build target: ${triple}`);
  return {
    platform: triple.includes("darwin") ? "darwin" : triple.includes("windows") ? "win32" : "linux",
    arch: match[1] === "aarch64" ? "arm64" : "x64",
  };
}

export function sidecarName(target, name) {
  const suffix = target.platform === "win32" ? ".exe" : "";
  const triple = `${target.arch === "arm64" ? "aarch64" : "x86_64"}-${target.platform === "darwin" ? "apple-darwin" : target.platform === "win32" ? "pc-windows-msvc" : "unknown-linux-gnu"}`;
  return `${name}-${triple}${suffix}`;
}
