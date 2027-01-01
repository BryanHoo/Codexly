# 性能基线

本文用于复测后台进程、文件搜索、源码打开、IPC、React commit 和前端资源体积。

## 独立后台

以下样本来自 macOS 27.3、Apple M1 Pro 的本机 release 构建，基线为 `fa49baed`，独立后台为 `c7f8911e`。只比较本机入口与后台，不含浏览器、原生窗口、智能体宿主和推理。使用空的隔离目录，不读取用户库。

| 指标                              | 原 Web 进程      | Web 入口与独立后台                       |
| --------------------------------- | ---------------- | ---------------------------------------- |
| 冷启动中位数                      | 32.45 ms         | 41.68 ms                                 |
| 已有后台时新增入口中位数          | 无对应模式       | 10.54 ms                                 |
| 复用连接 `/v1/health` P50 / P95   | 0.102 / 0.151 ms | 0.115 / 0.171 ms                         |
| 复用连接 `/v1/projects` P50 / P95 | 0.108 / 0.124 ms | 0.125 / 0.174 ms                         |
| 新连接 `/v1/health` P50 / P95     | 0.163 / 0.191 ms | 0.276 / 0.334 ms                         |
| 空闲 RSS 合计                     | 13.59 MiB        | 21.70 MiB，入口 7.09 MiB，后台 14.61 MiB |

1. 两个版本均用 `cargo build --locked --release --manifest-path crates/Cargo.toml -p codexly-web-server -p acp-host` 构建。通过[管道入口](../../src/rust-web-server.ts)在环回地址、临时端口交替启动。从创建进程计时到输出就绪端口，再核对健康响应。预热一轮后取八轮中位数。测复用时保持第一个入口可用，核对新端口与同一后台所有者。
2. 顺序发送 HTTP/1.1 请求，计时到读完响应。各预热 20 次，复用连接采 400 次，重新连接采 150 次。P95 取升序第 `ceil(0.95 × n)` 项。新连接多一次本地通道建立和握手，交互应尽量复用已有连接。
3. 请求结束后按进程采样 `ps` 的 RSS 和累计 CPU 时间。在约 5 秒内，旧进程未观测到 CPU 时间增加，入口和后台合计使用约 0.20% 单核 CPU。三个入口同时连接一个后台时共 36.08 MiB。RSS 求和会重复计入共享页。另用正式空闲时限复测，保持 Web 入口监听且无客户端、无待处理工作。112 秒内入口和后台合计使用约 0.018% 单核 CPU，后台在 120.04 秒退出，首次请求重新唤醒一个后台。

### 三端增量与断线补发

在同一台 Mac 上预热会话，通过三个独立的 Web 入口连接同一个 release 后台。外部夹具分别模拟 Codex App Server 和 ACP，每隔约 8 ms 连发 8 帧，共 250 批。测量从夹具写出到 SDK 回调的耗时，包含实际宿主、后台合并、入口转发和 WebSocket 传输，不含推理与界面绘制。第三端至少接收 400 条后强制断开一次 WebSocket，重连延迟计入该端样本。

| 夹具             | 在线端一 P50 / P95 / P99 | 在线端二 P50 / P95 / P99 | 断线端 P50 / P95 / P99 |
| ---------------- | ------------------------ | ------------------------ | ---------------------- |
| Codex App Server | 12 / 21 / 26 ms          | 12 / 21 / 26 ms          | 12 / 99 / 193 ms       |
| ACP              | 12 / 21 / 23 ms          | 12 / 21 / 22 ms          | 15 / 169 / 264 ms      |

两次测量中各端均按序收到 2,000 条，无重复或缺失，后台分别合并了 1,751 和 1,752 次增量。重连有退避抖动，表中数据为单次样本。测试会验证连接次数、消息顺序、完成事件与慢客户端断开计数。复测命令如下。

```sh
pnpm build
pnpm exec vitest run --config vitest.performance.config.ts tests/performance/daemon-stream.performance.test.ts --reporter=verbose --silent=false
```

