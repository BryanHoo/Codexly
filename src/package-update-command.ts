import packageManifest from "../package.json" with { type: "json" };
import { AppUpdateError, createAppUpdateService, parseSemanticVersion } from "./app-update.js";

// 复用 CLI 的 npm 版本核验、备份及失败回滚。每次调用只处理一个命令，不接受路径或安装参数。
// 服务退出后进度管道可能已关闭。只停止报告，不能中断正在进行的安装或回滚。
let disconnected = false;
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  disconnected = true;
});
const report = (data: unknown) => {
  if (disconnected) return;
  process.stdout.write(JSON.stringify(data) + "\n");
};
const service = createAppUpdateService({ appVersion: packageManifest.version });
const version = process.argv[2];
try {
  if (version === undefined) report({ result: await service.read() });
  else if (!parseSemanticVersion(version)) report({ error: "INVALID_REQUEST" });
  else
    report({
      result: await service.install(version, (progress) => {
        report({ progress });
      }),
    });
} catch (error) {
  report({ error: error instanceof AppUpdateError ? error.code : "UPDATE_INSTALL_FAILED" });
}
