use crate::{map_ops::{self,Operation}, resources, store::{Store, Result, error}};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{io::{BufRead,Read,Write}, path::{Path,PathBuf}};

const SUBTASK_LIMIT: usize = 20;
const SUBTASK_BODY_LIMIT: usize = 3000;

fn object(properties: Value, required: &[&str]) -> Value {json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})}
pub fn definitions() -> Value {
    let string=json!({"type":"string"});let node=json!({"type":"string","description":"Existing node ID in this session's workspace"});let mutation=json!({"type":"string","description":"Unique stable ID for this intended mutation; reuse it only when retrying the same operation"});
    let task = object(json!({
        "title": {"type": "string", "minLength": 1, "maxLength": 120, "description": "Single-line task title"},
        "body": {"type": "string", "maxLength": SUBTASK_BODY_LIMIT, "description": "Optional task details or expected result"}
    }), &["title"]);
    json!([
        {"name":"northstar_workspace_read","description":"Read current workspace and node summaries. Ordinary conversation does not create map nodes.","inputSchema":object(json!({}),&[]),"annotations":{"readOnlyHint":true}},
        {"name":"northstar_node_read","description":"Read a node's current body, materials, progress, updates and child summaries. Private references and decision history are excluded.","inputSchema":object(json!({"nodeId":node}),&["nodeId"]),"annotations":{"readOnlyHint":true}},
        {"name":"northstar_material_read","description":"Read a node's explicitly linked UTF-8 material within approved directories.","inputSchema":object(json!({"nodeId":node,"materialId":string}),&["nodeId","materialId"]),"annotations":{"readOnlyHint":true}},
        {"name":"northstar_attach_material","description":"When the user requests or authorizes adding an existing file to a node's materials, link it to that node. Use this for the materials section. The file must be inside an approved workspace directory.","inputSchema":object(json!({"nodeId":node,"mutationId":mutation,"path":{"type":"string","description":"Existing absolute file path, file URL, or path relative to the session directory"},"title":{"type":"string","description":"Optional display name; defaults to the file name"}}),&["nodeId","mutationId","path"]),"annotations":{"destructiveHint":false,"idempotentHint":true}},
        {"name":"northstar_progress","description":"Append a meaningful progress record to an existing node, with session/run provenance. Does not mark the event complete.","inputSchema":object(json!({"nodeId":node,"mutationId":mutation,"text":string}),&["nodeId","mutationId","text"]),"annotations":{"destructiveHint":false,"idempotentHint":true}},
        {"name":"northstar_update_node","description":"Propose updated node content. Read the node first; expectedBody must exactly equal its previous body. Concurrent user edits are retained and the proposal goes into history.","inputSchema":object(json!({"nodeId":node,"mutationId":mutation,"expectedBody":string,"body":string,"text":string}),&["nodeId","mutationId","expectedBody","body","text"]),"annotations":{"destructiveHint":false,"idempotentHint":true}},
        {"name":"northstar_create_subtasks","description":"When the user asks to plan or add tasks on the work map, create a batch of direct child task nodes under an existing parent. Read the workspace or parent to identify its ID. Returns nodeIds in task order, which can be used to break down a task further.","inputSchema":object(json!({"nodeId":node,"mutationId":mutation,"tasks":{"type":"array","minItems":1,"maxItems":SUBTASK_LIMIT,"items":task}}),&["nodeId","mutationId","tasks"]),"annotations":{"destructiveHint":false,"idempotentHint":true}},
        {"name":"northstar_keep_artifact","description":"Preserve a worthwhile result as a child artifact of an existing node. Use only for an explicitly requested or useful durable result, not for each chat reply. For linking an existing file in the materials section, use northstar_attach_material.","inputSchema":object(json!({"nodeId":node,"mutationId":mutation,"title":string,"body":string}),&["nodeId","mutationId","title","body"]),"annotations":{"destructiveHint":false,"idempotentHint":true}}
    ])
}

