import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { cpus } from "node:os";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { installRenderProbe } from "./replay-render-probe.mjs";

const workload = "showcase-v2/1280x900/react19";
const lastOutputLine = "replay: layout check 640 passed";
const order = ["a", "b", "b", "a"];

export async function collectBlocks(a, b, rounds, measure) {
  const blocks = [];
  for (let round = 0; round < rounds; round++) {
    const samples = [];
    for (const side of order) samples.push(await measure(side === "a" ? a : b));
    blocks.push(samples);
  }
  return blocks;
}

const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};

export function compareBlocks(aa, ab) {
  if ([aa, ab].some((blocks) => blocks.length < 2 || blocks.some((block) => block.length !== 4))) {
    throw new Error("A/A 与 A/B 各需要至少两组重复测量");
  }
  const metrics = Object.keys(aa[0][0]);
  if (
    !metrics.length ||
    [...aa, ...ab]
      .flat()
      .some(
        (sample) =>
          Object.keys(sample).length !== metrics.length ||
          metrics.some((metric) => !Number.isFinite(sample[metric]) || sample[metric] < 0),
      )
  )
    throw new Error("测量指标不一致");
  const pairDeltas = ([a1, b1, b2, a2], metric) => [
    b1[metric] - a1[metric],
    b2[metric] - a2[metric],
  ];
  const blockDeltas = (blocks, metric) => blocks.map((block) => median(pairDeltas(block, metric)));
  return Object.fromEntries(
    metrics.map((metric) => {
      // 组内平均两对差异抵消线性漂移；A/A 组间最大绝对差作为噪声门槛。
      const noise = Math.max(...blockDeltas(aa, metric).map(Math.abs));
      const deltas = blockDeltas(ab, metric);
      const delta = median(deltas);
      return [metric, { delta, noise, deltas, regression: deltas.every((value) => value > noise) }];
    }),
  );
}

async function runSample(browser, checkout) {
  const child = spawn(process.execPath, [resolve(checkout, "tools/replay-dev.mjs"), "web", "0"], {
    cwd: checkout,
    stdio: ["ignore", "pipe", "inherit", "ipc"],
    windowsHide: true,
  });
  // 每次启动时由系统选端口，任务和附件也有独立目录。只测页面操作。
  const lines = createInterface({ input: child.stdout });
  const ready = Promise.withResolvers();
  lines.on("line", (line) => {
    if (line.startsWith("Replay Web: ")) ready.resolve(line.slice("Replay Web: ".length));
  });
  const exited = once(child, "exit");
  const launchTimeout = setTimeout(() => ready.reject(new Error("Replay Web 启动超时")), 15_000);
  try {
    const url = await Promise.race([
      ready.promise,
      exited.then(([code]) => {
        throw new Error(`Replay Web 提前退出：${code}`);
      }),
    ]);
    return await measure(browser, url);
  } finally {
    clearTimeout(launchTimeout);
    lines.close();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      // IPC 请求退出也适用于 Windows 的 Node 子进程。
      child.send("shutdown", (error) => {
        if (error && child.pid) child.kill();
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}

async function measure(browser, url) {
  const context = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 1280, height: 900 },
  });
  try {
    await context.addInitScript(installRenderProbe);
    const page = await context.newPage();
    let attachmentReads = 0;
    let outputReads = 0;
    let rawCommandOutputOnEventStream = false;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.includes("/attachments/")) attachmentReads++;
      if (path.includes("/command-output/")) outputReads++;
    });
    page.on("websocket", (socket) => {
      if (!new URL(socket.url()).pathname.endsWith("/events")) return;
      socket.on("framereceived", ({ payload }) => {
        const data = String(payload);
        rawCommandOutputOnEventStream ||=
          data.includes("replay: layout check") || data.includes('"command.output_delta"');
      });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Browser.setPermission", {
      permission: { name: "notifications" },
      setting: "denied",
      origin: new URL(url).origin,
    });
    await page.goto(new URL("/p/replay", url).href);
    await page.getByRole("button", { name: "在 Replay 中新建任务", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "任务输入" });
    const model = page.locator("[data-acp-model-trigger]");
    await model.click();
    await page.getByRole("option", { name: /replay.*showcase/i }).click();
    await model.filter({ hasText: /showcase/ }).waitFor();
    await editor.fill("Replay showcase");

    const phase = async (action) => {
      await page.evaluate(() => globalThis.__codexlyReplayProbe.start());
      const start = performance.now();
      await action();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            globalThis.requestAnimationFrame(() =>
              globalThis.requestAnimationFrame(() => resolve()),
            ),
          ),
      );
      const elapsed = performance.now() - start;
      const { commits, renders } = await page.evaluate(() =>
        globalThis.__codexlyReplayProbe.stop(),
      );
      if (commits === 0 || renders === 0) throw new Error("React 探针没有捕获到回合渲染");
      return { commits, renders, elapsed };
    };
    const approval = page.getByRole("button", { name: "允许一次", exact: true });
    const opening = await phase(async () => {
      await page.getByRole("button", { name: "提交", exact: true }).click();
      await approval.waitFor();
    });
    const command = page.getByRole("button", { name: /预览示例命令 ·/ });
    const dialog = page.getByRole("dialog", { name: /预览示例命令/ });
    const close = dialog.getByRole("button", { name: "关闭" });
    const replyComplete = page.getByText("Replay showcase complete", { exact: true });
    const replay = await phase(async () => {
      await approval.click();
      await replyComplete.waitFor();
    });
    if (outputReads || attachmentReads || rawCommandOutputOnEventStream) {
      throw new Error("折叠时收到命令输出");
    }
    await page.getByRole("button", { name: "展开执行过程" }).click();
    const detail = await phase(async () => {
      await command.click();
      await dialog.getByText(lastOutputLine, { exact: false }).waitFor();
    });
    if (attachmentReads !== 1 || outputReads) {
      throw new Error("历史命令详情必须通过独立附件读取");
    }
    await close.click();

    // 第二回合单独检查运行中的订阅生命周期，避免把展开详情的渲染计入折叠基线。
    await editor.fill("Replay live command output");
    await page.getByRole("button", { name: "提交", exact: true }).click();
    await approval.click();
    const activeCommand = command.last();
    await activeCommand.waitFor();
    if (outputReads) throw new Error("当前工具未展开时订阅了日志");
    await activeCommand.click();
    await dialog.getByText("replay: layout check 001 passed", { exact: false }).waitFor();
    await dialog.getByText("replay: layout check 320 passed", { exact: false }).waitFor();
    if (outputReads < 2 || (await replyComplete.count()) !== 1) {
      throw new Error("未在完成前从独立订阅收到后续日志");
    }
    await close.click();
    await dialog.waitFor({ state: "detached" });
    const beforeFinish = outputReads;
    await replyComplete.nth(1).waitFor();
    if (outputReads !== beforeFinish || rawCommandOutputOnEventStream) {
      throw new Error("关闭详情后仍在读取日志，或日志进入了回合事件");
    }
    return {
      approvalCommits: opening.commits,
      approvalRenders: opening.renders,
      approvalMs: opening.elapsed,
      replayCommits: replay.commits,
      replayRenders: replay.renders,
      replayMs: replay.elapsed,
      detailCommits: detail.commits,
      detailRenders: detail.renders,
      detailMs: detail.elapsed,
    };
  } finally {
    await context.close();
  }
}

