import type { SqliteDatabaseDiagnostics } from "@codexly/server";

export const STATE_DATABASE = "state-v2.sqlite3";

export function assertDatabaseDiagnostics(diagnostics: SqliteDatabaseDiagnostics): void {
  if (!diagnostics.writable) {
    throw new Error("SQLite database is not writable");
  }
  if (diagnostics.migrationVersion !== 35) {
    throw new Error("SQLite migrations are not applied");
  }
  if (diagnostics.integrityCheck !== "ok") {
    throw new Error(`SQLite integrity_check failed: ${diagnostics.integrityCheck}`);
  }
  if (diagnostics.journalMode.toLocaleLowerCase() !== "wal") {
    throw new Error(`SQLite journal_mode must be WAL; found ${diagnostics.journalMode}`);
  }
  if (
    !diagnostics.foreignKeys ||
    diagnostics.synchronous !== "full" ||
    diagnostics.busyTimeout !== 5_000
  ) {
    throw new Error("SQLite PRAGMA configuration is invalid");
  }
}
