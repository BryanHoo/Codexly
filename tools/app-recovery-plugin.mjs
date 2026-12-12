const recoveryCss = `
  #root:not(:empty) ~ #app-recovery,
  html:lang(en) #app-recovery [lang="zh-CN"],
  html:not(:lang(en)) #app-recovery [lang="en"] { display: none; }
  #app-recovery {
    position: fixed; inset: 0; display: grid; place-content: center;
    color-scheme: light dark; background: Canvas; color: CanvasText;
    padding: 12px; text-align: center; font: 16px/1.5 system-ui, sans-serif;
    animation: app-recovery-delay 5s;
  }
  #app-recovery a {
    display: inline-block; padding: 12px; color: LinkText; text-decoration: underline;
  }
  @keyframes app-recovery-delay { from, to { visibility: hidden; } }
`;

// 恢复入口必须独立于应用脚本、样式包和语言资源，入口下载失败或根节点卸载后仍可用。
export function appRecoveryPlugin(platform = "web") {
  const fileName = "app-recovery.css";
  return {
    name: "codexly-app-recovery",
    generateBundle() {
      // Tauri 会为入口中的 <style> 注入 nonce，使 Diff 的行内网格样式被 CSP 拦截。
      if (platform === "desktop") this.emitFile({ type: "asset", fileName, source: recoveryCss });
    },
    transformIndexHtml(_, { bundle }) {
      return [
        platform === "desktop" && bundle
          ? { tag: "link", attrs: { rel: "stylesheet", href: `/${fileName}` } }
          : { tag: "style", children: recoveryCss },
        {
          tag: "section",
          attrs: { id: "app-recovery", role: "alert" },
          injectTo: "body",
          children: `
            <div lang="zh-CN">页面暂时无法显示<br><a href="">重新加载</a></div>
            <div lang="en">This page is unavailable<br><a href="">Reload</a></div>
          `,
        },
      ];
    },
  };
}
