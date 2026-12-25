import { readFileSync } from "node:fs";
import { AgentEventSchema } from "@codexly/protocol";
import { expect, test } from "vitest";

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const inventory = read("docs/internals/rust-backend-inventory.md");

// 只采集清单列表里的协议名，正文中的示例、回执和控制帧不属于这些集合。
function names(heading: string, count: number) {
  const section = inventory.split(heading)[1]?.split(/\n##/u)[0] ?? "";
  const items = section
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("- "))
    .join("\n");
  const result = new Set([...items.matchAll(/`([^`]+)`/gu)].map((match) => match[1]));
  expect(result.size, heading).toBe(count);
  return result;
}

test("ACP 宿主分派方法与冻结清单一致", () => {
  const source = ["host-dispatch", "host-session"]
    .map((file) => read(`packages/provider-acp/src/${file}.ts`))
    .join("\n");
  const methods = [...source.matchAll(/(?:method === |case )"([^"]+)"/gu)];
  const expected = names("## Codexly 私有宿主协议", 76);
  expect(new Set(methods.map((match) => match[1]))).toEqual(expected);
  // 同时约束候选宿主的实际分派表，不能把测试夹具、错误文案中的协议名算作已接入。
  const dispatch =
    read("crates/acp-host/src/transport.rs")
      .split("async fn dispatch(")[1]
      ?.split("fn acknowledge(")[0] ?? "";
  const rust = [...dispatch.matchAll(/"([a-z][a-zA-Z-]*(?:\.[a-zA-Z]+)+)"/gu)];
  expect(new Set(rust.map((match) => match[1]))).toEqual(expected);
});

test("反向目录访问只允许基线内的操作", () => {
  const source = read("crates/service/src/local_catalog/mod.rs");
  const allowed = source.split("operation @ (")[1]?.split("),")[0] ?? "";
  const operations = [...allowed.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
  expect(new Set(operations)).toEqual(names("### 宿主向目录发起的", 20));
});

test("共享事件联合保留全部事件类型", () => {
  const types = AgentEventSchema.anyOf.map((event) => event.properties.type.const);
  expect(types).toHaveLength(30);
  expect(new Set(types)).toEqual(names("## 共享事件契约", 30));
});
