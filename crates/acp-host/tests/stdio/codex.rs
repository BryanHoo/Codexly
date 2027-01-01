use super::*;

// 真实进程边界下只接受 App Server 握手和方法，任何 ACP 请求都会让测试失败。
pub(super) fn register(dir: &Path, mode: &str) -> Value {
    std::fs::create_dir_all(dir).unwrap();
    let fixture = dir.join("app server.mjs");
    std::fs::write(&fixture,r#"
import {createInterface} from 'node:readline';
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
const [mode,log]=process.env.TEST_MODE?[process.env.TEST_MODE,process.env.TEST_LOG]:process.argv.slice(2);
if(process.argv.at(-1)!=="app-server"||process.env.CODEXLY_LAN_PASSWORD)process.exit(88);
const send=(msg)=>console.log(JSON.stringify(msg));
let ready=false,n=0,current,collab;
const lines=createInterface({input:process.stdin});
if(mode==="resume-drain")lines.once("close",()=>{
   appendFileSync(log,"draining\n");
   setTimeout(()=>appendFileSync(log,"released\n"),350);
});
for await(const line of lines){
 const {id,method,params}=JSON.parse(line);
 if(method===undefined&&mode==="live"){
   const {result,error}=JSON.parse(line);
   if(id==="child-approval"){
     if(result?.decision!=="decline")process.exit(13);
     const child=(method,p)=>send({method,params:{threadId:"leaf",turnId:"sub-turn",...p}});
     child("item/agentMessage/delta",{itemId:"reply",delta:"子"});
     child("item/completed",{item:{type:"agentMessage",id:"reply",text:"子回复"}});
     child("turn/completed",{turn:{id:"sub-turn",status:"completed"}});
     continue;
   }
   const valid=id==="stale"?!!error:
     id===1?result?.decision==="accept":
     id==="1"?result?.decision==="decline":
     id===2?result?.scope==="turn"&&result.permissions?.network==null&&result.permissions?.fileSystem?.entries[0]?.path?.path==="/tmp/file":
     id===3?result?.answers?.env?.answers[0]==="开发"&&result.answers.note.answers[0]==="本地":
     id===4?result?.action==="accept"&&result.content?.go===true:false;
   if(!valid)process.exit(12);
   if(id===4)send({method:"serverRequest/resolved",params:{threadId:current.threadId,requestId:"withdraw"}});
   if(++current.count===6)send({method:"turn/completed",params:{threadId:current.threadId,turn:{id:current.turnId,status:"completed"}}});
   continue;
 }

 if(method!=="initialized")appendFileSync(log,method+"\n");
 const ok=result=>send({id,result});
 const fail=()=>send({id,error:{code:-32603,message:"private test-key"}});
 if(method==="initialize"){
   if(params.protocolVersion || !params.capabilities?.experimentalApi) process.exit(1);
   if(mode==="v2"){fail();continue}
   if(mode==="hang"){appendFileSync(log+".pid",String(process.pid));continue;}
   if(mode.startsWith("resume-pool"))appendFileSync(log+".launch",process.cwd()+"\n");
   if(mode==="resume-pool-hold")while(!existsSync(log+".release"))await new Promise(r=>setTimeout(r,10));
   ok({userAgent:"codexly/0.180.0 (fixture)"});
 }else if(method==="initialized")ready=true;
 else if(!ready)process.exit(2);
// 通过真实进程管道验证恢复错误分类、审批隔离和旧供应商路由。所有标识均使用 App Server 的字段。
 else if(mode.startsWith("resume") && ["thread/resume","thread/start","thread/read"].includes(method)){
   const creating=method==="thread/start",reading=method==="thread/read";
   const threadId=creating?(mode==="resume-route"?"fresh":mode==="resume-pool-duplicate"?"active":mode.startsWith("resume-pool")?"new-"+process.pid+"-"+ ++n:"hidden-session"):params.threadId;
   const invalid=(message,data)=>send({id,error:{code:-32600,message,data}});
   const mismatch=provider=>invalid("mismatch",{type:"modelProviderMismatch",threadId,modelProvider:provider});
   if(mode==="resume-fail"){fail();continue}

   if(mode.startsWith("resume-busy")&&threadId!=="sibling"){
     invalid("busy",{reason:"thread_active_writer",threadId:mode==="resume-busy-other"?"other":threadId});continue
   }
   if(mode.startsWith("resume-missing") && threadId==="lost"){
     if(mode==="resume-missing-auth-resume")invalid("not signed in");
     else invalid("no rollout found for thread id "+(mode==="resume-missing-other"?"other":threadId));
     continue
   }
   if(mode.startsWith("resume-deny-")){
     invalid("This chat uses model provider “previous”, which is no longer configured.",{type:mode==="resume-deny-policy"?"modelProviderPolicyConflict":"modelProviderNotConfigured",threadId:mode==="resume-deny-other"?"other":threadId,modelProvider:"previous"});continue
   }
   if(mode==="resume-missing-auth"&&creating){invalid("not signed in");continue}
   if(mode==="resume-missing-overload"&&creating){send({id,error:{code:-32001,message:"Server overloaded; retry later."}});continue}
   if(mode==="resume-missing-unknown"&&creating){fail();continue}
   if(mode==="resume-branch"&&reading){
     if(process.env.TEST_SOURCE_FAILURE==="cancel"){appendFileSync(log,"loading source\n");continue}
     ok({thread:{id:threadId,historyMode:"paginated"}});
     continue;
   }
   if(reading){
     const items=["resume-evicted","resume-route"].includes(mode)?[{type:"userMessage",id:"old",content:[{type:"text",text:"重复问题"}]},{type:"agentMessage",text:"first",id:"r"}]:[];
     ok({thread:{id:threadId,historyMode:"legacy",turns:params.includeTurns&&items.length?[{id:"prior",status:"completed",items}]:[]}});
     continue;
   }
   const config=params.config;
   if(config.thread_unload_delay_secs!==0 || params.runtimeWorkspaceRoots[0]!==params.cwd)process.exit(95);
   if(mode==="resume-isolated"){
     const target=readFileSync(log+".target","utf8");
     if(!params.modelProvider){mismatch(target);continue;}
     const home=process.env.CODEX_HOME,raw=readFileSync(home+"/config.toml","utf8");
     appendFileSync(log+".homes",home+"\n");
     if(params.modelProvider!==target||raw.includes("old.example")||raw.includes("secret")||!raw.includes("current.example")||readFileSync(home+"/sessions/history","utf8")!=="keep")process.exit(93);
     if(target==="openai"){
       if(process.env.CODEX_API_KEY||process.env.OPENAI_API_KEY||JSON.parse(readFileSync(home+"/auth.json","utf8")).OPENAI_API_KEY!=="secret-current")process.exit(94);
     }else if(process.env.CODEXLY_PROVIDER_TOKEN!=="secret-current")process.exit(95);
   }
   if(mode==="resume-route"){
     if(config.model_reasoning_effort!=="high")process.exit(95);
     if(creating){
       if(params.modelProvider||Object.keys(config).length!==2)process.exit(96);
     }else{
       if(!params.modelProvider){mismatch("previous");continue;}
       const p=config.model_providers.previous;
       if(params.modelProvider!=="previous"||config.model_provider!=="previous"||p.base_url!=="https://current.example/v1"||p.requires_openai_auth||JSON.stringify(config).includes("secret")||process.env[p.env_key]!=="secret-key"||process.env[p.env_http_headers["X-Test"]]!=="secret-header")process.exit(93);
     }
   }
   if(mode==="resume-pool-provider"){
     const home=process.env.CODEX_HOME,raw=readFileSync(home+"/config.toml","utf8");
     const provider=params.modelProvider??raw.match(/^model_provider = "([^"]+)"/m)?.[1];
     if(threadId==="old"&&provider!=="OpenAI"){mismatch("OpenAI");continue}
     if(creating&&(params.modelProvider||Object.keys(config).length!==1))process.exit(96);
     if(provider==="OpenAI"&&(config.model_provider!=="OpenAI"||!raw.includes("current.example")||raw.includes("other.example")||raw.includes("secret")||process.env.CODEXLY_PROVIDER_TOKEN!=="current-secret"))process.exit(97);
     if(provider==="OpenAI")appendFileSync(log+".homes",home+"\n");
     appendFileSync(log+".ids",provider+"\n");
   }
   if(mode==="resume-missing"&&creating&&params.model!=="beta")process.exit(86);
   ok({thread:{id:threadId,cwd:params.cwd},model:params.model??"alpha",sandbox:{type:"readOnly"},activePermissionProfile:{id:params.permissions},reasoningEffort:"low"});
 }
 else if(method==="thread/turns/list"&&mode==="resume-branch"){
   ok({data:[{id:"source-turn",itemsView:"full",status:"completed",items:[{type:"agentMessage",id:"first",text:"首条"}]}]});
 }
 else if(method==="thread/fork"&&mode==="resume-branch"){
   if(params.threadId!=="hidden-session"||params.lastTurnId!=="source-turn"||params.permissions!==":read-only")process.exit(27);
   const type=process.env.TEST_SOURCE_FAILURE==="config"?"workspaceWrite":"readOnly";
   ok({thread:{id:"forked",forkedFromId:params.threadId,cwd:params.cwd},model:"alpha",sandbox:{type},reasoningEffort:"low"});
 }
 else if(method==="thread/settings/update"&&mode.startsWith("resume"))ok({});
 else if(method==="turn/start"&&mode.startsWith("resume")){
   const text=params.input[0].text,threadId=params.threadId,turnId="t-"+ ++n;
   const event=(method,p)=>send({method,params:{threadId,turnId,...p}});
   if((mode==="resume-missing"||mode==="resume-evicted")&&(threadId!=="hidden-session"||text!=="第一条"))process.exit(86);
   ok({turn:{id:turnId}});
   event("item/completed",{item:{type:"userMessage",id:"user-"+text,content:params.input}});
   event("item/completed",{item:{type:"agentMessage",id:"r-"+text,text}});
   if(text==="first"||mode==="resume-steer-change")continue;
   const failed=text==="限流";
   event("turn/completed",{turn:{id:turnId,status:failed?"failed":"completed",error:failed?{message:"429 Too Many Requests"}:null}});
 }
 else if(method==="thread/read"&&mode==="live"){
   ok({thread:{id:params.threadId,historyMode:"paginated",status:{type:"idle"}}});
 }
 else if(method==="thread/turns/list"&&mode==="live"){
   if(params.threadId!=="root"||params.itemsView!=="full"||params.sortDirection!=="desc")process.exit(24);
   const data=["二","一"].map((text,index)=>({id:"turn"+(2-index),itemsView:"full",status:"completed",items:[
     {type:"userMessage",id:"user-"+text,content:[{type:"text",text}]},
     {type:"agentMessage",id:"msg-"+text,text:"收到"+text}
   ]}));
   if(existsSync(log+".newer"))data.unshift({id:"turn3",items:[{type:"userMessage",id:"different"}]});
   if(existsSync(log+".duplicate"))data.push({...data[1],id:"other"});
   ok({data});
 }
 else if(method==="thread/backgroundTerminals/list"&&mode==="live")ok({data:existsSync(log+".busy")?[{id:"x"}]:[]});
 else if(method==="thread/revert"&&mode==="live"){
   if(params.threadId!=="root"||params.beforeTurnId!=="turn2")process.exit(25);
   send({method:"thread/reverted",params:{threadId:params.threadId}});
   ok({thread:{id:"root",status:{type:"idle"}}});
 }
 else if(method==="thread/fork"&&mode==="live"){
   if(params.threadId!=="root"||!params.excludeTurns||!params.deferGoalContinuation||params.permissions!==":read-only"||params.lastTurnId!=="turn1"||params.runtimeWorkspaceRoots[0]!==params.cwd)process.exit(26);
   ok({thread:{id:"branch",forkedFromId:"root",cwd:params.cwd},model:"alpha",sandbox:{type:"readOnly"},reasoningEffort:"low"});
 }
 else if((method==="thread/start"||method==="thread/resume")&&mode==="live"){
   if(params.config?.thread_unload_delay_secs!==0||params.runtimeWorkspaceRoots[0]!==params.cwd)process.exit(7);
   if(method==="thread/resume"&&params.threadId!=="root")process.exit(8);
   ok({thread:{id:"root",sessionId:"different",cwd:params.cwd},model:"alpha",sandbox:{type:"readOnly"},reasoningEffort:"low"});
 }else if(method==="thread/settings/update"&&mode==="live"){collab=params.collaborationMode?.mode;ok({})}
 else if((method==="thread/compact/start"||method==="review/start")&&mode==="live"){
   const threadId=params.threadId,turnId="command"+ ++n;
   const event=(method,p)=>send({method,params:{threadId,turnId,...p}});
   const turn={id:turnId,status:"inProgress"};
   if(method==="review/start"){
     if(params.delivery!=="inline"||params.target.type!=="baseBranch"||params.target.branch!=="main")process.exit(23);
     ok({turn,reviewThreadId:threadId});
     event("item/completed",{item:{type:"enteredReviewMode",id:"before",review:"main"}});
     event("item/completed",{item:{type:"exitedReviewMode",id:"after",review:"审查完成"}});
     event("item/completed",{item:{type:"agentMessage",id:"message",text:"审查完成"}});
   } else {
     event("turn/started",{turn});
     ok({});
     event("item/started",{item:{type:"contextCompaction",id:"c"}});
     event("item/completed",{item:{type:"contextCompaction",id:"c"}});
   }
   event("turn/completed",{turn:{id:turnId,status:"completed"}});
 }
 else if(method==="mcpServerStatus/list")ok({data:[{name:"test",authStatus:"oauth",httpUrl:"private"}]});
 else if(method==="config/mcpServer/reload")ok({});
 else if(method==="thread/goal/get"&&mode==="live"){
   ok({goal:{threadId:params.threadId,objective:"历史目标",status:"budgetLimited",createdAt:1700000000,updatedAt:1700000012,tokenBudget:100,tokensUsed:100,timeUsedSeconds:8}});
 }
 else if(method==="thread/goal/set"&&mode==="live"){
   if(params.origin!=="user"||params.threadId!=="root")process.exit(18);
   const {status,threadId}=params,turnId="auto-"+ ++n;
   const goal={threadId,objective:params.objective??"检查结果",status,createdAt:1700000000,updatedAt:1700000012,tokenBudget:null,tokensUsed:21,timeUsedSeconds:4};
   send({method:"thread/goal/updated",params:{threadId,goal}});
   ok({goal});
   if(status==="active"){
     const event=(method,p)=>send({method,params:{threadId,turnId,...p}});
     event("turn/started",{turn:{id:turnId,status:"inProgress"}});
     event("item/completed",{item:{type:"agentMessage",id:"a",text:"自主执行"}});
     event("turn/completed",{turn:{id:turnId,status:"completed"}});
   }
 }
 else if(method==="thread/goal/clear"&&mode==="live"){
   if(params.origin!=="user"||params.threadId!=="root")process.exit(19);
   send({method:"thread/goal/cleared",params:{threadId:params.threadId}});
   ok({cleared:true});
 }
 else if(method==="thread/unsubscribe"){
   ok({status:"unsubscribed"});
   send({method:"thread/closed",params:{threadId:params.threadId}});
 }
 else if(method==="turn/start"&&mode==="live"){
   if(!["root","branch"].includes(params.threadId)||!params.clientUserMessageId)process.exit(9);
   const text=params.input[0].text,turnId="turn"+ ++n,threadId=params.threadId;
   current={turnId,threadId};
   const event=(method,p)=>send({method,params:{threadId,turnId,...p}});
   event("turn/started",{turn:{id:turnId,status:"inProgress"}});
   ok({turn:{id:turnId,status:"inProgress"}});
   if(text.startsWith("<send_user_message_question_reply>")){
     if(!text.includes("选项外")||!text.includes("补充"))process.exit(62);
     event("item/completed",{item:{id:"response-user",type:"userMessage",content:params.input}});
     event("item/completed",{item:{id:"answered",type:"agentMessage",text:"已读回答"}});
     event("turn/completed",{turn:{id:turnId,status:"completed"}});
     continue;
   }
   event("item/completed",{item:{id:"user-"+text,type:"userMessage",content:params.input}});
   event("item/agentMessage/delta",{threadId:"other",itemId:"private",delta:"private"});
   event("item/agentMessage/delta",{itemId:"msg-"+text,delta:"收到"});
   event("item/completed",{item:{id:"msg-"+text,type:"agentMessage",text:"收到"+text}});
   event("thread/tokenUsage/updated",{tokenUsage:{last:{totalTokens:12,outputTokens:3},modelContextWindow:5000}});
   if(text==="异步"||text==="收尾答复"){
     current.racing=text==="收尾答复";
     const ask=(id)=>event("item/completed",{item:{id,type:"agentMessage",delivery:"async",text:"请确认",questions:[{title:"选一个",options:["甲","乙"]},{title:"说明",options:null}]}});
     ask("ask-1");ask("ask-2");
     event("item/completed",{item:{id:"still-running",type:"agentMessage",text:"继续工作"}});
     current.timer=setTimeout(()=>event("turn/completed",{turn:{id:turnId,status:"failed"}}),4000);
     continue;
   }
   if(text==="制定计划"){
     event("item/plan/delta",{itemId:"proposal",delta:"更新"});
     event("item/completed",{item:{type:"plan",id:"proposal",text:"更新文档"}});
   }
   if(text==="Implement the approved plan."){
     if(collab!=="default")process.exit(82);
     event("item/completed",{item:{type:"agentMessage",id:"done",text:"已执行"}});
   }
   if(text==="子任务"){
     const started=(id,parentThreadId,spawn)=>send({method:"thread/started",params:{thread:{id,parentThreadId,source:{subAgent:{thread_spawn:{parent_thread_id:spawn}}},agentNickname:"审查员",status:{type:"active"}}}});
     started("stranger",threadId,"other");
     event("turn/started",{threadId:"stranger",turn:{id:turnId}});
     event("item/completed",{threadId:"stranger",item:{type:"agentMessage",id:"bad",text:"private"}});
     started("leaf",threadId,threadId);
     event("turn/started",{threadId:"leaf",turnId:"sub-turn",turn:{id:"sub-turn"}});
     event("item/completed",{item:{type:"collabAgentToolCall",tool:"spawnAgent",id:"call",prompt:"检查",senderThreadId:threadId,receiverThreadIds:["leaf"],agentsStates:{leaf:{status:"running"}}}});
     send({id:"child-approval",method:"item/commandExecution/requestApproval",params:{threadId:"leaf",turnId:"sub-turn",itemId:"ls",command:"ls",cwd:process.cwd()}});
     event("serverRequest/resolved",{requestId:"child-approval"});
     event("turn/completed",{turn:{id:turnId,status:"completed"}});
     continue;
   }
   if(text==="审批"){
     const ask=(id,method,p)=>send({id,method,params:{threadId,turnId,itemId:"tool-"+id,...p}});
     current.count=0;
     ask("stale","item/commandExecution/requestApproval",{turnId:"other",command:"private"});
     ask("withdraw","item/fileChange/requestApproval",{grantRoot:"/other"});
     ask(1,"item/commandExecution/requestApproval",{command:"pwd",cwd:process.cwd(),availableDecisions:["accept",{acceptWithExecpolicyAmendment:{execpolicy_amendment:["pwd"]}},"decline"]});
     ask("1","item/fileChange/requestApproval",{grantRoot:"/tmp/file",reason:"write"});
     ask(2,"item/permissions/requestApproval",{cwd:process.cwd(),permissions:{network:{enabled:true},fileSystem:{entries:[{access:"read",path:{type:"path",path:"/tmp/file"}}]}}});
     ask(3,"item/tool/requestUserInput",{isBlocking:true,questions:[{header:"环境",question:"选择环境",id:"env",options:[{label:"开发",description:"本机"}]},{header:"备注",question:"输入备注",id:"note",isSecret:true}]});
     ask(4,"mcpServer/elicitation/request",{serverName:"demo",mode:"form",message:"继续？",requestedSchema:{properties:{go:{type:"boolean"}},required:["go"]}});
     continue;
   }
   if(text==="等待"){
     event("item/agentMessage/delta",{itemId:"partial",delta:"中断前的部分回答"});
     continue;
   }
   event("turn/completed",{turn:{id:"other",status:"failed"}});
   event("turn/completed",{turn:{id:turnId,status:"completed",error:null}});
 }
 else if(method==="turn/interrupt"&&mode==="live"){
   if(params.turnId!==current.turnId)process.exit(10);
   ok({});
   send({method:"turn/completed",params:{threadId:current.threadId,turn:{id:current.turnId,status:"interrupted"}}});
 }
 else if(method==="turn/steer"&&mode==="live"){
   if(params.expectedTurnId!==current.turnId)process.exit(11);
   if(current.timer){
     clearTimeout(current.timer);
     const reply=params.input[0].text;
     const data=JSON.parse(reply.split("\n")[1]);
     if(data.length!==2 ||data[0].answer!=="选项外"||data[1].answer!=="补充"||data[1].question!=="说明"||
        data[0].questionItemId!==JSON.stringify(["request_user_input_async","ask-1",0]))process.exit(64);
     if(current.racing)send({id,error:{code:-32600,message:"no active turn to steer"}});
     else {
       ok({turnId:current.turnId});
       send({method:"item/completed",params:{threadId:current.threadId,turnId:current.turnId,item:{id:"response-user",type:"userMessage",content:params.input}}});
     }
     send({method:"turn/completed",params:{threadId:current.threadId,turn:{id:current.turnId,status:"completed"}}});
     continue;
   }
   ok({turnId:current.turnId});
 }
 else if(method==="thread/start" && mode.startsWith("generate")){
   if(!params.ephemeral||params.model!=="beta"||params.sandbox!=="read-only"||params.approvalPolicy!=="never")process.exit(5);
   ok({thread:{id:"temp",ephemeral:mode!=="generate-persistent"},sandbox:{type:mode==="generate-unsafe"?"dangerFullAccess":"readOnly"}});
 }
 else if(method==="turn/start" && mode.startsWith("generate")){
   if(params.threadId!=="temp"||params.input[0].type!=="text"||params.effort!=="high")process.exit(6);
   const field=params.outputSchema.required[0];
   const finish=(threadId,text)=>send({method:"item/completed",params:{threadId,turnId:"run",item:{type:"agentMessage",id:"reply",text}}});
   finish("other","private");
   ok({turn:{id:"run"}});
   if(mode==="generate-cancel")continue;
   finish("temp",JSON.stringify({[field]:field==="title"?"生成 标题。":"feat: 变更"}));
   send({method:"turn/completed",params:{threadId:"temp",turn:{id:"run",status:mode==="generate-fail"?"failed":"completed"}}});
 }
 else if(method==="turn/interrupt"&&mode==="generate-cancel")ok({});
 else if(method==="thread/read"&&mode.startsWith("replay")){
   if(mode==="replay-followups"){
     ok({thread:{id:params.threadId,historyMode:"paginated",parentThreadId:params.threadId==="hidden-session"?null:"hidden-session"}});
     continue;
   }
   if(mode==="replay-tree"){
     const parentThreadId=params.threadId==="leaf"?"replay-tree":"other";
     ok({thread:{id:params.threadId,parentThreadId,historyMode:"paginated",agentNickname:"审查员"}});
     continue;
   }
   const user={id:"u",type:"userMessage",content:[{type:"text",text:"首条消息"}]};
   const done={id:"legacy-reply",type:"agentMessage",text:"旧回答"};
   const approval={type:"userMessage",id:"internal",clientId:"codex-acp:plan-implementation:old",content:[{type:"text",text:"Implement the approved plan."}]};
   ok({thread:{id:params.threadId,historyMode:mode==="replay-legacy"?"legacy":"paginated",turns:params.includeTurns?[
     {id:"t",items:[user,done]},
     {id:"next",items:[approval,{...done,id:"done",text:"执行结果"}]},
     {id:"manual",items:[{...approval,clientId:null,id:"manual-text"},{...done,id:"manual-reply"}]}
   ]:[]}});
 }
 else if(method==="thread/turns/list"&&mode.startsWith("replay")){
   if(params.sortDirection!=="asc"||params.itemsView!=="full")process.exit(7);
   const user=(id,text)=>({type:"userMessage",id,content:[{type:"text",text}]});
   if(mode==="replay-followups"){
     const data=params.threadId==="hidden-session"?["leaf","leaf2"].map((agentThreadId,index)=>({
       id:"turn-"+index,status:"completed",items:[user("u"+index,index?"继续":"检查"),
         {type:"subAgentActivity",id:"notice-"+index,agentPath:"/root/check",kind:"completed",agentThreadId}]
     })):[{id:"child",status:"completed",items:[{type:"agentMessage",id:"reply",text:"子回复"}]}];
     ok({data});continue;
   }
   if(mode==="replay-tree"){
     const items=params.threadId==="replay-tree"?[
       user("u1","首条消息"),
       {type:"collabAgentToolCall",tool:"spawnAgent",id:"call",prompt:"检查",senderThreadId:params.threadId,receiverThreadIds:["leaf"],agentsStates:{leaf:{status:"running"}}},
       {type:"subAgentActivity",id:"a",agentPath:"/root/check",kind:"completed",agentThreadId:"leaf"},
       {type:"subAgentActivity",id:"b",agentPath:"/root/wrong",kind:"completed",agentThreadId:"stranger"},
     ]:[{type:"agentMessage",id:"reply",text:params.threadId==="leaf"?"子回复":"private"}];
     ok({data:[{id:"t1",status:"completed",items}]});
     continue;
   }
   const first={id:"t1",itemsView:"full",status:"completed",startedAt:1700000000,items:[
     user("u1","首条消息"),{type:"reasoning",id:"r",summary:["摘要"],content:["private"]},
     {type:"commandExecution",id:"tool",command:"echo ok",cwd:process.cwd(),aggregatedOutput:"ok",status:"completed"},
     {type:"fileChange",id:"patch",changes:[{path:"test.rs",kind:{type:"add"},diff:"fn f() {}"}],status:"completed"},
     {type:"agentMessage",id:"reply",text:"回答"}
   ]};
   const second={id:"t2",itemsView:"full",status:"interrupted",items:[user("u2","第二条消息")]};
   if(params.cursor&&mode==="replay-fail")fail();
   else ok({data:[params.cursor?second:first],nextCursor:params.cursor?null:"next"});
 }
 else if(method==="thread/list"&&mode!=="normal"&&mode!=="settings")ok({data:[]});
 else if(method==="thread/list"){
   if(params.useStateDbOnly!==true || params.modelProviders.length!==0)process.exit(4);
   const a={id:"native",sessionId:"different",cwd:process.cwd(),name:"原生会话",source:"vscode",updatedAt:1678901234};
   if(!params.cursor)ok({data:[a,{...a,id:"child",parentThreadId:"native"}],nextCursor:"next"});
   else ok({data:[{...a,name:"重复"},{...a,id:"secret",ephemeral:true}],nextCursor:null});
 }
 else if(method==="config/read")ok({config:{model:"alpha",model_reasoning_effort:"low",sandbox_mode:"read-only",approval_policy:"on-request",model_provider:"openai"}});
 else if(method==="configRequirements/read")ok({requirements:{allowedSandboxModes:["read-only","workspace-write"],allowedApprovalsReviewers:["user"]}});
 else if(method==="permissionProfile/list")ok({data:[{id:":read-only",allowed:true},{id:":workspace",allowed:true},{id:":danger-full-access",allowed:false}]});
 else if(method==="collaborationMode/list")ok({data:[{mode:"plan",name:"Plan"},{mode:"default",name:"Default"}]});
 else if(method==="model/list"&&mode==="settings-no-models")fail();
 else if(method==="model/list"){
   if(mode==="snapshot-edit"&&!existsSync(process.env.CODEX_HOME+"/auth.json"))appendFileSync(process.env.CODEX_HOME+"/auth.json","{}");
   const name=params.cursor?"beta":"alpha",effort=params.cursor?"high":"low";
   ok({data:[{id:name,model:name,displayName:name,isDefault:!params.cursor,description:"fixture",supportedReasoningEfforts:[{reasoningEffort:effort,description:effort}],defaultReasoningEffort:effort}],nextCursor:params.cursor?null:"two"});
 }
 else if(method==="skills/list"&&mode.startsWith("resume-pool")){
   const cwd=params.cwds[0];
   const name=cwd.endsWith("workspace")?"cache":readFileSync(cwd+"/marker","utf8");
   ok({data:[{cwd,skills:[{name,description:"test",enabled:true}]}]});
 }
 else if(method==="skills/list")ok({data:[{cwd:params.cwds[0],skills:[{name:"build",description:"Build",enabled:true,path:"private"},{name:"unused",description:"Disabled",enabled:false}]}]});
 else if(method==="account/read"&&(mode==="device"||mode==="insecure-login"))ok({account:null,requiresOpenaiAuth:true});
 else if(method==="account/login/cancel")ok({status:"canceled"});
 else if(method==="account/login/start"&&mode==="insecure-login"){
   const url="http://login.example.test/private";
   ok({type:params.type,loginId:"one",authUrl:url,verificationUrl:url,userCode:"ABC-123"});
 }
 else if(method==="account/login/start"&&mode==="device"){
   if(params.type!=="chatgptDeviceCode")process.exit(3);
   ok({type:params.type,loginId:"one",verificationUrl:"https://login.example.test/",userCode:"ABC-123"});
   send({method:"account/login/completed",params:{loginId:"another",success:false}});
   send({method:"account/login/completed",params:{loginId:"one",success:true}});
 }
 else if(method==="account/read")ok({account:{type:"chatgpt",email:"me@example.test",planType:"plus",workspaceName:"work",token:"private"},requiresOpenaiAuth:true});
 else if(method==="account/login/start"){
   if(mode==="fail"||params.apiKey!=="test-key"||params.type!=="apiKey"){fail();continue}
   send({method:"account/login/completed",params:{loginId:"other",success:false}});
   ok({type:"apiKey"});
   send({method:"account/login/completed",params:{loginId:null,success:true}});
 }else if(method==="account/logout")ok({});
 else fail();
}
"#).unwrap();
    let registration = json!({"engine":"codex","name":"Codex","command":node_executable(),
        "args":[fixture,"app-server"],"enabled":true,"env":{"TEST_MODE":mode,"TEST_LOG":dir.join("methods")}});
    std::fs::write(dir.join("codex.json"), registration.to_string()).unwrap();
    registration
}