pub(crate) fn definitions_for_session(manager: bool) -> Value {
    let mut definitions = definitions();
    let tools = definitions.as_array_mut().unwrap();
    if manager {
        tools.extend(crate::workspace_manager::tools());
    } else {
        tools.push(crate::workspace_manager::subtask_tool());
    }
    definitions
}
fn string<'a>(args: &'a Value, key: &str, limit: usize) -> Result<&'a str> {args[key].as_str().filter(|s|s.len()<=limit && !s.contains('\0')).ok_or_else(||format!("参数 {key} 无效"))}

fn material_payload(space: &Value, session: &Value, args: &Value) -> Result<Value> {
    let path = resources::material_attachment_path(
        space, session["cwd"].as_str().ok_or("会话工作目录无效")?, string(args, "path", 16384)?,
    )?;
    let target = resources::display_path(&path);
    if target.encode_utf16().count() > 4096 { return Err("素材路径过长".into()); }
    let title = match args.get("title") {
        Some(_) => string(args, "title", 960)?.trim(),
        None => path.file_name().and_then(|name| name.to_str()).ok_or("素材文件名无效")?,
    };
    if title.trim().is_empty() || title.encode_utf16().count() > 240 || title.chars().any(char::is_control) {
        return Err("素材名称需要 1 至 240 个字符，且只能有一行".into());
    }
    Ok(json!({"title": title, "target": target}))
}

pub(crate) fn subtasks_payload(args: &Value) -> Result<Value> {
    let tasks = args["tasks"].as_array()
        .filter(|tasks| (1..=SUBTASK_LIMIT).contains(&tasks.len()))
        .ok_or_else(|| format!("每次需要提供 1 至 {SUBTASK_LIMIT} 个子任务"))?;
    let tasks = tasks.iter().map(|task| {
        if !task.as_object().is_some_and(|fields| fields.keys().all(|key| matches!(key.as_str(), "title" | "body"))) {
            return Err("子任务仅支持标题和正文".into());
        }
        let title = string(task, "title", 480)?.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if title.is_empty() || title.contains(['\r', '\n']) || title.encode_utf16().count() > 120 {
            return Err("子任务标题需要 1 至 120 个字符，且只能有一行".into());
        }
        let body = if task.get("body").is_some() { string(task, "body", SUBTASK_BODY_LIMIT * 4)? } else { "" };
        if body.chars().count() > SUBTASK_BODY_LIMIT {
            return Err(format!("子任务正文不能超过 {SUBTASK_BODY_LIMIT} 个字符"));
        }
        Ok(json!({"title": title, "body": body}))
    }).collect::<Result<Vec<_>>>()?;
    Ok(json!({"tasks": tasks}))
}

