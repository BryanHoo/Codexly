use super::*;

// 真实进程边界下只接受 App Server 握手和方法，任何 ACP 请求都会让测试失败。
fn register(dir: &Path, mode: &str) -> Value {
    std::fs::create_dir_all(dir).unwrap();
    let fixture = dir.join("app server.mjs");
    std::fs::write(&fixture,r#"
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const {TEST_MODE:mode,TEST_LOG:log}=process.env;
const send=(msg)=>console.log(JSON.stringify(msg));
let ready=false;
for await(const line of createInterface({input:process.stdin})){
 const {id,method,params}=JSON.parse(line);
 appendFileSync(log,method+"\n");
 const ok=result=>send({id,result});
 const fail=()=>send({id,error:{code:-32603,message:"private test-key"}});
 if(method==="initialize"){
   if(params.protocolVersion || !params.capabilities?.experimentalApi) process.exit(1);
   ok({userAgent:"codexly/0.180.0 (fixture)"});
 }else if(method==="initialized")ready=true;
 else if(!ready)process.exit(2);
 else if(method==="account/read"&&mode==="device")ok({account:null,requiresOpenaiAuth:true});
 else if(method==="account/login/cancel")ok({status:"canceled"});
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
