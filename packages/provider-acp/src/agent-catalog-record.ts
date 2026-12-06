import { AcpAgentInstallError } from "@codexly/core";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import type { AcpStorageLeases } from "./storage-lease.js";
import { AcpAgentRegistrationSchema, isAgentEngine, type AgentEngine } from "@codexly/protocol";
import { Type, type Static } from "@sinclair/typebox";

const Installed = Type.Composite(
  [
    AcpAgentRegistrationSchema,
    Type.Object({
      autoEnablePending: Type.Optional(Type.Literal(true)),
      managed: Type.Optional(
        Type.Object(
          {
            version: Type.String(),
            revision: Type.String({ pattern: "^revision-[0-9a-f-]{36}$" }),
          },
          { additionalProperties: false },
        ),
      ),
    }),
  ],
  { additionalProperties: false },
);
export const CatalogRecordSchema = Type.Union([
  Installed,
  Type.Object(
    { engine: AcpAgentRegistrationSchema.properties.engine, removed: Type.Literal(true) },
    { additionalProperties: false },
  ),
]);
export type Installation = Static<typeof Installed>;
export type CatalogRecord = Static<typeof CatalogRecordSchema>;
export const registered = (record: CatalogRecord | undefined): Installation | undefined =>
  record && !("removed" in record) ? record : undefined;

/** 同一 Agent 的目录记录在跨宿主锁内重读并原子发布，失败时撤销与记录一同发布的文件。 */
export class AcpAgentRecords {
  constructor(
    readonly directory: string,
    private readonly signal: AbortSignal,
    private readonly leases?: AcpStorageLeases,
  ) {}
  async read(engine: AgentEngine): Promise<CatalogRecord | undefined> {
    if (!isAgentEngine(engine)) throw new Error("ACP Agent 标识无效");
    try {
      const file = join(this.directory, `${engine}.json`);
      if ((await stat(file)).size > 512 * 1024)
        throw new AcpAgentInstallError("ACP Agent 配置文件超过大小限制");
      const value: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!Value.Check(CatalogRecordSchema, value) || value.engine !== engine)
        throw new AcpAgentInstallError("ACP Agent 配置文件损坏");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw AcpAgentInstallError.from(error, "读取 ACP Agent 配置失败");
    }
  }
  async write(
    engine: AgentEngine,
    change: (
      current: CatalogRecord | undefined,
    ) => CatalogRecord | undefined | Promise<CatalogRecord | undefined>,
    rollback?: () => Promise<unknown>,
  ): Promise<void> {
    if (!isAgentEngine(engine)) throw new Error("ACP Agent 标识无效");
    await mkdir(this.directory, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
      throw AcpAgentInstallError.from(error, "创建 ACP Agent 配置目录失败");
    });
    const lock = this.leases
      ? undefined
      : await open(join(this.directory, `${engine}.lock`), "wx", 0o600).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new AcpAgentInstallError("ACP Agent 正由另一宿主配置，请重试");
          throw AcpAgentInstallError.from(error, "创建 ACP Agent 安装锁失败");
        });
    const release = this.leases
      ? await this.leases
          .acquire(`agents:${join(this.directory, engine)}`)
          .catch((error: unknown) => {
            throw AcpAgentInstallError.from(error, "获取 ACP Agent 安装锁失败");
          })
      : async () => {
          await lock?.close();
          await rm(join(this.directory, `${engine}.lock`), { force: true });
        };
    const temporary = join(this.directory, `${engine}.${randomUUID()}.tmp`);
    let operation: string | undefined;
    try {
      const value = await change(await this.read(engine));
      if (!value) return;
      this.signal.throwIfAborted();
      operation = "保存 ACP Agent 配置失败";
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.directory, `${engine}.json`));
    } catch (error) {
      try {
        await rollback?.();
      } catch (rollbackError) {
        const failure = AcpAgentInstallError.from(error, operation ?? "准备 ACP Agent 安装失败");
        const detail = AcpAgentInstallError.from(rollbackError, "回滚 ACP Agent 安装失败");
        throw new AcpAgentInstallError(`${failure.message}；${detail.message}`, { cause: failure });
      }
      throw operation ? AcpAgentInstallError.from(error, operation) : error;
    } finally {
      try {
        await rm(temporary, { force: true });
      } finally {
        await release();
      }
    }
  }
}
