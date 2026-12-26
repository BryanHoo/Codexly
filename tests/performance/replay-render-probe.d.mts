export function installRenderProbe(): void;

declare global {
  interface Window {
    __codexlyReplayProbe: {
      start(turnId: string): void;
      stop(): { commits: number; renders: number; turnRenders: number };
    };
  }
}