### 客户端项目历史补读

在 Apple M1 Pro、Node.js 24.19.0 上对比 `1f9716e7` 和工作区的 `ProjectEventHistory.forEachAfter`。在 2,048 条、4 MiB 的窗口写入 4,099 条连续事件，每条计 512 字节。每轮查询 10,000 次并核对返回序号总和。两个版本在同一进程交替运行，预热 4 轮，取后 9 轮中位数。耗时仅包含查找与回调，未计入传输、状态更新或界面渲染。

| 每次补读条数 | 原耗时     | 优化后     |
| ------------ | ---------- | ---------- |
| 0            | 54.490 ms  | 0.031 ms   |
| 1            | 53.868 ms  | 0.056 ms   |
| 8            | 53.951 ms  | 0.251 ms   |
| 2,048        | 142.787 ms | 144.331 ms |

序号差越小，能排除的旧事件越多。补读末尾 8 条时约快 215 倍，全量回放本次慢约 1.1%。用以下命令复测当前版本的[四种窗口](../../packages/frontend-core/src/project-event-history.performance.test.ts)。

```sh
pnpm test:performance packages/frontend-core/src/project-event-history.performance.test.ts --reporter=verbose --silent=false
```

## 桌面基准

以下命令在 `desktop/` 目录执行。

运行 Release 优化构建的 Rust 文件系统基准（首次编译较慢）：

```bash
pnpm performance:rust
```

运行 Chromium 源码打开基准：

```bash
pnpm performance:browser
```

构建并运行当前平台的 release 原生 WebView 基准：

```bash
pnpm performance:webview:build
pnpm performance:webview
```

构建后检查初始加载和异步 Chunk 预算：

```bash
pnpm build
pnpm performance:budget
```

`pnpm check:web` 已包含 Chunk 预算，`pnpm check:rust` 已包含 Rust 性能基线。CI 对每个
PR 运行 Chromium 基准；原生 WebView release 基准在每周定时任务、手动运行和 Release
门禁中覆盖 WebView2、WKWebView 与 WebKitGTK。

## 采样口径

| 指标               | 口径                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| 文件搜索冷启动     | 每次清空 5 秒索引缓存后，在 5,000 文件工作区搜索                                               |
| 文件搜索热启动     | 复用内存索引搜索                                                                               |
| 取消延迟           | 发出 `cancel` 到搜索任务结束                                                                   |
| 源码读取           | Rust 完整读取 256 KiB 或 2 MiB 文件的所有 256 KiB 分页                                         |
| 源码打开           | Chromium 调用生产 `CodeBlock`，记录调用到首个 React commit                                     |
| DOM 节点数         | 源码 commit 完成并经过两帧后的基准根节点后代数                                                 |
| 最长主线程任务     | 源码打开期间 Long Task API 返回的最大 `duration`                                               |
| React 渲染         | React Profiler 的 `actualDuration` P50、P95                                                    |
| Delta 到 commit    | SDK 向可见任务交付增量到根 React Profiler 下一次提交的耗时                                     |
| 启动到首次可交互   | 原生测试放行应用启动到设置按钮（`button[aria-label="设置"]`）完成渲染的耗时                    |
| 原生 commit/render | Runtime delta 分发到文本 commit，并进入下一 WebView 渲染帧的 P50、P95                          |
| IPC                | 原生 Channel 发包到 WebView 接收的耗时、每秒包数和未确认包数高水位。后台合并前后事件数单独读取 |
| Chunk              | 生产构建的原始字节数；初始依赖图总量与所有非初始 JS 单 Chunk 最大值                            |
| 场景加载量         | 从 Vite manifest 入口递归收集静态依赖并去重后的生产资源原始字节数                              |

## 采集实时链路

开发环境默认打开监测。生产环境以 `?performance-profile=1` 启动主窗口后，在 WebView DevTools 执行以下命令。

```js
await window.__CODEAGENT_PERFORMANCE__?.events();
window.__CODEAGENT_PERFORMANCE__?.snapshot();
```

