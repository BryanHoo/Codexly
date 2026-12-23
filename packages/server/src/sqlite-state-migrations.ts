import migrations from "../../protocol/src/sqlite-migrations.json" with { type: "json" };
import schema from "../../protocol/src/local-catalog-schema.json" with { type: "json" };

export type SqliteMigration = Readonly<{
  name: string;
  sql: string;
  version: number;
}>;

// 保留旧仓储作为升级夹具，v30 复用两端已有的目录定义。
export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = migrations.map(
  ({ name, version, sql }) => ({ name, version, sql: sql?.join("\n") ?? schema.sql }),
);
