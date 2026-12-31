export type DownloadWorkbenchBackgroundResponse =
  | Readonly<{ status: "cancelled" }>
  | Readonly<{ status: "saved"; fileName: string }>;
