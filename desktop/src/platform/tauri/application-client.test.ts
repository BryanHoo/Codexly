import { afterEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../features/projects/project-query-contracts.js";
import { updateNativeCustomBackgrounds } from "./app-storage.js";
import { applicationPerformanceMetrics } from "../../shared/performance/performance-metrics.js";
import { daemonTransport } from "./daemon-transport.js";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class {},
  convertFileSrc: (path: string, protocol: string) => protocol+"://localhost/"+encodeURIComponent(path),
}));

afterEach(() => { invoke.mockReset(); });

function frame(status:number, payload:unknown) {
  const body=new TextEncoder().encode(JSON.stringify(payload));
  const bytes=new Uint8Array(2+body.length);
  new DataView(bytes.buffer).setUint16(0,status);
  bytes.set(body,2);
  return bytes.buffer;
}

it("SDK 通过原始字节传递请求及幂等键，并保留后台冲突错误", async () => {
  invoke.mockResolvedValueOnce(frame(409,{code:"IDEMPOTENCY_CONFLICT",message:"内容已变化",retryable:false}));
  await expect(nativeClient.startTask("项目 / a",{idempotencyKey:"test-key"})).rejects.toMatchObject({
    status:409, code:"IDEMPOTENCY_CONFLICT", message:"内容已变化", retryable:false
  });
  const [cmd,body,args]=invoke.mock.calls[0]!;
  expect(cmd).toBe("daemon_request");
  expect(new TextDecoder().decode(body)).toBe("{}");
  expect(args.headers).toMatchObject({
    "x-request-id":expect.any(String), "x-request-path":"/v1/projects/"+encodeURIComponent("项目 / a")+"/tasks",
    "x-request-method":"POST", "x-request-content-type":expect.stringContaining("application/json"),
    "x-request-idempotency-key":"test-key"
  });
  expect(nativeClient.getTaskAttachmentUrl("p","t","history-image")).toBe("task-attachment://localhost/v1/projects/p/tasks/t/attachments/history-image");
});

it("表单原样保留附件字节与分隔符", async () => {
  const input = new Uint8Array([0,128,13,10,255]);
  const attachment={id:"a", name:"test.bin", size:5, kind:"file", mediaType:"application/octet-stream"};
  invoke.mockResolvedValueOnce(frame(201,{attachment}));
  await expect(nativeClient.uploadAttachment("temporary",{name:attachment.name,content:new File([input],attachment.name),kind:"file"})).resolves.toEqual({attachment});
  const [,body,{headers}]=invoke.mock.calls[0]!;
  expect(headers["x-request-path"]).toBe("/v1/temporary/attachments/file");
  const data=await new Response(body,{headers:{"content-type":headers["x-request-content-type"]}}).formData();
  const uploaded=data.get("attachment");
  if (!(uploaded instanceof File)) throw new Error("Expected upload");
  expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(input);
});

it("无效目标和预先取消的请求不进入 IPC，读取中的取消只撤销对应请求",async()=>{
  await expect(daemonTransport.fetch!("http://elsewhere/v1/health")).rejects.toThrow("Invalid daemon URL");
  await expect(nativeClient.getHealth({signal:AbortSignal.abort()})).rejects.toMatchObject({name:"AbortError"});
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockImplementationOnce(()=>new Promise(()=>{}));
  const controller=new AbortController();
  const pending=nativeClient.getHealth({signal:controller.signal});
  await vi.waitFor(()=>expect(invoke).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toMatchObject({name:"AbortError"});
  expect(invoke).toHaveBeenCalledWith("cancel_native_request",{requestId:invoke.mock.calls[0]![2].headers["x-request-id"]});
});

it("SDK 从相同游标恢复并确认事件，解绑后忽略迟到消息",async()=>{
  invoke.mockImplementationOnce(()=>new Promise(()=>{}));
  const state = vi.fn();
  const onResyncRequired=vi.fn();
  const unsubscribe=nativeClient.subscribeEvents({
    projectId:"p",sessionId:"s",afterSequence:7,onEvent:vi.fn(),onConnectionState:state,onResyncRequired, onTaskViewsReady:send=>send(["history"])
  });
  const [cmd, {path,requestId,onEvent}]=invoke.mock.calls[0]!;
  expect(cmd).toBe("daemon_subscribe");
  expect(path).toBe("/v1/projects/p/events?afterSequence=7&notifications=1");
  onEvent.onmessage({streamId:2,deliveryId:0,data:null});
  onEvent.onmessage({streamId:2,deliveryId:1,timing:[Date.now()-3,5],data:JSON.stringify({version:3,type:"connection.ready",sessionId:"s",latestSequence:7})});
  expect(state).toHaveBeenCalledWith("connected");
  const sample = applicationPerformanceMetrics.snapshot(performance.now());
  expect(sample.ipc.queueHighWatermark).toBe(5);
  expect(sample.enqueueToWebViewMs.count).toBe(1);
  expect(sample.enqueueToWebViewMs.p95).toBeGreaterThanOrEqual(3);
  expect(invoke).toHaveBeenCalledWith("daemon_send", {streamId:2,sequence:1,data:JSON.stringify({taskViews:["history"]})});
  await vi.waitFor(()=>expect(invoke).toHaveBeenCalledWith("acknowledge_runtime_events",{streamId:2,deliveryIds:[1]}));
  unsubscribe();
  expect(invoke).toHaveBeenCalledWith("cancel_native_request",{requestId});
  onEvent.onmessage({streamId:2,deliveryId:2,data:"broken"});
  expect(onResyncRequired).not.toHaveBeenCalled();
});

it("原生壁纸以原始字节和受限元数据传输，不将图片转换为数字数组", async () => {
  const input = new Uint8Array([137,80,78,71,13,10,26,10,0,254,255]);
  const image = {id:"a",name:"山 水.png",createdAt:42,blob:new Blob([input],{type:"image/png"})};
  invoke.mockResolvedValueOnce(frame(200,null));
  await updateNativeCustomBackgrounds(["old"],[image]);
  const [cmd,body,{headers}] = invoke.mock.calls[0]!;
  expect(cmd).toBe("daemon_request");
  expect(headers["x-request-path"]).toBe("/v1/system/backgrounds");
  const data=await new Response(body,{headers:{"content-type":headers["x-request-content-type"]}}).formData();
  expect(data.get("deletedIds")).toBe('["old"]');
  const metadata = data.get("metadata");
  if (typeof metadata !== "string") throw new Error("Expected metadata");
  expect(JSON.parse(metadata)).toEqual({id:"a",name:image.name,createdAt:42,mediaType:"image/png"});
  const uploaded = data.get("image");
  if(!(uploaded instanceof File)) throw new Error("Expected image");
  expect(uploaded.name).toBe("a");
  expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(input);
});