`events()` 通过共享 SDK 的 `getPerformanceMetrics()` 按需读取 `/v1/metrics/events`。结果只含当前权限可见的项目。`snapshot()` 同步返回本地数据，其中 `ipc.mergeRate` 取最近一次主动读取的累计合并数除以累计收到的事件数，`ipc.eventsPerSecond` 统计最近一秒到达的原生数据包，握手空帧不计。`enqueueToWebViewMs` 只涵盖本机 Channel。React 耗时依赖构建启用 Profiler，Long Task 依赖浏览器支持，样本数为零时不能推断没有延迟。

## 文件搜索资源边界

- 单目录索引最多 16 MiB，缓存总计最多 32 MiB、8 个目录；预算计算包含索引项结构与字符串容量，不代表 RSS 上限。
- 最多两个并发搜索 worker、32 个在途会话；同目录并发查询复用已构建索引。
- 超出单目录索引预算后释放文件表，继续遍历并保留排序最靠前的 50 个匹配结果，不截断可搜索范围。
- 取消、替换查询和 Future 销毁均撤销会话；已启动 worker 协作检查取消信号，其并发租约保持到真实执行结束。
- 缓存有效期 5 秒，查询时清理过期项；空闲不运行清理定时器，保留量始终受总预算约束。

## Release 复测

`pnpm performance:rust` 现在显式使用 `--release --lib` 和 `--test-threads=1`，与 Debug 功能测试分离，并避免多个基准相互竞争 CPU 与磁盘。
除 5,000 文件场景外，增加 50,000 文件、8 个并发查询、5 轮持续搜索场景，输出客户端延迟、索引保留字节及 Unix Rust 测试进程 RSS 前后值。
RSS 为采样值而非峰值，也不包含 WebView、ACP 宿主或真实智能体任务；桌面端到端与长期运行仍使用原生 WebView 基准验证。

## Git 状态刷新

两端按项目和根目录合并 Git 刷新。文件变更的防抖间隔采用上次成功读取的耗时，默认下限 300 毫秒，上限 3 秒。手动刷新和回合结束跳过防抖，已有请求时合并为一次后续读取。

各端共用[刷新逻辑](../../packages/frontend-core/src/project-git-status-coordinator.ts)。可见 worktree 连续两次轮询返回相同快照后，轮询间隔从 10 秒延长到 30 秒。活动任务及主动刷新仍走短周期。Rust 后台在首页读取当前状态和变更指纹后复用匹配快照的行数统计。续页缓存最多保留 4 个 worktree，共享 32 MiB 清单预算，60 秒到期。提交时重新校验快照。

### 统一前的场景与口径

在 macOS arm64（Apple M1 Pro、Git 2.56.1、Node 24.19.0）上，对比基线 `8918f97f` 和迁移前的实现。每组预热后采样 25 次，P95 取升序第 24 项。Web 测服务端只读状态读取。桌面测 Rust Release 首页刷新，交替场景测两个已打开 worktree 的续页。

| 场景               | 夹具                                                                     |
| ------------------ | ------------------------------------------------------------------------ |
| 大索引             | 50,000 个跟踪文件，其中 1,500 个修改                                     |
| 大量未跟踪文件     | 12,000 个未跟踪的 4,000 字节文本文件，分布在 12 个目录                   |
| 两个 worktree 交替 | 同一 50,000 条索引仓库的两个 checkout，各有 1,500 个修改，每次切换根目录 |

读取量使用 Git stdout 的字节数和索引逻辑读取量。索引逻辑读取量用 Git Trace2 的 `do_read_index` 次数乘对应索引大小，涵盖映射读取的索引。实际磁盘设备读取量取决于 OS 缓存和文件系统。桌面首次读取未跟踪文件时，为内容指纹和行数统计读取 48 MB 文件正文。该场景的热样本复用文件指纹缓存。

