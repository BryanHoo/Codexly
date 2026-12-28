# CodeFree O ACP

`@bryanhu/codefree-o-acp` 是 Codexly 仓库维护的独立 ACP Agent。[适配器](../../crates/codefree-o-acp)使用官方 Rust ACP SDK。Node.js 启动器选择当前平台的原生程序并定位安装包固定依赖的 CodeFree O CLI。需要复用指定的 CLI 时，将 `CODEFREE_O_PATH` 设为其可执行文件的绝对路径。

## 安装与接入

在仓库根目录运行 `pnpm start` 或 `pnpm -C desktop tauri:local` 会自动打包当前源码。打开「设置 → ACP → 添加 Agent」安装 CodeFree O 即可验证，无需先发布或全局安装。安装器从本地宿主读取适配器归档，厂商 CLI 等依赖仍通过 npm 安装。

已有同版本的托管安装会继续复用。验证重新构建的同版本代码时，请在 ACP 设置中移除并重新添加 CodeFree O。正式构建按目录中固定的 npm 版本安装。

如需在其他 ACP 客户端使用，可从 npm 全局安装。

```sh
npm install -g @bryanhu/codefree-o-acp
```

验证当前仓库源码时，使用 Rust 工具链和 pnpm 在仓库根目录运行以下命令。本地归档只包含当前平台和架构，发布时需要合并全部平台产物。

```sh
cargo test --locked --manifest-path crates/Cargo.toml -p codefree-o-acp
pnpm --filter @bryanhu/codefree-o-acp pack --out codefree-o-acp.tgz
npm install -g ./codefree-o-acp.tgz
```

将 ACP 客户端的启动命令设为 `codefree-o-acp`，参数留空。stdin 和 stdout 使用逐行 JSON-RPC。Agent 在本机启动仅监听环回地址的 `codefree-o serve`，退出时回收服务。可单独执行 `codefree-o-acp models` 读取模型列表。

## 运行中引导

搭配 CodeFree O CLI 1.13.0 时，适配器在握手中声明 `_meta.steering.supported`。客户端可在 `session/prompt` 执行期间向同一会话发送 `_session/steering`，沿用 `sessionId` 和 `prompt`。原生服务确认追加后返回 `injected`，原请求继续负责本轮输出和结束通知。空闲时返回 `promptRequired`，不会启动新回合。需要排队时，请在本轮结束后再发送 `session/prompt`。

## 认证

握手只检查当前账号。未登录时，客户端可以发送 `authenticate`，选择 `codefree-browser`。客户端应将 stderr 中的一次性授权链接仅展示给当前用户，避免记录或转发到日志。浏览器回调完成前请保持同一进程运行。也可以先使用原生 CLI 登录再启动 Agent。

Codexly 会校验链接并提供浏览器与手动授权码两种交互。凭据由厂商 CLI 管理。会话沿用厂商原生 ID。

## 发布

适配器独立使用 `x.y.z` 版本。发布新代码时同步递增本目录 `package.json` 和 `crates/codefree-o-acp/Cargo.toml` 的版本并更新 Cargo 锁文件，宿主目录直接读取该版本。Codexly 联合发布时自动检查 npm，已存在的版本会跳过发布。单独发版与首次授权见[发布说明](../../docs/operations/releasing.md#codefree-o-acp)。
