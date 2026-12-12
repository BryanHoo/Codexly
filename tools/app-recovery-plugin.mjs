// 恢复入口必须独立于应用脚本、样式包和语言资源，入口下载失败或根节点卸载后仍可用。
export function appRecoveryPlugin() {
  return {
    name: "codexly-app-recovery",
    transformIndexHtml() {
      return [
        {
          tag: "style",
          children: `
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
          `,
        },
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
