import type { CodexlyClient } from "@codexly/client";
import type { AppInfoResponse } from "@codexly/protocol";
import {
  diagnosticDetails,
  type FrontendDiagnostic,
} from "@codexly/frontend-core/application-diagnostics";

type BrowserDiagnostic = ReturnType<typeof diagnosticDetails> & { time: string };

export class BrowserDiagnosticBuffer {
  private readonly entries: BrowserDiagnostic[] = [];
  private droppedEntries = 0;

  public record(input: FrontendDiagnostic): void {
    // 不保留应用 context、输入内容或页面 URL；每条与总条数均受限，刷新后清空。
    if (this.entries.length === 100) {
      this.entries.shift();
      this.droppedEntries++;
    }
    this.entries.push({
      time: new Date().toISOString(),
      ...diagnosticDetails(input),
    });
  }

  public snapshot() {
    return {
      logs: this.entries.map((entry) => ({ ...entry })),
      droppedEntries: this.droppedEntries,
    };
  }
}

const browserDiagnostics = new BrowserDiagnosticBuffer();
export const recordFrontendDiagnostic = (input: FrontendDiagnostic): void => {
  browserDiagnostics.record(input);
};

type DiagnosticAppInfo = Pick<AppInfoResponse, "appVersion">;

export async function exportDiagnostics(
  client: Pick<CodexlyClient, "getDiagnostics" | "saveDiagnostics" | "diagnosticsDownloadUrl">,
  appInfo?: DiagnosticAppInfo,
): Promise<{ status: "downloaded"; fileName: string }> {
  const server = await client.getDiagnostics();
  const exportedAt = new Date().toISOString();
  const result = await client.saveDiagnostics({
    application: JSON.stringify(
      {
        version: 1,
        exportedAt,
        manifest: {
          appVersion: appInfo?.appVersion ?? null,
          platform: "web",
        },
        browser: {
          userAgent: navigator.userAgent.slice(0, 512),
          language: navigator.language,
          ...browserDiagnostics.snapshot(),
        },
        server,
      },
      null,
      2,
    ),
  });
  const anchor = document.createElement("a");
  try {
    // 下载仅使用服务端签发的同会话短期标识，由浏览器流式落盘，不创建大 Blob。
    anchor.href = client.diagnosticsDownloadUrl(result.downloadId);
    anchor.download = result.fileName;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
  }
  return { status: "downloaded", fileName: result.fileName };
}