| Web 场景           | Git 进程数 |         stdout 读取量 |          索引逻辑读取量 |                P95 |
| ------------------ | ---------: | --------------------: | ----------------------: | -----------------: |
| 大索引             |      4 → 1 | 3,895,046 → 210,073 B | 9,603,212 → 4,801,606 B | 117.41 → 117.33 ms |
| 大量未跟踪文件     |      4 → 1 |   360,046 → 348,073 B |              130 → 65 B |   34.69 → 32.06 ms |
| 两个 worktree 交替 |      4 → 1 | 3,895,047 → 210,074 B | 9,603,212 → 4,801,606 B | 183.66 → 176.96 ms |

两次初始探测结束后，静默可见 worktree 每分钟触发 2 次轮询，原先为 6 次。完整的未跟踪文件枚举仍由 Git 执行。

| 桌面场景           | Git 进程数 |       stdout 读取量 |          索引逻辑读取量 |                P95 |
| ------------------ | ---------: | ------------------: | ----------------------: | -----------------: |
| 大索引             |      4 → 3 | 256,629 → 210,129 B | 9,603,212 → 4,801,606 B | 321.62 → 126.78 ms |
| 大量未跟踪文件     |      4 → 3 | 348,126 → 348,126 B |              130 → 65 B | 209.87 → 155.78 ms |
| 两个 worktree 交替 |      4 → 0 |       256,630 → 0 B |         9,603,212 → 0 B |  324.12 → 0.015 ms |

桌面 stdout 读取量按 Trace2 记录的命令在同一夹具上重放计数。纯未跟踪场景省掉的 `git diff --numstat` 没有输出，但仍会读取索引。交替续页命中时直接返回已有快照页。首页仍会读取状态并校验当前文件指纹，内容变化后重算行数。

### 复测

从仓库根目录创建临时夹具。Git 索引 stat 缓存在制造变更前刷新，方便复测热路径。

```bash
export CODEXLY_GIT_BENCH_ROOT="$(mktemp -d)"
python3 - "$CODEXLY_GIT_BENCH_ROOT" <<'PY'
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])

def git(repo, *args, data=None):
    return subprocess.run(
        ["git", "-C", str(repo), *args], input=data,
        check=True, stdout=subprocess.PIPE,
    ).stdout

def init(repo):
    repo.mkdir()
    git(repo, "init", "-b", "main")
    for key, value in (
        ("user.name", "Benchmark"), ("user.email", "bench@example.invalid"),
        ("core.fsmonitor", "false"), ("core.untrackedCache", "false"),
        ("core.autocrlf", "false"),
    ):
        git(repo, "config", key, value)
    git(repo, "commit", "--allow-empty", "-m", "base")

index = root / "index"
linked = root / "linked"
untracked = root / "untracked"
init(index)
paths = [f"tracked/{i // 1000:02d}/item-{i:06d}.txt" for i in range(50_000)]
oid = git(index, "hash-object", "-w", "--stdin", data=b"base\n").decode().strip()
rows = "".join(f"100644 {oid}\t{path}\n" for path in paths).encode()
git(index, "update-index", "--index-info", data=rows)
git(index, "checkout-index", "-a")
git(index, "update-index", "--refresh")
git(index, "commit", "-m", "large index")
git(index, "worktree", "add", "-b", "linked", str(linked))
for repo in (index, linked):
    for path in paths[:1500]:
        (repo / path).write_bytes(b"changed\nadditional line\n")

init(untracked)
for i in range(12_000):
    path = untracked / f"external/{i // 1000:02d}/new-{i:06d}.txt"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"line\n" * 800)
PY

# Web 和桌面现在共用 Rust 工作区实现。
GIT_TRACE2_EVENT="$CODEXLY_GIT_BENCH_ROOT/service-trace.jsonl" \
  cargo test --manifest-path crates/Cargo.toml -p codexly-service --lib --release --locked \
    performance_baseline_git_status_refresh -- --ignored --nocapture --test-threads=1
```

复测旧实现时，在基线 checkout 中运行同一测试驱动。按场景剔除预热读取后，用 Trace2 的 `cmd_name` 和 `do_read_index` 统计命令和索引读取。