#[cfg(unix)]
#[tokio::test]
async fn manual_registration_uses_stdio_and_never_starts_a_legacy_adapter() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    let mut record = register(&dir, "normal");
    let file = dir.join("codex.json");
    let bin = root.path().join("bin space");
    std::fs::create_dir_all(&bin).unwrap();
    let cli = bin.join("codex");
    let trap = bin.join("codex-acp");
    let entry = bin.join("node_modules/@agentclientprotocol/codex-acp/dist/index.js");
    std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
    std::fs::write(
        &entry,
        r#"require("fs").appendFileSync(process.env.TEST_LOG, "legacy\n");process.exit(73)"#,
    )
    .unwrap();
    for program in [&trap, &bin.join("npx")] {
        std::fs::write(
            program,
            "#!/bin/sh\necho legacy >> \"$TEST_LOG\"\nexit 73\n",
        )
        .unwrap();
        std::fs::set_permissions(program, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    std::fs::write(
        &cli,
        r#"#!/bin/sh
echo launch >> "$TEST_LOG"
[ "$#" = 1 ] && [ "$1" = app-server ] || exit 74
exec "$TEST_NODE" "$TEST_SCRIPT" "$@"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    record["env"]["TEST_NODE"] = json!(node_executable());
    record["env"]["TEST_SCRIPT"] = record["args"][0].clone();
    let mut peer = Peer::new(root.path());
    for (command, args) in [
        (json!("codex"), json!([])),
        (json!(cli), json!([])),
        (json!(cli), json!(["--acp"])),
        (json!(cli), json!(["app-server"])),
        (json!("codex-acp"), json!([])),
        (json!(trap), json!([])),
        (
            json!("npx"),
            json!(["-y", "@agentclientprotocol/codex-acp@2.18.0"]),
        ),
        (json!(node_executable()), json!([entry])),
        (
            json!(node_executable()),
            json!([bin.join("node_modules/@agentclientprotocol/codex-acp/index.js")]),
        ),
        (
            json!(node_executable()),
            json!([record["env"]["TEST_SCRIPT"]]),
        ),
    ] {
        record["command"] = command;
        record["args"] = args;
        let saved = record.to_string();
        std::fs::write(&file, &saved).unwrap();
        let page = peer
            .agents(&db, "agent.inspect", json!({"engine":"codex"}))
            .await;
        assert_eq!(
            page["result"]["authStatus"]["kind"], "account",
            "{page} {record}"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), saved);
    }
    // 旧适配器允许 CODEX_PATH 使用 PATH 中的程序名，保留用户指定的查找范围。
    std::fs::hard_link(&cli, bin.join("codex-local")).unwrap();
    record["env"]["PATH"] = json!(bin);
    record["command"] = json!(trap);
    for name in ["codex", "codex-local", "./codex", "codex-acp", "missing"] {
        record["env"]["CODEX_PATH"] = json!(name);
        std::fs::write(&file, record.to_string()).unwrap();
        let page = peer
            .agents(&db, "agent.inspect", json!({"engine":"codex"}))
            .await;
        if matches!(name, "codex" | "codex-local") {
            assert_eq!(
                page["result"]["authStatus"]["kind"], "account",
                "{name} {page}"
            );
        } else {
            assert_eq!(page["error"], "ACP_COMMAND_NOT_FOUND", "{name} {page}");
        }
    }
    record["env"].as_object_mut().unwrap().remove("CODEX_PATH");
    let log = dir.join("methods");
    let before = std::fs::read_to_string(&log).unwrap();
    assert!(!before.contains("legacy"));
    for args in [
        json!(["app-server", "--listen", "ws://127.0.0.1:3000"]),
        json!(["app-server", "--listen=unix://"]),
        json!(["app-server", "app-server"]),
    ] {
        record["command"] = json!(cli);
        record["args"] = args;
        std::fs::write(&file, record.to_string()).unwrap();
        let page = peer
            .agents(&db, "agent.inspect", json!({"engine":"codex"}))
            .await;
        assert!(page.get("error").is_some(), "{page}");
    }
    // PATH 中没有独立 CLI 时必须提示安装，不能在工作区查找程序或回退到旧脚本。
    record["env"]["PATH"] = json!(root.path().join("empty"));
    record["command"] = json!(trap);
    record["args"] = json!([]);
    std::fs::write(&file, record.to_string()).unwrap();
    let reply = peer
        .agents(&db, "agent.inspect", json!({"engine":"codex"}))
        .await;
    assert_eq!(reply["error"], "ACP_COMMAND_NOT_FOUND", "{reply}");
    assert_eq!(std::fs::read_to_string(log).unwrap(), before);
    peer.finish(true).await;
}

#[tokio::test]
async fn identity_uses_app_server_and_never_returns_private_fields() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    register(&dir, "normal");
    let mut peer = Peer::new(root.path());
    let params = json!({"engine":"codex"});
    let page = peer.agents(&db, "agent.inspect", params.clone()).await;
    assert_eq!(
        page["result"]["authStatus"]["account"],
        json!({"email":"me@example.test","plan":"plus","organization":"work"}),
        "{page}"
    );
    assert_eq!(page["result"]["agentInfo"]["version"], "0.180.0");
    assert!(!page.to_string().contains("private"));
    for mode in ["fail", "normal"] {
        register(&dir, mode);
        let answer = peer
            .agents(
                &db,
                "agent.authenticate",
                json!({"engine":"codex","methodId":"api-key","credentials":{"apiKey":"test-key"}}),
            )
            .await;
        assert_eq!(answer.get("error").is_some(), mode == "fail", "{answer}");
        assert!(!answer.to_string().contains("test-key"));
    }
    assert_eq!(
        peer.agents(&db, "agent.logout", params).await["result"],
        json!({})
    );
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert!(log.contains("account/login/start") && log.contains("account/logout"));
    assert!(!log.contains("thread/"));
    peer.finish(true).await;
}

