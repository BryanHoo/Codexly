import { parseElicitationUrl } from "@codexly/protocol";

let nativeOpener: ((url: string) => Promise<void>) | undefined;

export function configureExternalUrlOpener(opener: typeof nativeOpener): void {
  nativeOpener = opener;
}

export async function openExternalUrl(url: string): Promise<void> {
  // 授权链接和插件安装链接都来自外部。两端只允许不带凭据的 HTTP(S)，原生侧再校验一次。
  const target = parseElicitationUrl(url);
  if (!target) throw new Error("Invalid external URL");
  if (nativeOpener) return nativeOpener(target.href);
  window.open(target.href, "_blank", "noopener,noreferrer");
}