async function main([mode, ...args]) {
  const [baseline, second, third, fourth, fifth] = args;
  const calibration = mode === "noise";
  const rounds = Number((calibration ? third : fifth) ?? 3);
  if (
    !["noise", "ab"].includes(mode) ||
    !baseline ||
    !second ||
    (!calibration && (!third || !fourth)) ||
    !Number.isInteger(rounds) ||
    rounds < 2
  ) {
    throw new Error(
      "用法：replay-ab.mjs noise <A工作区> <noise.json> [组数]\n" +
        "      replay-ab.mjs ab <A工作区> <B工作区> <noise.json> <report.json> [组数]",
    );
  }
  const a = resolve(baseline);
  const b = calibration ? a : resolve(second);
  const checksum = async (directory, file) =>
    createHash("sha256")
      .update(await readFile(resolve(directory, file)))
      .digest("hex");
  const [fixture, candidateFixture, baselineBuild, baselineHost] = await Promise.all([
    checksum(a, "tools/replay-agent.mjs"),
    checksum(b, "tools/replay-agent.mjs"),
    checksum(a, "dist/web/index.html"),
    checksum(a, "dist/cli.js"),
  ]);
  if (fixture !== candidateFixture) throw new Error("A/B 工作区必须使用相同的 Replay 剧本");
  const browser = await chromium.launch();
  try {
    const environment = {
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model,
      chromium: browser.version(),
      workload,
      fixture,
      baselineBuild,
      baselineHost,
    };
    const noise = calibration ? undefined : JSON.parse(await readFile(third, "utf8"));
    if (
      noise &&
      (noise.baseline !== a || JSON.stringify(noise.environment) !== JSON.stringify(environment))
    ) {
      throw new Error("使用同一机器、基线工作区、浏览器与剧本重新执行 A/A 校准");
    }
    // 预热按构建执行，正式测量每次使用新浏览器上下文和新任务。
    for (const checkout of new Set([a, b])) await runSample(browser, checkout);
    const blocks = await collectBlocks(a, b, rounds, (checkout) => runSample(browser, checkout));
    const metrics = noise ? compareBlocks(noise.blocks, blocks) : compareBlocks(blocks, blocks);
    const report = { environment, baseline: a, candidate: b, order, blocks, metrics };
    await writeFile(calibration ? second : fourth, JSON.stringify(report, null, 2) + "\n");
    console.table(metrics);
    // 持续超出 A/A 的次数增长才中断。带探针耗时保留作诊断。
    if (
      !calibration &&
      Object.entries(metrics).some(([name, result]) => !name.endsWith("Ms") && result.regression)
    ) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