#[tokio::test]
async fn insecure_login_urls_cancel_before_prompting_any_client() {
    for method in ["chat-gpt", "chat-gpt-device-code"] {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("宿主 data/agents");
        let db = LocalCatalog::at(root.path()).unwrap();
        register(&dir, "insecure-login");
        let mut peer = Peer::new(root.path());
        let result = peer
            .agents(
                &db,
                "agent.authenticate",
                json!({
                    "engine":"codex","methodId":method,"attemptId":uuid::Uuid::new_v4().to_string()
                }),
            )
            .await;
        assert!(result.get("error").is_some(), "{result}");
        assert!(!result.to_string().contains("login.example.test"));
        assert!(
            std::fs::read_to_string(dir.join("methods"))
                .unwrap()
                .contains("account/login/cancel")
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn device_login_uses_only_its_own_attempt_and_completion() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    register(&dir, "device");
    let mut peer = Peer::new(root.path());
    for accept in [false, true] {
        let attempt = uuid::Uuid::new_v4().to_string();
        peer.send(json!({"id":1,"method":"agent.authenticate","params":{"engine":"codex","methodId":"chat-gpt-device-code","attemptId":attempt}})).await;
        let method = "agent.authElicitation";
        let mut poll = json!({"engine":"codex","input":{"attemptId":attempt}});
        let view = timeout(Duration::from_secs(6), async {
            loop {
                let page = peer.agents(&db, method, poll.clone()).await;
                if page["result"][0]["mode"] == "url" {
                    break page["result"][0].clone();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(view["url"], "https://login.example.test/");
        assert!(view["message"].as_str().unwrap().contains("ABC-123"));
        poll["input"]["requestId"] = view["requestId"].clone();
        poll["input"]["resolution"] = if accept {
            json!({"action":"accept","content":{}})
        } else {
            json!({"action":"decline","content":null})
        };
        let answer = peer.agents(&db, method, poll).await;
        assert!(answer.get("result").is_some(), "{answer}");
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
                continue;
            }
            assert_eq!(frame["id"], 1, "{frame}");
            assert_eq!(frame.get("error").is_none(), accept, "{frame}");
            break;
        }
    }
    assert!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .contains("account/login/cancel")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn native_settings_and_history_keep_existing_bindings_without_creating_threads() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("宿主 data/agents");
    let db = LocalCatalog::at(root.path()).unwrap();
    register(&dir, "normal");
    let mut peer = Peer::new(root.path());
    let cwd = dir.parent().unwrap().canonicalize().unwrap();
    db.call(
        "project.register",
        json!({"id":"p","path":cwd,"name":"项目","createdAt":"2026-01-01"}),
    )
    .await
    .unwrap();
    let result=peer.agents(&db,"settings.write",json!({"engine":"codex","values":{"model":"beta","reasoning_effort":"high","mode":"read-only","collaboration_mode":"plan"}})).await;
    assert_eq!(result["result"]["defaults"]["model"], "beta", "{result}");
    let models = peer
        .agents(&db, "agent.models", json!({"engine":"codex"}))
        .await;
    assert_eq!(
        models["result"]["data"][1]["defaultReasoningEffort"], "high",
        "{models}"
    );
    let invalid = peer
        .agents(
            &db,
            "settings.write",
            json!({"engine":"codex","values":{"mode":"agent-full-access"}}),
        )
        .await;
    assert!(invalid.get("error").is_some());
    let settings = peer
        .agents(&db, "settings.read", json!({"engine":"codex"}))
        .await;
    assert_eq!(settings["result"]["defaults"]["model"], "beta");
    let mut request = start(root.path(), 1, "temporary");
    request["method"] = json!("settings.preview");
    request["params"] = json!({"engine":"codex","values":{"model":"alpha"},"includeCommands":true});
    peer.send(request).await;
    let preview = peer.read().await;
    let commands = preview["result"]["availableCommands"].as_array().unwrap();
    assert!(
        commands.contains(&json!({"name":"$build","description":"Build"})),
        "{preview}"
    );
    assert!(commands.iter().any(|c| c["name"] == "goal"));
    assert!(commands.iter().all(|c| c["name"] != "unused"));
    assert_eq!(preview["result"]["values"]["reasoning_effort"], "low");
    assert!(!preview.to_string().contains("private"));
    let rows = db.call("task.bindings", Value::Null).await.unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    assert_eq!(rows[0]["sessionId"], "native");
    assert_eq!(rows[0]["title"], "原生会话");
    assert_eq!(rows[0]["projectId"], "p");
    assert_eq!(rows[0]["updatedAt"].as_f64(), Some(1678901234.0));
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(log.matches("thread/list").count(), 2);
    assert!(!log.contains("thread/start"));
    peer.finish(true).await;
}

#[tokio::test]
async fn native_generation_uses_only_ephemeral_threads_and_matches_completed_turn() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let dir = root.join("宿主 data/agents");
    let mut peer = Peer::new(root);
    let mut prefs =
        codexly_service::local_catalog::application_preferences::contract().unwrap()["defaults"]
            .clone();
    prefs["promptOptimizationEnabled"] = json!(true);
    prefs["defaultAgent"] = json!("codex");
    prefs["defaultModel"] = json!("beta");
    for (mode, purpose, expected) in [
        ("generate", "title", Some("生成 标题")),
        ("generate", "commit", Some("feat: 变更")),
        ("generate", "optimize", Some("feat: 变更")),
        ("generate-fail", "title", None),
        ("generate-persistent", "title", None),
        ("generate-unsafe", "title", None),
    ] {
        register(&dir, mode);
        let mut frame = start(root, 88, "temporary");
        frame["method"] = json!("application.generate");
        frame["params"] = json!({"preferences":prefs,"request":{"purpose":purpose,"text":"素材"}});
        peer.send(frame).await;
        let answer = peer.read().await;
        assert_eq!(answer["result"].as_str(), expected, "{answer}");
        assert_eq!(answer.get("error").is_some(), expected.is_none());
    }
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(log.matches("turn/start").count(), 4);
    register(&dir, "generate-cancel");
    let mut frame = start(root, 89, "temporary");
    frame["method"] = json!("application.generate");
    frame["params"] = json!({"preferences":prefs,"request":{"purpose":"title","text":"取消"}});
    peer.send(frame).await;
    timeout(Duration::from_secs(5), async {
        while std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .matches("turn/start")
            .count()
            != 5
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    peer.send(json!({"cancelId":89})).await;
    assert!(peer.read().await.get("error").is_some());
    assert!(
        std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .ends_with("turn/interrupt\n")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn native_replay_reads_both_formats_and_never_publishes_partial_pages() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let db = LocalCatalog::at(path).unwrap();
    let dir = path.join("宿主 data/agents");
    let mut peer = Peer::new(path);
    for mode in ["replay-fail", "replay", "replay-legacy"] {
        register(&dir, mode);
        db.call("task.put",json!({"id":mode,"provider":"codex","projectId":null,"cwd":path,"sessionId":mode,"title":"历史","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let page = read_history(&mut peer, &db, path, "temporary", json!({"taskId":mode})).await;
        let turns = &page["result"]["turns"];
        match mode {
            "replay-fail" => {
                assert!(page.get("error").is_some(), "{page}");
                let local = read_history(
                    &mut peer,
                    &db,
                    path,
                    "temporary",
                    json!({"taskId":mode,"localOnly":true}),
                )
                .await;
                assert_eq!(local["result"]["turns"], json!([]));
            }
            "replay" => {
                assert_eq!(turns[0]["id"], "acp:history:u1", "{page}");
                assert_eq!(turns[0]["startedAt"], "2023-11-14T22:13:20Z");
                assert_eq!(turns[0]["items"][1]["summary"], "摘要");
                assert_eq!(turns[0]["items"][2]["output"], "ok");
                assert!(
                    turns[0]["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|v| v["changes"][0]["kind"] == "create")
                );
                assert_eq!(turns[1]["status"], "interrupted");
                assert!(!page.to_string().contains("\"private\""));
            }
            _ => {
                assert_eq!(turns[0]["items"][1]["text"], "旧回答", "{page}");
                assert_eq!(turns[0]["items"][2]["text"], "执行结果", "{page}");
                assert_eq!(
                    turns[1]["items"][0]["text"], "Implement the approved plan.",
                    "{page}"
                );
            }
        }
    }
    assert!(
        !std::fs::read_to_string(dir.join("methods"))
            .unwrap()
            .contains("thread/resume")
    );
    peer.finish(true).await;
}

#[tokio::test]
async fn live_threads_send_once_deduplicate_deltas_and_resume_by_thread_id() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let db = LocalCatalog::at(path).unwrap();
    let dir = path.join("宿主 data/agents");
    register(&dir, "live");
    db.call("task.put",json!({"id":"chat","provider":"codex","projectId":null,"cwd":path,"sessionId":null,"title":"聊天","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(path);
    for text in ["第一条", "第二条", "重开"] {
        if text == "重开" {
            peer.finish(true).await;
            peer = Peer::new(path);
        }
        let mut req = start(path, 1, "temporary");
        req["method"] = json!("prompt.start");
        req["params"] = json!({"taskId":"chat","input":{"text":text,"images":[],"files":[],"skills":[],"textAttachments":[]}});
        peer.send(req).await;
        let mut streamed = String::new();
        loop {
            let frame = peer.read().await;
            if frame.get("catalogId").is_some() {
                peer.send(db.acp_response(frame).await).await;
                continue;
            }
            assert!(frame.get("error").is_none(), "{text} {frame}");
            let event = &frame["event"];
            if event["type"] == "message.delta" {
                streamed.push_str(event["payload"]["delta"].as_str().unwrap())
            }
            if event["type"] == "turn.completed" {
                let turn = &event["payload"]["turn"];
                assert_eq!(turn["status"], "completed", "{turn}");
                assert_eq!(turn["items"][1]["text"], format!("收到{text}"));
                assert_eq!(streamed, format!("收到{text}"));
                break;
            }
        }
    }
    let page = read_history(
        &mut peer,
        &db,
        path,
        "temporary",
        json!({"taskId":"chat","localOnly":true}),
    )
    .await;
    assert_eq!(
        page["result"]["turns"].as_array().unwrap().len(),
        3,
        "{page}"
    );
    assert_eq!(
        db.call("task.read", json!({"id":"chat"})).await.unwrap()["sessionId"],
        "root"
    );
    peer.finish(true).await;
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(log.matches("thread/start").count(), 1, "{log}");
    assert_eq!(log.matches("thread/resume").count(), 1, "{log}");
    assert_eq!(log.matches("turn/start").count(), 3);
}

#[tokio::test]
async fn native_steering_and_interrupt_only_target_the_active_turn() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register(&dir, "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"控制","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    use sha2::{Digest, Sha256};
    let key = codexly_service::encoding::encode_lower_hex(Sha256::digest(b"q"));
    let policy = root
        .join("宿主 data/history")
        .join(key)
        .join("cache-policy.json");
    std::fs::create_dir_all(policy.parent().unwrap()).unwrap();
    std::fs::write(
        &policy,
        json!({"replayable":true,"accessedAt":1}).to_string(),
    )
    .unwrap();
    let mut peer = Peer::new(root);
    let input =
        |text: &str| json!({"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]});
    let sent = queue_call(
        &mut peer,
        &db,
        root,
        "prompt.start",
        json!({"input":input("等待")}),
    )
    .await;
    let turn = sent["result"]["id"].as_str().unwrap();
    let steer = |id: &str| json!({"turnId":id,"input":input("补充"),"idempotencyKey":"唯一"});
    let bad = queue_call(&mut peer, &db, root, "turn.steer", steer("stale")).await;
    assert!(bad.get("error").is_some(), "{bad}");
    let steered = queue_call(&mut peer, &db, root, "turn.steer", steer(turn)).await;
    assert!(steered.get("error").is_none(), "{steered}");
    let stop = queue_call(
        &mut peer,
        &db,
        root,
        "turn.interrupt",
        json!({"turnId":turn}),
    )
    .await;
    assert!(stop.get("error").is_none(), "{stop}");
    loop {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
        } else if f["event"]["type"] == "turn.completed" {
            let saved = &f["event"]["payload"]["turn"];
            assert_eq!(saved["status"], "interrupted", "{saved}");
            assert!(
                saved["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|v| v["text"] == "补充")
            );
            break;
        }
    }
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(log.matches("turn/steer").count(), 1);
    assert_eq!(log.matches("turn/interrupt").count(), 1);
    peer.finish(true).await;

    // 新宿主没有客户端增量缓存，原生中断终态也没有 item/completed。
    let mut peer = Peer::new(root);
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"q","localOnly":true}),
    )
    .await;
    let saved = &page["result"]["turns"][0];
    assert_eq!(saved["id"], turn, "{page}");
    assert_eq!(
        saved["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["text"] == "中断前的部分回答")
            .count(),
        1,
        "{saved}"
    );
    peer.finish(true).await;

    let policy: Value = serde_json::from_slice(&std::fs::read(policy).unwrap()).unwrap();
    assert_eq!(policy["replayable"], false);
}

#[tokio::test]
async fn approvals_answer_the_original_request_once_without_inferred_permissions() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register(&root.join("宿主 data/agents"), "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"审批","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let result = queue_call(
        &mut peer,
        &db,
        root,
        "prompt.start",
        json!({"input":{"text":"审批","skills":[],"images":[],"files":[],"textAttachments":[]}}),
    )
    .await;
    let turn = &result["result"]["id"];
    assert!(turn.is_string(), "{result}");
    let mut pending = Vec::new();
    while pending.len() < 5 {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
            continue;
        }
        let e = &f["event"];
        assert_ne!(e["type"], "turn.completed", "{f}");
        let q = &e["payload"]["request"];
        if e["type"] == "pending_request.created" && q["itemId"] != "acp:tool:tool-withdraw" {
            assert_eq!(q["turnId"], *turn);
            assert_ne!(q["command"], "private");
            pending.push(q.clone());
        }
    }
    for q in pending.into_iter().rev() {
        let (bad, good) = match q["type"].as_str().unwrap() {
            "command_approval" => {
                assert_eq!(q["availableDecisions"], json!(["allow", "deny"]));
                (
                    json!({"decision":"allow_for_session"}),
                    json!({"decision":"allow"}),
                )
            }
            "file_change_approval" => (
                json!({"decision":"allow","optionId":"fake"}),
                json!({"decision":"deny"}),
            ),
            "permissions_approval" => {
                assert_eq!(
                    q["permissions"]["fileSystem"]["entries"][0]["path"],
                    json!({"type":"path","value":"/tmp/file"})
                );
                (
                    json!({"grantedPermissions":["network","network"],"scope":"session"}),
                    json!({"grantedPermissions":["file_system"],"scope":"turn"}),
                )
            }
            "user_input" => {
                assert_eq!(q["questions"][1]["isSecret"], true);
                (
                    json!({"answers":{"env":["生产"],"note":["私有"]}}),
                    json!({"answers":{"env":["开发"],"note":["本地"]}}),
                )
            }
            "mcp_elicitation" => (
                json!({"action":"accept","content":{"go":"wrong"}}),
                json!({"action":"accept","content":{"go":true}}),
            ),
            _ => panic!("{q}"),
        };
        for (answer, success) in [(bad, false), (good.clone(), true), (good, false)] {
            let result=queue_call(&mut peer,&db,root,"request.resolve",json!({"projectId":"temporary","turnId":turn,"itemId":q["itemId"],"type":q["type"],"requestId":q["requestId"],"resolution":answer})).await;
            assert_eq!(
                result["result"]["status"] == "resolved",
                success,
                "{result} {q}"
            );
            assert!(!result.to_string().contains("本地"));
            if success && q["type"] == "mcp_elicitation" {
                let f = peer.read().await;
                assert_eq!(f["event"]["type"], "pending_request.expired", "{f}");
                assert_eq!(
                    f["event"]["payload"]["request"]["itemId"],
                    "acp:tool:tool-withdraw"
                );
            }
            if success && q["type"] == "command_approval" {
                break;
            }
        }
    }
    loop {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
        } else if f["event"]["type"] == "turn.completed" {
            assert_eq!(f["event"]["payload"]["turn"]["status"], "completed", "{f}");
            break;
        }
    }
    peer.finish(true).await;
}

#[tokio::test]
async fn goals_use_native_seconds_and_keep_autonomous_turns_separate() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register(&dir, "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"目标","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let result=queue_call(&mut peer,&db,root,"prompt.start",json!({"input":{"text":"/goal 检查结果","skills":[],"images":[],"files":[],"textAttachments":[]}})).await;
    let user = &result["result"]["id"];
    let mut answer = false;
    let mut finished = false;
    while !(answer && finished) {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
            continue;
        }
        let e = &f["event"];
        if e["type"] == "message.delta" {
            assert_ne!(e["turnId"], *user);
            assert_eq!(e["payload"]["delta"], "自主执行");
            answer = true;
        } else if e["type"] == "turn.completed" {
            assert_eq!(e["payload"]["turn"]["status"], "completed", "{f}");
            finished = true;
        }
    }
    for (action, status) in [("pause", "paused"), ("resume", "active"), ("clear", "")] {
        let response = queue_call(
            &mut peer,
            &db,
            root,
            "session.goal.control",
            json!({"action":action}),
        )
        .await;
        if status.is_empty() {
            assert_eq!(response["result"]["cleared"], true, "{response}")
        } else {
            let goal = &response["result"]["goal"];
            assert_eq!(goal["status"], status, "{response}");
            assert_eq!(goal["createdAt"], "2023-11-14T22:13:20.000Z");
        }
    }
    let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
    assert_eq!(state["result"].get("goal"), Some(&Value::Null), "{state}");
    peer.finish(true).await;
    let mut peer = Peer::new(root);
    let state = queue_call(&mut peer, &db, root, "session.state.read", json!({})).await;
    assert_eq!(
        state["result"]["goal"]["status"], "budget_limited",
        "{state}"
    );
    assert_eq!(
        state["result"]["goalActions"],
        json!(["pause", "resume", "clear"])
    );
    peer.finish(true).await;
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert!(!log.contains("turn/start"), "{log}");
}

#[tokio::test]
async fn commands_do_not_send_duplicate_turns_or_expose_server_configuration() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register(&dir, "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"命令","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    for (text, expected) in [
        ("/review-branch main", "审查完成"),
        ("/compact", ""),
        ("/plan", ""),
        ("/status", "alpha"),
        ("/mcp reconnect", "oauth"),
        ("/skills", "$build"),
        ("$build", "收到$build"),
        ("/logout invalid", "不接受参数"),
    ] {
        let result = queue_call(
            &mut peer,
            &db,
            root,
            "prompt.start",
            json!({"input":{"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]}}),
        )
        .await;
        assert!(result["result"]["id"].is_string(), "{result}");
        loop {
            let f = peer.read().await;
            if f.get("catalogId").is_some() {
                peer.send(db.acp_response(f).await).await;
                continue;
            }
            let e = &f["event"];
            if e["type"] == "turn.completed" {
                let t = &e["payload"]["turn"];
                assert_eq!(t["status"], "completed", "{text} {t}");
                let replies = t["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|i| i["role"] == "assistant")
                    .collect::<Vec<_>>();
                if !expected.is_empty() {
                    assert_eq!(replies.len(), 1, "{t}");
                    assert!(
                        replies[0]["text"].as_str().unwrap().contains(expected),
                        "{t}"
                    );
                    assert!(!replies[0].to_string().contains("private"));
                }
                if text == "/compact" {
                    assert!(
                        t["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|i| i["type"] == "compaction"),
                        "{t}"
                    );
                }
                break;
            }
        }
    }
    peer.finish(true).await;
    let log = std::fs::read_to_string(dir.join("methods")).unwrap();
    for method in [
        "review/start",
        "thread/compact/start",
        "turn/start",
        "config/mcpServer/reload",
    ] {
        assert_eq!(log.matches(method).count(), 1, "{log}");
    }
    assert!(!log.contains("account/logout"));
}

fn assert_native_child(turn: &Value) {
    let items = turn["items"].as_array().unwrap();
    let child = items
        .iter()
        .find(|v| v["type"] == "acp_subagent")
        .unwrap_or_else(|| panic!("{turn}"));
    assert_eq!(child["sessionId"], "leaf");
    assert_eq!(child["description"], "检查");
    assert_eq!(child["stopReason"], "completed", "{turn}");
    assert_eq!(
        items.iter().filter(|v| v["type"] == "acp_subagent").count(),
        1
    );
    assert!(
        items
            .iter()
            .any(|v| v["id"] == "acp:child:leaf:acp:message:assistant:reply"
                && v["text"] == "子回复"),
        "{turn}"
    );
    assert!(!turn.to_string().contains("private"));
}

#[tokio::test]
async fn native_child_history_validates_ownership_and_deduplicates_activity() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register(&root.join("宿主 data/agents"), "replay-tree");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":"replay-tree","title":"子会话","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let page = read_history(&mut peer, &db, root, "temporary", json!({"taskId":"q"})).await;
    assert_native_child(&page["result"]["turns"][0]);
    peer.finish(true).await;
}

#[tokio::test]
async fn native_child_routes_only_owned_turns_and_approvals() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    register(&root.join("宿主 data/agents"), "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"子会话","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    let res = queue_call(
        &mut peer,
        &db,
        root,
        "prompt.start",
        json!({"input":{"text":"子任务","skills":[],"images":[],"files":[],"textAttachments":[]}}),
    )
    .await;
    let mut q = Value::Null;
    loop {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
            continue;
        }
        let event = &f["event"];
        if event["type"] == "pending_request.created" {
            q = event["payload"]["request"].clone();
            assert_eq!(q["acpSubagent"]["sessionId"], "leaf", "{q}");
        }
        if event["type"] == "turn.completed" {
            // 审批在前台回合结束后仍可答复，随后正文只进入后台段。
            assert_eq!(event["payload"]["turn"]["status"], "completed", "{f}");
            assert!(q.is_object(), "{f}");
            let response=queue_call(&mut peer,&db,root,"request.resolve",json!({"projectId":"temporary","turnId":res["result"]["id"],"itemId":q["itemId"],"type":q["type"],"requestId":q["requestId"],"resolution":{"decision":"deny"}})).await;
            assert_eq!(response["result"]["status"], "resolved", "{response}");
        }
        if event["type"] == "acp.background.updated" && event["payload"]["completedAt"].is_string()
        {
            break;
        }
    }
    let page = read_history(
        &mut peer,
        &db,
        root,
        "temporary",
        json!({"taskId":"q","localOnly":true}),
    )
    .await;
    let turns = &page["result"]["turns"];
    assert_eq!(turns.as_array().unwrap().len(), 2, "{turns}");
    assert!(!turns[0].to_string().contains("private"));
    assert_native_child(&turns[1]);
    peer.finish(true).await;
}

async fn native_prompt(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    task: &str,
    text: &str,
) -> Value {
    let mut req = start(root, 91, "temporary");
    req["method"] = json!("prompt.start");
    req["params"] = json!({"taskId":task,"input":{"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]}});
    peer.send(req).await;
    loop {
        let f = peer.read().await;
        if f.get("catalogId").is_some() {
            if text == "/logout" {
                assert_ne!(
                    f["operation"], "acp.title.claim",
                    "退出时不能再向模型投递标题生成任务"
                );
            }
            peer.send(db.acp_response(f).await).await;
            continue;
        }
        assert!(f.get("error").is_none(), "{f}");
        if f["event"]["type"] == "turn.completed" {
            let turn = &f["event"]["payload"]["turn"];
            assert_eq!(turn["status"], "completed", "{turn}");
            return turn.clone();
        }
    }
}

#[tokio::test]
async fn fork_and_rewind_only_move_verified_native_turn_boundaries() {
    for fork in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let dir = root.join("宿主 data/agents");
        register(&dir, "live");
        db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"边界","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        task_request(
            &mut peer,
            &db,
            root,
            "temporary",
            "task.retain",
            json!({"taskId":"q","leaseId":"v"}),
        )
        .await;
        let a = native_prompt(&mut peer, &db, root, "q", "一").await;
        let b = native_prompt(&mut peer, &db, root, "q", "二").await;
        let mut target = "q".to_owned();
        if fork {
            let params = json!({"taskId":"q","lastTurnId":a["id"],"lastItemId":a["items"][1]["id"],"idempotencyKey":"one"});
            let duplicate = dir.join("methods.duplicate");
            std::fs::write(&duplicate, []).unwrap();
            let refused = task_request(
                &mut peer,
                &db,
                root,
                "temporary",
                "task.fork",
                params.clone(),
            )
            .await;
            assert!(refused.get("error").is_some(), "{refused}");
            std::fs::remove_file(duplicate).unwrap();
            for _ in 0..2 {
                let result = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "task.fork",
                    params.clone(),
                )
                .await;
                let child = &result["result"]["task"]["id"];
                target = child
                    .as_str()
                    .unwrap_or_else(|| panic!("{result}"))
                    .to_owned();
                assert_eq!(
                    db.call("task.read", json!({"id":child})).await.unwrap()["sessionId"],
                    "branch"
                );
            }
        } else {
            for (id, allowed, flag) in [
                (&a["id"], false, None),
                (&b["id"], false, Some("busy")),
                (&b["id"], false, Some("newer")),
                (&b["id"], true, None),
            ] {
                let path = flag.map(|name| dir.join(format!("methods.{name}")));
                if let Some(path) = &path {
                    std::fs::write(path, []).unwrap()
                }

                let result = task_request(
                    &mut peer,
                    &db,
                    root,
                    "temporary",
                    "session.rewind",
                    json!({"taskId":"q","expectedTurnId":id}),
                )
                .await;
                assert_eq!(result["result"] == json!({}), allowed, "{result}");
                if let Some(path) = path {
                    std::fs::remove_file(path).unwrap()
                }
            }
        }
        let page = read_history(
            &mut peer,
            &db,
            root,
            "temporary",
            json!({"taskId":target,"localOnly":true}),
        )
        .await;
        let turns = &page["result"]["turns"];
        assert_eq!(turns.as_array().unwrap().len(), 1, "{page}");
        assert_eq!(turns[0]["id"], a["id"]);
        let sent = native_prompt(&mut peer, &db, root, &target, "三").await;
        assert_eq!(sent["items"][1]["text"], "收到三");
        peer.finish(true).await;
        let log = std::fs::read_to_string(dir.join("methods")).unwrap();
        assert_eq!(
            log.matches("thread/fork").count(),
            usize::from(fork),
            "{log}"
        );
        assert_eq!(
            log.matches("thread/revert").count(),
            usize::from(!fork),
            "{log}"
        );
        assert!(!log.contains("thread/resume"), "{log}");
    }
}

async fn interaction_event(peer: &mut Peer, db: &LocalCatalog) -> Value {
    loop {
        let mut f = peer.read().await;
        if f.get("catalogId").is_some() {
            peer.send(db.acp_response(f).await).await;
            continue;
        }
        let event = &mut f["event"];
        match event["type"].as_str() {
            Some("pending_request.created") => return event["payload"]["request"].take(),
            Some("turn.completed") => return event["payload"]["turn"].take(),
            _ => assert!(f.get("error").is_none(), "{f}"),
        }
    }
}

async fn resolve_native(
    peer: &mut Peer,
    db: &LocalCatalog,
    root: &Path,
    q: &Value,
    answer: Value,
) -> bool {
    let result=queue_call(peer,db,root,"request.resolve",json!({"projectId":"temporary","turnId":q["turnId"],"itemId":q["itemId"],"type":q["type"],"requestId":q["requestId"],"resolution":answer})).await;
    result["result"]["status"] == "resolved"
}

#[tokio::test]
async fn plan_implementation_requires_explicit_approval_and_survives_only_one_turn() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let db = LocalCatalog::at(root).unwrap();
    let dir = root.join("宿主 data/agents");
    register(&dir, "live");
    db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"计划","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
    let mut peer = Peer::new(root);
    native_prompt(&mut peer, &db, root, "q", "/plan").await;
    for action in ["revise_plan", "stop", "implement_plan"] {
        let sent=queue_call(&mut peer,&db,root,"prompt.start",json!({"input":{"text":"制定计划","skills":[],"images":[],"files":[],"textAttachments":[]}})).await;
        let q = interaction_event(&mut peer, &db).await;
        assert_eq!(q["type"], "tool_approval", "{q}");
        assert_eq!(q["itemId"], "acp:tool:plan-review:proposal");
        assert_eq!(q["input"]["plan"], "更新文档");
        assert_eq!(q["turnId"], sent["result"]["id"]);
        assert_eq!(q["acpOptions"][0]["optionId"], "implement_plan");
        assert_eq!(q["acpOptions"][1]["optionId"], "revise_plan");
        let accept = json!({"decision":"allow","optionId":"implement_plan"});
        assert!(
            !resolve_native(
                &mut peer,
                &db,
                root,
                &q,
                json!({"decision":"allow","optionId":"revise_plan"})
            )
            .await
        );
        if action == "stop" {
            let stop = queue_call(
                &mut peer,
                &db,
                root,
                "turn.interrupt",
                json!({"turnId":q["turnId"]}),
            )
            .await;
            assert!(stop.get("error").is_none(), "{stop}");
        } else {
            let choice = if action == "revise_plan" {
                json!({"decision":"deny","optionId":action})
            } else {
                accept.clone()
            };
            assert!(resolve_native(&mut peer, &db, root, &q, choice).await);
        }
        let t = interaction_event(&mut peer, &db).await;
        assert_eq!(
            t["status"],
            if action == "stop" {
                "interrupted"
            } else {
                "completed"
            },
            "{t}"
        );
        assert_eq!(
            t.to_string().contains("已执行"),
            action == "implement_plan",
            "{t}"
        );
        assert!(!resolve_native(&mut peer, &db, root, &q, accept).await);
    }
    // 已同意的实施回合必须在普通模式运行，后续消息不能自动执行计划。
    let t = native_prompt(&mut peer, &db, root, "q", "制定计划").await;
    assert!(!t.to_string().contains("已执行"));
    let methods = std::fs::read_to_string(dir.join("methods")).unwrap();
    assert_eq!(methods.matches("turn/start").count(), 5, "{methods}");
    peer.finish(true).await;
}

#[tokio::test]
async fn async_questions_allow_custom_answers_and_close_only_the_selected_card() {
    for racing in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let dir = root.join("宿主 data/agents");
        register(&dir, "live");
        db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":"问答","pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut peer = Peer::new(root);
        let text = if racing { "收尾答复" } else { "异步" };
        queue_call(
            &mut peer,
            &db,
            root,
            "prompt.start",
            json!({"input":{"text":text,"skills":[],"images":[],"files":[],"textAttachments":[]}}),
        )
        .await;
        let first = interaction_event(&mut peer, &db).await;
        assert_eq!(first["codexAsyncQuestion"], true, "{first}");
        assert_eq!(first["type"], "mcp_elicitation");
        assert_eq!(first["fields"][0]["options"][1]["value"], "乙");
        assert_eq!(first["fields"][1]["id"], "question_0_note");
        assert_eq!(first["fields"][2]["title"], "说明");
        let second = interaction_event(&mut peer, &db).await;
        assert_ne!(first["requestId"], second["requestId"]);
        assert!(
            resolve_native(
                &mut peer,
                &db,
                root,
                &second,
                json!({"action":"cancel","content":null})
            )
            .await
        );
        for bad in [
            json!({"question_0":"无效","question_1":"补充"}),
            json!({"question_0":"甲","question_0_note":"替换","question_1":"补充"}),
            json!({"question_0":"甲"}),
            json!({"question_0":"甲","question_1":"补充","other":"替换"}),
        ] {
            assert!(
                !resolve_native(
                    &mut peer,
                    &db,
                    root,
                    &first,
                    json!({"action":"accept","content":bad})
                )
                .await
            );
        }
        let answer =
            json!({"action":"accept","content":{"question_0_note":"选项外","question_1":"补充"}});
        assert!(resolve_native(&mut peer, &db, root, &first, answer.clone()).await);
        let t = interaction_event(&mut peer, &db).await;
        assert_eq!(t["status"], "completed", "{t}");
        assert!(t.to_string().contains("继续工作"));
        assert!(!t.to_string().contains("send_user_message_question_reply"));
        assert!(
            t["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["type"] == "tool"
                    && item["output"]
                        .as_str()
                        .is_some_and(|s| s.contains("选项外") && s.contains("补充"))),
            "{t}"
        );
        assert_eq!(t.to_string().contains("已读回答"), racing);
        assert!(!resolve_native(&mut peer, &db, root, &first, answer).await);
        let log = std::fs::read_to_string(dir.join("methods")).unwrap();
        assert_eq!(log.matches("turn/steer").count(), 1, "{log}");
        assert_eq!(
            log.matches("turn/start").count(),
            if racing { 2 } else { 1 },
            "{log}"
        );
        peer.finish(true).await;
    }
}

#[tokio::test]
async fn logout_retires_account_sessions_but_does_not_change_a_custom_provider() {
    for custom in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let db = LocalCatalog::at(root).unwrap();
        let dir = root.join("宿主 data/agents");
        register(&dir, "live");
        let config = root.join(".codex/config.toml");
        let source = "model_provider='custom'\n[model_providers.custom]\nname='private'\nbase_url='https://example.test/v1'\nexperimental_bearer_token='test-only'\n";
        if custom {
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(&config, source).unwrap();
        }
        db.call("task.put",json!({"id":"q","provider":"codex","projectId":null,"cwd":root,"sessionId":null,"title":if custom {""}else{"登出"},"pinned":false,"archived":false,"updatedAt":1,"status":"idle"})).await.unwrap();
        let mut command = Command::new(HOST);
        command
            .env_remove("OPENAI_API_KEY")
            .env_remove("CODEX_API_KEY");
        let mut peer = Peer::spawn(command, root, "", &root.join("宿主 data"));
        if !custom {
            native_prompt(&mut peer, &db, root, "q", "hello").await;
        }
        let cache = dir.parent().unwrap().join("settings-cache/codex.json");
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        std::fs::write(&cache, "{}").unwrap();
        let turn = native_prompt(&mut peer, &db, root, "q", "/logout").await;
        let answer = turn["items"].as_array().unwrap().last().unwrap()["text"]
            .as_str()
            .unwrap();
        let log = std::fs::read_to_string(dir.join("methods")).unwrap();
        assert_eq!(
            log.matches("turn/start").count(),
            usize::from(!custom),
            "{log}"
        );
        if custom {
            assert!(
                answer.contains("设置") && !answer.contains("已退出"),
                "{answer}"
            );
            assert!(!log.contains("account/logout"), "{log}");
            assert_eq!(std::fs::read_to_string(&config).unwrap(), source);
        } else {
            assert!(answer.contains("已退出"), "{answer}");
            assert_eq!(log.matches("account/logout").count(), 1, "{log}");
            assert!(!cache.exists());
            // 即使夹具没有改写凭据文件，下一次使用也必须重新建立连接。
            native_prompt(&mut peer, &db, root, "q", "next").await;
            let after = std::fs::read_to_string(dir.join("methods")).unwrap();
            assert!(after.contains("thread/resume"), "{after}");
        }
        peer.finish(true).await;
    }
}
