// 仅在 npm 子进程预加载，宿主只接收字节计数。
const maxBytes = 512 * 1024 * 1024;
const { subscribe } = require("node:diagnostics_channel");
const downloads = new Set();
let timer;
let previous;

function publish() {
  let current;
  // 并行下载时展示较大的当前包，百分比使用该包自己的响应长度。
  for (const download of downloads) {
    if (!current || (download.total || download.received) > (current.total || current.received)) {
      current = download;
    }
  }
  const snapshot = current ? current.received + " " + (current.total || 0) : "idle";
  if (snapshot !== previous) {
    previous = snapshot;
    process.stdout.write("CODEXLY_NPM_DOWNLOAD " + snapshot + "\n");
  }
}

// shortcut: 观测 Node HTTP 客户端的 npm tarball 响应，npm 更换传输层时接入相应的事件。
subscribe("http.client.response.finish", ({ request, response }) => {
  if (
    request.method !== "GET" ||
    response.statusCode !== 200 ||
    !/\.tgz(?:\?|$)/i.test(request.path)
  )
    return;
  const length = Number(response.headers["content-length"]);
  const download = {
    received: 0,
    total: Number.isSafeInteger(length) && length > 0 && length <= maxBytes ? length : 0,
  };
  downloads.add(download);
  timer ??= setInterval(publish, 200).unref();
  // 在 HTTP 流接收 Buffer 时计数，保留 push 的返回值和背压，且与响应头的字节口径一致。
  const push = response.push;
  response.push = function (chunk, encoding) {
    if (Buffer.isBuffer(chunk))
      download.received = Math.min(maxBytes, download.received + chunk.length);
    return push.call(this, chunk, encoding);
  };
  response.once("close", () => {
    downloads.delete(download);
    if (downloads.size) return;
    clearInterval(timer);
    timer = undefined;
    publish();
  });
});