fn scope(store: &Store, session: &str) -> Result<Value> {
    let db=Connection::open_with_flags(store.root.join("agents/agent-sessions.sqlite3"),OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(error)?;db.busy_timeout(std::time::Duration::from_secs(5)).map_err(error)?;
    let raw:String=db.query_row("SELECT data FROM agent_sessions WHERE id=?1",[session],|row|row.get(0)).map_err(error)?;let value:Value=serde_json::from_str(&raw).map_err(error)?;
    if !value["runs"].as_array().and_then(|runs|runs.last()).is_some_and(|run|["running","needs_input"].contains(&run["state"].as_str().unwrap_or("")) && run["cancelRequested"]!=true) {return Err("此会话没有正在执行的任务，工具权限已收回".into());}
    Ok(value)
}
// Local snapshots may contain text from other workspaces or older revisions.
// Only project fields in the tool contract, including within nested lists.
fn node_for_tool(source: &Value) -> Value {
    fn pick(source: &Value, keys: &[&str]) -> Value {
        Value::Object(keys.iter().filter_map(|&key| {
            source.get(key).map(|value| (key.to_owned(), value.clone()))
        }).collect())
    }
    let mut node = pick(source, &[
        "id", "parentId", "side", "kind", "title", "body", "task", "progress", "due", "status",
        "completed", "reference", // Legacy workspaces, before migration to status and materials.
    ]);
    for (key, fields) in [
        ("materials", &["id", "title", "target", "output"][..]),
        ("updates", &["id", "text", "at", "sessionId", "runId"][..]),
        ("steps", &["id", "title", "done"][..]),
    ] {
        if let Some(items) = source[key].as_array() {
            node[key] = Value::Array(items.iter().map(|item| pick(item, fields)).collect());
        }
    }
    node
}

pub fn call(store: &Store, session_id: &str, name: &str, args: &Value) -> Result<Value> {
    let session=scope(store,session_id)?;let workspace=session["workspaceId"].as_str().ok_or("会话工作区无效")?;let space=resources::space(store,workspace)?;
    if name=="northstar_workspace_read" {return Ok(json!({"workspaceId":workspace,"name":space["name"],"sessionNodeId":session["nodeId"],"nodes":space["nodes"].as_array().into_iter().flatten().map(|n|json!({"id":n["id"],"parentId":n["parentId"],"title":n["title"],"kind":n["kind"],"task":n["task"],"progress":n["progress"]})).collect::<Vec<_>>()}));}
    let node=string(args,"nodeId",100)?;let source=space["nodes"].as_array().into_iter().flatten().find(|n|n["id"]==node).ok_or("节点不属于当前会话工作区")?;
    if name == "northstar_node_read" {
        let mut node = node_for_tool(source);
        node["children"] = Value::Array(space["nodes"].as_array().into_iter().flatten()
            .filter(|n| n["parentId"] == source["id"])
            .map(|n| json!({"id":n["id"], "title":n["title"], "task":n["task"], "progress":n["progress"]}))
            .collect());
        return Ok(node);
    }
    if name=="northstar_material_read" {return serde_json::to_value(resources::read_material(store,workspace,node,string(args,"materialId",100)?)?).map_err(error);}
    let kind=match name {"northstar_progress"=>"progress","northstar_update_node"=>"update","northstar_create_subtasks"=>"subtasks","northstar_keep_artifact"=>"artifact","northstar_attach_material"=>"material",_=>return Err("未知工作区工具".into())};
    let mutation=string(args,"mutationId",100)?;if mutation.is_empty() || !mutation.bytes().all(|b|b.is_ascii_alphanumeric() || [b'-',b'_'].contains(&b)) {return Err("变更标识仅支持字母、数字、下划线和连字符".into());}
    if kind=="progress" || kind=="update" {if string(args,"text",6000)?.trim().is_empty() {return Err("进展说明不能为空".into());}}
    if kind=="update" || kind=="artifact" {string(args,"body",60000)?;}
    if kind=="update" {string(args,"expectedBody",60000)?;}
    if kind=="artifact" {let title=string(args,"title",480)?;if title.trim().is_empty()||title.encode_utf16().count()>120 {return Err("产物名称需要 1 至 120 个字符".into());}}
    let payload = match kind {
        "subtasks" => subtasks_payload(args)?,
        "material" => material_payload(&space, &session, args)?,
        _ => args.clone(),
    };
    let op=Operation{seq:0,id:format!("{session_id}-{mutation}"),workspace_id:workspace.into(),node_id:node.into(),session_id:session_id.into(),run_id:session["runs"].as_array().unwrap().last().unwrap()["id"].as_str().ok_or("执行标识无效")?.into(),kind:kind.into(),payload,at:chrono::Utc::now().timestamp_millis() as u64};
    let op = map_ops::append(store, op)?;
    if kind == "material" {
        return Ok(json!({"recorded": true, "operationId": op.id, "sequence": op.seq, "target": op.payload["target"]}));
    }
    if kind == "subtasks" {
        let tasks = op.payload["tasks"].as_array().unwrap();
        let ids: Vec<_> = (0..tasks.len()).map(|index| map_ops::subtask_node_id(op.seq, index)).collect();
        return Ok(json!({"recorded": true, "operationId": op.id, "sequence": op.seq, "nodeIds": ids}));
    }
    Ok(json!({"recorded":true,"operationId":op.id,"sequence":op.seq,"message":"操作已记录；前台若有同时编辑，保留用户内容并把 AI 内容写入建议记录。事件进度与验收状态保持独立。"}))
}

struct SessionAccess {
    bridge: crate::workspace_manager::Access,
    manager: bool,
}

fn dispatch(store: &Store, session: &str, access: Option<&SessionAccess>, method: &str, params: &Value) -> Result<Value> {
    match method {
        "initialize"=>Ok(json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"northstar-workspace","version":"1.0.0"}})),
        "ping"=>Ok(json!({})),
        "tools/list" => Ok(json!({"tools": access.map_or_else(definitions, |a| definitions_for_session(a.manager))})),
        "tools/call"=>{
            let name = params["name"].as_str().ok_or("工具名称无效")?;
            let args = &params["arguments"];
            let result = if name == crate::workspace_manager::DELEGATE_SUBTASK {
                access.filter(|a| !a.manager).ok_or_else(|| "请在关联节点的普通会话中派发子任务".to_string())
                    .and_then(|a| a.bridge.call(session, name, args))
            } else if name.starts_with("northstar_session_") {
                access.filter(|a| a.manager).ok_or_else(|| "会话管理工具仅向 AI 管家开放".to_string())
                    .and_then(|a| a.bridge.call(session, name, args))
            } else {call(store, session, name, args)};
            Ok(match result {Ok(value)=>json!({"content":[{"type":"text","text":serde_json::to_string(&value).map_err(error)?}],"isError":false}),Err(error)=>json!({"content":[{"type":"text","text":error}],"isError":true})})
        }
        _=>Err("未知 MCP 方法".into())
    }
}
fn serve(root: &Path, session: &str, access: Option<&SessionAccess>) -> Result<()> {
    let store=Store::open(root.into())?;let input=std::io::stdin();let mut reader=input.lock();let output=std::io::stdout();let mut writer=output.lock();let mut line=String::new();
    loop {line.clear();if reader.by_ref().take(1_000_001).read_line(&mut line).map_err(error)?==0 {break;}if line.len()>1_000_000 {return Err("MCP 请求过大".into());}let value:Value=match serde_json::from_str(&line) {Ok(value)=>value,Err(_)=>{continue;}};let Some(id)=value.get("id") else{continue;};
        let response=match dispatch(&store,session,access,value["method"].as_str().unwrap_or(""),&value["params"]) {Ok(result)=>json!({"jsonrpc":"2.0","id":id,"result":result}),Err(error)=>json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":error}})};
        serde_json::to_writer(&mut writer,&response).map_err(error)?;writer.write_all(b"\n").and_then(|_|writer.flush()).map_err(error)?;
    }Ok(())
}
pub fn cli() -> bool {
    let args:Vec<_>=std::env::args_os().collect();if args.get(1).is_none_or(|arg|arg!="--northstar-mcp") {return false;}
    let result = (|| {
        let root = args.get(2).ok_or("缺少工作区工具数据目录")?;
        let session = args.get(3).ok_or("缺少会话标识")?;
        let access = match args.get(4..) {
            Some([]) => None,
            Some([address, token, role @ ..]) => {
                let manager = match role {
                    [] => true,
                    [mode] if mode == "node" => false,
                    _ => return Err("工作区工具连接参数无效".into()),
                };
                let bridge = crate::workspace_manager::Access {
                    address: address.to_string_lossy().parse().map_err(error)?,
                    token: token.to_string_lossy().into_owned(),
                };
                Some(SessionAccess { bridge, manager })
            }
            _ => return Err("工作区工具连接参数无效".into()),
        };
        serve(&PathBuf::from(root), &session.to_string_lossy(), access.as_ref())
    })();
    if let Err(error) = result {eprintln!("{error}");std::process::exit(1);}
    true
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tool_reads_exclude_local_snapshots_without_removing_them_from_saved_nodes() {
        let root = std::env::temp_dir().join(format!("northstar-node-snapshots-{}", uuid::Uuid::new_v4()));
        let store = Store::open(root.clone()).unwrap();
        std::fs::create_dir(root.join("agents")).unwrap();
        let agents = Connection::open(root.join("agents/agent-sessions.sqlite3")).unwrap();
        agents.execute_batch("CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT);").unwrap();
        let session = json!({"workspaceId":"w","nodeId":"n","runs":[{"id":"r","state":"running"}]});
        agents.execute("INSERT INTO agent_sessions VALUES('s',?1)", [session.to_string()]).unwrap();
        let original = json!({
            "id":"n","parentId":null,"kind":"root","title":"Review","body":"Current text","progress":20,
            "materials":[{"id":"m","title":"Doc","target":"https://example.com","output":true,"metadata":"private"}],
            "updates":[{"id":"u","text":"Checked","at":1,"sessionId":"s","metadata":"private"}],
            "references":[{"workspaceId":"other","body":"private reference"}],
            "decisions":[{"text":"private judgment","evidence":{"body":"private version"}}],
            "sourceMessage":{"excerpt":"private original text"},"sourceArtifactId":"private id",
            "metadata":"private field"
        });
        let snapshot = json!({"version":2,"activeId":"w","spaces":[
            {"id":"w","name":"Work","nodes":[original,{"id":"child","parentId":"n","title":"Next",
              "task":true,"progress":0,"body":"private child body","references":[{"body":"private"}]}],"dock":{}}
        ],"sessions":[],"runs":[],"artifacts":[],"notices":[]});
        crate::workspace_state::save(&store, &snapshot).unwrap();
        drop(store);
        let store = Store::open(root).unwrap();
        let read = call(&store, "s", "northstar_node_read", &json!({"nodeId":"n"})).unwrap();
        assert_eq!(read, json!({
            "id":"n","parentId":null,"kind":"root","title":"Review","body":"Current text","progress":20,
            "materials":[{"id":"m","title":"Doc","target":"https://example.com","output":true}],
            "updates":[{"id":"u","text":"Checked","at":1,"sessionId":"s"}],
            "children":[{"id":"child","title":"Next","task":true,"progress":0}]
        }));
        let summary = call(&store, "s", "northstar_workspace_read", &json!({})).unwrap();
        assert!(!summary.to_string().contains("private"));
        call(&store, "s", "northstar_progress", &json!({"nodeId":"n","mutationId":"check","text":"Done"})).unwrap();
        let saved = crate::workspace_state::load(&store).unwrap().unwrap();
        let node = &saved["spaces"][0]["nodes"][0];
        assert_eq!(node["updates"][1]["text"], "Done");
        for key in ["references", "decisions", "sourceMessage", "sourceArtifactId", "metadata"] {
            assert_eq!(node[key], original[key]);
        }
    }

    #[test]
    fn tool_calls_are_bound_to_active_session_and_record_idempotent_source() {
        let root=std::env::temp_dir().join(format!("northstar-tool-test-{}",uuid::Uuid::new_v4()));let store=Store::open(root.clone()).unwrap();std::fs::create_dir(root.join("agents")).unwrap();let agents=Connection::open(root.join("agents/agent-sessions.sqlite3")).unwrap();agents.execute_batch("CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT);").unwrap();let mut session=json!({"workspaceId":"w","nodeId":"n","runs":[{"id":"r","state":"running"}]});agents.execute("INSERT INTO agent_sessions VALUES('s',?1)",[session.to_string()]).unwrap();
        crate::workspace_state::save(&store,&json!({"version":2,"activeId":"w","spaces":[{"id":"w","name":"Work","nodes":[{"id":"n","body":"Original","progress":20}],"dock":{}},{"id":"other","name":"Other","nodes":[{"id":"outside"}],"dock":{}}],"sessions":[],"runs":[],"artifacts":[],"notices":[]})).unwrap();
        let args=json!({"nodeId":"n","mutationId":"m","text":"Progress"});assert_eq!(call(&store,"s","northstar_progress",&args).unwrap()["sequence"],1);assert_eq!(call(&store,"s","northstar_progress",&args).unwrap()["sequence"],1);assert!(call(&store,"s","northstar_node_read",&json!({"nodeId":"outside"})).is_err());
        let current=call(&store,"s","northstar_node_read",&json!({"nodeId":"n"})).unwrap();assert!(current["children"].as_array().unwrap().is_empty());
        assert!(call(&store,"s","northstar_keep_artifact",&json!({"nodeId":"n","mutationId":"long-title","title":"x".repeat(121),"body":"Result"})).is_err());
        let db=store.db.lock().unwrap();let ops=map_ops::changes(&db,0).unwrap();assert_eq!(ops[0].session_id,"s");assert_eq!(ops[0].run_id,"r");drop(db);
        session["runs"][0]["state"]=json!("cancelled");agents.execute("UPDATE agent_sessions SET data=?1 WHERE id='s'",[session.to_string()]).unwrap();assert!(call(&store,"s","northstar_progress",&json!({"nodeId":"n","mutationId":"later","text":"After stop"})).is_err());
    }

    #[test]
    fn attaches_one_scoped_file_without_creating_a_node_and_merges_late_ui_saves() {
        let root = std::env::temp_dir().join(format!("northstar-attach-test-{}", uuid::Uuid::new_v4()));
        let store = Store::open(root.clone()).unwrap();
        let cwd = root.join("agents/workspaces/w");
        std::fs::create_dir_all(&cwd).unwrap();
        let file = cwd.join("复盘模板.html");
        std::fs::write(&file, "<p>Template</p>").unwrap();
        std::fs::write(root.join("outside.txt"), "Outside").unwrap();
        let agents = Connection::open(root.join("agents/agent-sessions.sqlite3")).unwrap();
        agents.execute_batch("CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT);").unwrap();
        let mut session = json!({"workspaceId":"w","cwd":cwd,"runs":[{"id":"r","state":"running"}]});
        agents.execute("INSERT INTO agent_sessions VALUES('s',?1)", [session.to_string()]).unwrap();
        let mut snapshot = json!({"version":2,"activeId":"w","spaces":[
            {"id":"w","name":"Work","nodes":[{"id":"n","body":"Original"}],"dock":{}},
            {"id":"other","name":"Other","nodes":[{"id":"foreign"}],"dock":{}}
        ],"sessions":[],"runs":[],"artifacts":[],"notices":[]});
        crate::workspace_state::save(&store, &snapshot).unwrap();
        let attach = |args: &Value| call(&store, "s", "northstar_attach_material", args);

        assert!(attach(&json!({"nodeId":"n","mutationId":"outside","path":root.join("outside.txt")})).is_err());
        assert!(attach(&json!({"nodeId":"foreign","mutationId":"foreign","path":file})).is_err());
        assert!(attach(&json!({"nodeId":"n","mutationId":"missing","path":"missing.html"})).is_err());
        let args = json!({"nodeId":"n","mutationId":"attach","path":"复盘模板.html"});
        let result = attach(&args).unwrap();
        assert_eq!(attach(&args).unwrap(), result);
        let mut duplicate = args.clone();
        duplicate["path"] = json!(file);
        duplicate["mutationId"] = json!("again");
        attach(&duplicate).unwrap();

        snapshot["spaces"][0]["nodes"][0]["body"] = json!("Concurrent edit");
        snapshot["spaces"][0]["nodes"][0]["materials"] = json!([{"id":"manual","title":"Existing","target":cwd.join("existing.pdf")}]);
        crate::workspace_state::save(&store, &snapshot).unwrap();
        let node = call(&store, "s", "northstar_node_read", &json!({"nodeId":"n"})).unwrap();
        assert_eq!(node["materials"].as_array().unwrap().len(), 2);
        assert_eq!(node["materials"][0]["id"], "manual");
        assert_eq!(node["materials"][1]["title"], "复盘模板.html");
        assert_eq!(node["children"], json!([]));
        assert_eq!(node["body"], "Concurrent edit");
        assert_eq!(node["updates"][0]["sessionId"], "s");
        let material = call(&store, "s", "northstar_material_read", &json!({"nodeId":"n","materialId":node["materials"][1]["id"]})).unwrap();
        assert_eq!(material["text"], "<p>Template</p>");

        session["runs"][0]["state"] = json!("cancelled");
        agents.execute("UPDATE agent_sessions SET data=?1 WHERE id='s'", [session.to_string()]).unwrap();
        assert!(attach(&args).unwrap_err().contains("工具权限已收回"));
    }

    #[test]
    fn planning_creates_real_subtasks_atomically_and_returns_reusable_ids() {
        let root = std::env::temp_dir().join(format!("northstar-subtasks-test-{}", uuid::Uuid::new_v4()));
        let store = Store::open(root.clone()).unwrap();
        std::fs::create_dir(root.join("agents")).unwrap();
        let agents = Connection::open(root.join("agents/agent-sessions.sqlite3")).unwrap();
        agents.execute_batch("CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT);").unwrap();
        let mut session = json!({"workspaceId":"w","nodeId":"n","runs":[{"id":"r","state":"running"}]});
        agents.execute("INSERT INTO agent_sessions VALUES('s',?1)", [session.to_string()]).unwrap();
        let mut snapshot = json!({"version":2,"activeId":"w","spaces":[
            {"id":"w","name":"Work","nodes":[{"id":"n","side":-1,"body":"Original"}],"dock":{}},
            {"id":"other","name":"Other","nodes":[{"id":"foreign"}],"dock":{}}
        ],"sessions":[],"runs":[],"artifacts":[],"notices":[]});
        crate::workspace_state::save(&store,&snapshot).unwrap();

        let create = |args: &Value| call(&store,"s","northstar_create_subtasks",args);
        let args = json!({"nodeId":"n","mutationId":"plan","tasks":[
            {"title":"  排查  ","body":"确认范围和影响"},{"title":"验收"}
        ]});
        let mut invalid = args.clone();
        invalid["tasks"][1]["title"] = json!("🚀".repeat(61));
        assert!(create(&invalid).is_err());
        let mut foreign = args.clone();
        foreign["nodeId"] = json!("foreign");
        assert!(create(&foreign).is_err());
        assert_eq!(crate::workspace_state::load(&store).unwrap().unwrap(),snapshot);

        let result = create(&args).unwrap();
        assert_eq!(result["nodeIds"],json!(["subtask-1-1","subtask-1-2"]));
        assert_eq!(create(&args).unwrap(),result);
        let mut different = args.clone();
        different["tasks"][0]["title"] = json!("Another task");
        assert!(create(&different).is_err());
        let first = result["nodeIds"][0].as_str().unwrap();
        let child = call(&store,"s","northstar_node_read",&json!({"nodeId":first})).unwrap();
        assert_eq!(child["title"],"排查");
        assert_eq!(child["body"],"确认范围和影响");
        assert_eq!(child["parentId"],"n");
        assert_eq!(child["task"],true);
        assert_eq!(child["side"],-1);
        assert_eq!(child["updates"][0]["sessionId"],"s");
        create(&json!({"nodeId":first,"mutationId":"refine","tasks":[{"title":"核对日志"}]})).unwrap();

        snapshot["spaces"][0]["nodes"][0]["body"] = json!("Concurrent edit");
        crate::workspace_state::save(&store,&snapshot).unwrap();
        let saved = crate::workspace_state::load(&store).unwrap().unwrap();
        assert_eq!(saved["spaces"][0]["nodes"][0]["body"],"Concurrent edit");
        assert_eq!(saved["spaces"][0]["nodes"][0]["task"],true);
        assert_eq!(saved["spaces"][0]["nodes"][3]["parentId"],first);
        assert_eq!(saved["sessions"],json!([]));

        let mut too_full = snapshot.clone();
        too_full["spaces"][0]["nodes"].as_array_mut().unwrap()
            .extend((0..248).map(|index| json!({"id":format!("local-{index}")})));
        assert!(crate::workspace_state::save(&store,&too_full).is_err());
        assert_eq!(crate::workspace_state::load(&store).unwrap().unwrap(),saved);

        let mut full = saved;
        full["spaces"][0]["nodes"].as_array_mut().unwrap()
            .extend((0..245).map(|index| json!({"id":format!("local-{index}")})));
        crate::workspace_state::save(&store,&full).unwrap();
        let mut overflow = args.clone();
        overflow["mutationId"] = json!("overflow");
        assert!(create(&overflow).unwrap_err().contains("250"));
        assert_eq!(crate::workspace_state::load(&store).unwrap().unwrap(),full);
        assert_eq!(map_ops::changes(&store.db.lock().unwrap(),0).unwrap().len(),2);

        session["runs"][0]["state"] = json!("cancelled");
        agents.execute("UPDATE agent_sessions SET data=?1 WHERE id='s'", [session.to_string()]).unwrap();
        assert!(create(&args).unwrap_err().contains("工具权限已收回"));
    }
}
