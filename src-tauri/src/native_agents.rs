use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{OnceLock, RwLock};
use std::{collections::HashMap, fs, io::{BufRead, BufReader, Write}, path::{Path, PathBuf}, process::{Child, ChildStdin, Command}, sync::{Arc, Mutex, Weak, atomic::{AtomicBool, AtomicU64, Ordering}, mpsc}, time::{Duration, Instant}};
#[path = "agent_providers.rs"]
mod providers;
#[path = "agent_process.rs"]
mod process;
#[path = "agent_materials.rs"]
mod agent_materials;
#[path = "worktrees.rs"]
pub(crate) mod worktrees;
#[path = "codex_feedback.rs"]
mod feedback;
#[path = "codex_options.rs"]
mod options;
#[path = "claude_model_options.rs"]
mod claude_options;
#[path = "pi_model_options.rs"]
mod pi_options;
#[path = "pi_transcript_repair.rs"]
mod pi_transcript_repair;
#[path = "chat_files.rs"]
mod chat_files;
#[path = "claude_steering.rs"]
mod claude_steering;
pub use chat_files::{ChatFile, FileSuggestion};
pub use feedback::{Activity, RunPhase};
pub use options::ModelOptions;

pub type Result<T> = std::result::Result<T, String>;
pub type Sink = Arc<dyn Fn(&AgentSession) + Send + Sync>;
pub type TranscriptSink = Arc<dyn Fn(&TranscriptFrame) + Send + Sync>;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFrame {
    pub id: String,
    pub base_revision: u64,
    pub revision: u64,
    pub messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    activity: Option<TranscriptActivityFrame>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptActivityFrame {run_id: String, items: Vec<Activity>}
#[derive(Default)]
struct Checkpoint {saved_at:u64,base_revision:u64,dirty:bool,unsaved:bool}
fn now() -> u64 {chrono::Utc::now().timestamp_millis() as u64}
fn valid_id(id: &str) -> bool {!id.is_empty() && id.len() <= 100 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {pub id: String, pub role: String, pub text: String, pub at: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub files: Vec<ChatFile>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String, pub state: String, pub started_at: u64, pub finished_at: Option<u64>, pub source_turn_id: Option<String>, pub error: Option<String>,
    #[serde(default)] pub cancel_requested: bool,
    #[serde(default)] pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub phase: Option<RunPhase>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub activity: Vec<Activity>,
    #[serde(skip)] pi_messages: PiMessageSequence,
    #[serde(skip)] claude_steers: Vec<String>,
}

#[derive(Clone, Default)]
struct PiMessageSequence {
    last: u32,
    active: Option<u32>,
}

impl PiMessageSequence {
    fn start(&mut self) -> u32 {
        self.last = self.last.saturating_add(1);
        self.active = Some(self.last);
        self.last
    }

    fn current(&mut self) -> u32 {
        match self.active {
            Some(ordinal) => ordinal,
            None => self.start(),
        }
    }

    fn finish(&mut self) {self.active = None;}
}
impl Run {
    fn start(id: String, at: u64, phase: Option<RunPhase>) -> Self {
        Self {id,state:"running".into(),started_at:at,finished_at:None,source_turn_id:None,error:None,
            cancel_requested:false,context:None,phase,activity:Vec::new(),pi_messages:PiMessageSequence::default(),claude_steers:Vec::new()}
    }
    fn is_active(&self) -> bool {matches!(self.state.as_str(), "running" | "needs_input")}
    fn advance_phase(&mut self, phase: RunPhase) {self.phase = self.phase.max(Some(phase));}
    fn settle_activity(&mut self) {feedback::settle(&mut self.activity, &self.state);}
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {pub id: String, pub kind: String, pub title: String, pub payload: Value, pub source_id: Value}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClaudePermissionMode {
    #[default]
    #[serde(rename = "default", alias = "manual")]
    Manual,
    AcceptEdits,
    Auto,
    Plan,
}
impl ClaudePermissionMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "default",
            Self::AcceptEdits => "acceptEdits",
            Self::Auto => "auto",
            Self::Plan => "plan",
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String, pub workspace_id: String, pub node_id: Option<String>, pub backend: String, pub title: String,
    pub cwd: String, pub source_id: Option<String>, pub created_at: u64, pub revision: u64,
    pub messages: Vec<Message>, pub runs: Vec<Run>, pub requests: Vec<Request>, pub error: Option<String>,
    #[serde(default)]
    pub workspace_manager: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<worktrees::Worktree>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_permission_mode: Option<ClaudePermissionMode>,
}
fn mark_host_exit(session: &mut AgentSession) {
    let mut changed = false;
    for run in &mut session.runs {
        if ["running", "needs_input"].contains(&run.state.as_str()) {
            run.state = if run.cancel_requested {"cancelled"} else {"interrupted"}.into();
            run.finished_at = Some(now());
        } else if run.state == "failed" && run.error.as_deref() == Some("上次执行随宿主退出而中断，可继续此会话。") {
            run.state = "interrupted".into();
        } else {continue;}
        run.error = None;
        run.settle_activity();
        changed = true;
    }
    if changed {session.requests.clear(); session.revision += 1;}
}
#[derive(Serialize)]
pub struct Backend {pub id: String, pub available: bool, pub detail: String}
#[derive(Clone)]
pub struct WorkspaceTools {pub executable: PathBuf, pub root: PathBuf, pub definitions: Value}
pub struct ToolConfig {pub command: String, pub args: Vec<String>, pub definitions: Value}

pub(crate) struct PreparedSession {
    workspace_id: String,
    backend: String,
    title: String,
    cwd: String,
    workspace_manager: bool,
}

#[derive(Default)]
struct ReaderOwner {
    startup_run: String,
    attached: AtomicBool,
    retired: AtomicBool,
    claude_pending: Mutex<Option<claude_steering::Pending>>,
}
impl ReaderOwner {
    fn applies_to(&self, session: &AgentSession) -> bool {
        !self.retired.load(Ordering::SeqCst) && (self.attached.load(Ordering::SeqCst)
            || session.runs.last().is_some_and(|run| run.id == self.startup_run))
    }
}
struct Rpc {
    writer: Mutex<ChildStdin>, child: Mutex<Child>, pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>, serial: AtomicU64,
    backend: String,
    pi_web: bool,
    ownership: process::Ownership,
    reader: Arc<ReaderOwner>,
    steering: Mutex<()>,
    pi_steer_dispatched: AtomicBool,
}
const PI_WEB_CONNECTION_FAILED: &str = "网页 ChatGPT 连接失败，请确认 Edge 中的 ChatGPT 已登录且页面可用";
const PI_WEB_BUSY: &str = "网页 ChatGPT 正在被另一条 pi-web 会话使用。退出那条会话后可以重试。";

impl Drop for Rpc {fn drop(&mut self) {self.ownership.group.stop(); if let Ok(child) = self.child.get_mut() {let _ = child.kill(); let _ = child.wait();}}}
impl Rpc {
    fn start(mut command: Command, backend: String, token: Option<String>, pi_web: bool, events: Option<(Weak<AgentHost>, String, String)>) -> Result<Arc<Self>> {
        let mut child = command.spawn().map_err(|e| format!("无法启动执行器：{e}"))?;
        let ownership = match process::Ownership::attach(&child, token, pi_web) {
            Ok(owner) => owner,
            Err(error) => {let _ = child.kill(); let _ = child.wait(); return Err(error);}
        };
        let writer = child.stdin.take().ok_or("无法连接执行器输入")?;
        let stdout = child.stdout.take().ok_or("无法连接执行器输出")?;
        let stderr = child.stderr.take().ok_or("无法连接执行器错误流")?;
        // Drain diagnostics, without retaining provider configuration or credentials.
        let group = ownership.group.clone();
        let (diagnostics, web_diagnostics) = mpsc::channel();
        std::thread::spawn(move || {
            let mut browser_busy = false;
            for line in BufReader::new(stderr).lines().map_while(std::result::Result::ok) {
                group.observe(&line);
                browser_busy |= pi_web && line.contains("is using ChatGPT; not waiting (--busy fail)");
            }
            if pi_web {let _ = diagnostics.send(browser_busy);}
        });
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let reader = Arc::new(ReaderOwner {startup_run: events.as_ref().map(|(_, _, run)| run.clone()).unwrap_or_default(), ..Default::default()});
        let rpc = Arc::new(Self {writer: Mutex::new(writer), child: Mutex::new(child), pending: pending.clone(), serial: AtomicU64::new(1), backend: backend.clone(), pi_web, ownership,reader:reader.clone(),steering:Mutex::new(()),pi_steer_dispatched:AtomicBool::new(false)});
        std::thread::spawn(move || read_protocol(stdout, pending, events, backend, pi_web.then_some(web_diagnostics), reader));
        Ok(rpc)
    }
    fn terminate(&self) {
        self.ownership.group.stop();
        if let Ok(mut child) = self.child.lock() {let _ = child.kill();}
    }
    fn write(&self, value: Value) -> Result<()> {
        let mut writer = self.writer.lock().map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut *writer, &value).map_err(|e| e.to_string())?;
        writer.write_all(b"\n").and_then(|_| writer.flush()).map_err(|e| e.to_string())
    }
    fn request(&self, method: &str, params: Value) -> Result<Value> {
        self.request_with_timeout(method, params, Duration::from_secs(if ["turn/interrupt", "interrupt", "abort"].contains(&method) {5} else {45}))
    }
    fn request_with_timeout(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        self.request_while(method, params, timeout, None)
    }
    fn request_while(&self, method: &str, params: Value, timeout: Duration, active: Option<&dyn Fn() -> bool>) -> Result<Value> {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(); self.pending.lock().map_err(|e| e.to_string())?.insert(id, tx);
        if let Err(error) = self.write(providers::wire_request(&self.backend, id, method, params)) {self.pending.lock().unwrap().remove(&id); return Err(error);}
        let deadline = Instant::now() + timeout;
        let reply = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let Some(active) = active else {break rx.recv_timeout(remaining);};
            if !active() || remaining.is_zero() {break Err(mpsc::RecvTimeoutError::Timeout);}
            match rx.recv_timeout(remaining.min(Duration::from_millis(350))) {
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                reply => break reply,
            }
        };
        self.pending.lock().unwrap().remove(&id);
        let reply = reply.map_err(|_| format!("{method} 未收到执行器响应"))?;
        if let Some(error) = reply.get("error") {return Err(error.get("message").and_then(Value::as_str).unwrap_or("执行器请求失败").to_string());}
        Ok(reply["result"].clone())
    }
    fn initialize_codex(&self, timeout: Duration) -> Result<()> {
        self.request_with_timeout("initialize", json!({"clientInfo":{"name":"northstar_workbench","title":"Draftway","version":env!("CARGO_PKG_VERSION")}}), timeout)?;
        self.write(json!({"method":"initialized"}))
    }
}
type ModelCatalogKey = (String, String, Option<String>);
type CatalogFlight = Arc<OnceLock<Result<ModelOptions>>>;
pub type ModelCatalogSink = Arc<dyn Fn(&str, &str) + Send + Sync>;
const CATALOG_FRESH_FOR: Duration = Duration::from_secs(300);
const CATALOG_SAVED_FOR_MS: u64 = 24 * 60 * 60 * 1000;

struct CachedModelCatalog {
    saved_at: u64,
    checked_at: Option<Instant>,
    options: ModelOptions,
}
impl CachedModelCatalog {
    fn fresh(&self) -> bool {self.checked_at.is_some_and(|at| at.elapsed() < CATALOG_FRESH_FOR)}
}

#[derive(Default)]
struct ModelCatalogEntry {
    cached: Option<CachedModelCatalog>,
    flight: Option<CatalogFlight>,
}

pub struct AgentHost {
    root: PathBuf, db: Mutex<Connection>, sessions: Mutex<HashMap<String, AgentSession>>, runtimes: Mutex<HashMap<String, Arc<Rpc>>>, sink: Sink,
    checkpoints: Mutex<HashMap<String, Checkpoint>>,
    transcript_sink:Mutex<Option<TranscriptSink>>,
    tools: Mutex<Option<WorkspaceTools>>,
    materials: agent_materials::AgentMaterials,
    manager_bridge: Mutex<Option<crate::workspace_manager::Bridge>>,
    manager_creation: Mutex<()>,
    model_catalogs: Mutex<HashMap<ModelCatalogKey, ModelCatalogEntry>>,
    workspace_probe_gate: RwLock<()>,
    worktree_gate: RwLock<()>,
    model_catalog_sink: Mutex<Option<ModelCatalogSink>>,
    claude_permission_gate: Mutex<()>,
    maintenance: AtomicBool,
}
impl AgentHost {
    pub fn open(root: PathBuf, sink: Sink) -> Result<Arc<Self>> {
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let db = Connection::open(root.join("agent-sessions.sqlite3")).map_err(|e| e.to_string())?;
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS agent_sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)));
            CREATE TABLE IF NOT EXISTS agent_model_catalog(backend TEXT NOT NULL, cwd TEXT NOT NULL, saved_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backend,cwd));").map_err(|e| e.to_string())?;
        let mut sessions = HashMap::new();
        {let mut query = db.prepare("SELECT data FROM agent_sessions").map_err(|e| e.to_string())?;
        for row in query.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())? {
            let mut session: AgentSession = serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            mark_host_exit(&mut session);
            if pi_transcript_repair::repair(&mut session, &root.join("provider-sessions")) {session.revision += 1;}
            sessions.insert(session.id.clone(), session);
        }}
        let mut catalogs = HashMap::new();
        {
            let oldest = now().saturating_sub(CATALOG_SAVED_FOR_MS);
            let _ = db.execute("DELETE FROM agent_model_catalog WHERE saved_at < ?1", [oldest]);
            let mut query = db.prepare("SELECT backend,cwd,saved_at,data FROM agent_model_catalog ORDER BY saved_at DESC LIMIT 80").map_err(|e| e.to_string())?;
            let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, u64>(2)?, row.get::<_, String>(3)?))).map_err(|e| e.to_string())?;
            for (backend, cwd, saved_at, data) in rows.flatten() {
                if saved_at >= oldest {
                    if let Ok((mut options, scope)) = serde_json::from_str::<(ModelOptions, Vec<String>)>(&data) {
                        options.picker_scope = scope;
                        catalogs.insert((backend, cwd, None), ModelCatalogEntry {cached: Some(CachedModelCatalog {saved_at, checked_at: None, options}), flight: None});
                    }
                }
            }
        }
        let host = Arc::new(Self {root, db: Mutex::new(db), sessions: Mutex::new(sessions), runtimes: Mutex::new(HashMap::new()), sink, checkpoints: Mutex::new(HashMap::new()), transcript_sink:Mutex::new(None),tools: Mutex::new(None),materials: Default::default(),manager_bridge:Mutex::new(None),manager_creation:Mutex::new(()),model_catalogs:Mutex::new(catalogs),workspace_probe_gate:RwLock::new(()),worktree_gate:RwLock::new(()),model_catalog_sink:Mutex::new(None),claude_permission_gate:Mutex::new(()),maintenance:AtomicBool::new(false)});
        for session in host.list()? {host.persist(&session)?;}
        let owner=Arc::downgrade(&host);
        std::thread::spawn(move || loop {std::thread::sleep(Duration::from_millis(33));let Some(host)=owner.upgrade() else {break;};host.flush_streams();});
        Ok(host)
    }
    fn persist(&self, session: &AgentSession) -> Result<()> {
        self.db.lock().map_err(|e| e.to_string())?.execute("INSERT INTO agent_sessions(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data", params![session.id, serde_json::to_string(session).map_err(|e| e.to_string())?]).map_err(|e| e.to_string())?; Ok(())
    }
    pub fn list(&self) -> Result<Vec<AgentSession>> {let mut all: Vec<_> = self.sessions.lock().map_err(|e| e.to_string())?.values().cloned().collect(); all.sort_by_key(|s| s.created_at); Ok(all)}
    pub fn session(&self, id: &str) -> Result<AgentSession> {self.sessions.lock().map_err(|e| e.to_string())?.get(id).cloned().ok_or_else(|| "会话不存在".into())}
    pub fn rename(&self, id: &str, title: &str) -> Result<AgentSession> {
        let title=title.trim();if title.is_empty() || title.chars().count()>100 || title.contains(['\r','\n']) {return Err("会话名称须为 1–100 个字符，且不能换行。".into());}
        let snapshot={let mut sessions=self.sessions.lock().map_err(|e|e.to_string())?;
            if self.maintenance.load(Ordering::SeqCst){return Err("正在恢复会话，请稍后重试".into());}
            let mut session=sessions.get(id).cloned().ok_or("会话不存在")?;session.title=title.into();session.revision+=1;
            self.persist(&session)?;sessions.insert(id.into(),session.clone());session};
        (self.sink)(&snapshot);Ok(snapshot)
    }
    pub fn delete(&self, ids: &[String], workspace_id: Option<&str>) -> Result<Vec<String>> {
        let mut sessions=self.sessions.lock().map_err(|e|e.to_string())?;
        if self.maintenance.load(Ordering::SeqCst){return Err("正在恢复会话，请稍后重试".into());}
        let targets:Vec<String>=sessions.values().filter(|s|ids.contains(&s.id)||workspace_id==Some(s.workspace_id.as_str())).map(|s|s.id.clone()).collect();
        if targets.iter().any(|id|sessions[id].worktree.as_ref().is_some_and(|tree|!tree.removed)) {
            return Err("请先在会话的 Git 审查中处理并移除工作树，再删除会话或工作区。".into());
        }
        if targets.iter().any(|id|sessions[id].runs.iter().any(|r|["running","needs_input"].contains(&r.state.as_str()))) {return Err("请先停止正在执行或等待输入的会话，再删除。".into());}
        let mut db=self.db.lock().map_err(|e|e.to_string())?;let tx=db.transaction().map_err(|e|e.to_string())?;
        for id in &targets {tx.execute("DELETE FROM agent_sessions WHERE id=?1",[id]).map_err(|e|e.to_string())?;}
        tx.commit().map_err(|e|e.to_string())?;
        let mut clocks=self.checkpoints.lock().map_err(|e|e.to_string())?;
        let mut runtimes=self.runtimes.lock().map_err(|e|e.to_string())?;
        for id in &targets {sessions.remove(id);clocks.remove(id);if let Some(runtime)=runtimes.remove(id){runtime.ownership.group.stop();}}
        Ok(targets)
    }
    pub fn reconcile_nodes(&self,snapshot:&Value)->Result<()> {
        let changes={let sessions=self.sessions.lock().map_err(|e|e.to_string())?;sessions.values().filter_map(|session|{
            let front=snapshot["sessions"].as_array()?.iter().find(|s|s["id"]==session.id&&s["workspaceId"]==session.workspace_id)?;
            let space=snapshot["spaces"].as_array()?.iter().find(|w|w["id"]==session.workspace_id)?;
            let desired=front["nodeId"].as_str().filter(|id|space["nodes"].as_array().is_some_and(|nodes|nodes.iter().any(|n|n["id"]==*id))).map(String::from);
            (desired!=session.node_id).then(||(session.id.clone(),session.node_id.clone(),desired))
        }).collect::<Vec<_>>()};
        for (id,expected,desired) in changes {self.update(&id,|session|{if session.node_id==expected {session.node_id=desired;}})?;}
        Ok(())
    }
    pub fn configure_tools(&self, tools: WorkspaceTools) {if let Ok(mut config)=self.tools.lock(){*config=Some(tools);}}
    pub fn configure_materials(&self, store: Arc<crate::store::Store>) { self.materials.configure(store); }
    pub(crate) fn configure_manager(&self, bridge: crate::workspace_manager::Bridge) -> Result<()> {
        *self.manager_bridge.lock().map_err(|e|e.to_string())? = Some(bridge);
        Ok(())
    }
    pub fn configure_transcript_sink(&self,sink:TranscriptSink){*self.transcript_sink.lock().unwrap()=Some(sink);}
    fn update(&self, id: &str, change: impl FnOnce(&mut AgentSession)) -> Result<AgentSession> {
        self.update_stream(id, false, change)?.ok_or_else(||"执行记录快照未发布".into())
    }
    fn update_stream(&self, id: &str, stream: bool, change: impl FnOnce(&mut AgentSession)) -> Result<Option<AgentSession>> {
        let (snapshot, saved, previous_run) = {
            let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            if self.maintenance.load(Ordering::SeqCst){return Err("正在恢复会话，请稍后重试".into());}
            let session = sessions.get_mut(id).ok_or("会话不存在")?;
            let phase = session.runs.last().and_then(|run| run.phase);
            let previous_run = (!stream).then(|| session.runs.last().filter(|run| run.is_active()).map(|run| run.id.clone())).flatten();
            change(session); session.revision += 1;
            if let Some(run) = session.runs.last_mut() {run.settle_activity();}
            let mut clocks=self.checkpoints.lock().map_err(|e|e.to_string())?;let clock=clocks.entry(id.into()).or_default();
            // The lifecycle snapshot carries the first response phase; subsequent text stays on the compact stream.
            if stream && phase == session.runs.last().and_then(|run| run.phase) {clock.dirty=true;clock.unsaved=true;return Ok(None);}
            *clock=Checkpoint{saved_at:now(),base_revision:session.revision,..Default::default()};
            let saved = self.persist(session);
            if let Err(error) = &saved {session.error = Some(format!("执行记录保存失败：{error}")); session.requests.clear(); if let Some(run) = session.runs.last_mut() {run.state = "failed".into(); run.finished_at = Some(now()); run.error = session.error.clone(); run.settle_activity();}}
            (Some(session.clone()), saved, previous_run)
        };
        if saved.is_err() {self.retire_runtime(id, None);}
        if let Some(snapshot)=&snapshot {
            if !stream { self.materials.observe(snapshot, previous_run.as_deref()); }
            (self.sink)(snapshot);
        }
        saved?; Ok(snapshot)
    }
    fn flush_streams(&self){
        let mut frames=Vec::new();let mut snapshots=Vec::new();let mut failed=Vec::new();
        let sink = {
            let mut sessions=self.sessions.lock().unwrap();if self.maintenance.load(Ordering::SeqCst){return;}
            let sink=self.transcript_sink.lock().unwrap().clone();
            let mut clocks=self.checkpoints.lock().unwrap();let at=now();
            for (id,clock) in clocks.iter_mut(){
                let Some(session)=sessions.get_mut(id) else {continue;};
                if clock.unsaved&&at.saturating_sub(clock.saved_at)>=1000 {
                    clock.saved_at=at;clock.unsaved=false;
                    if let Err(error)=self.persist(session){
                        session.error=Some(format!("执行记录保存失败：{error}"));session.requests.clear();session.revision+=1;
                        if let Some(run)=session.runs.last_mut(){run.state="failed".into();run.finished_at=Some(at);run.error=session.error.clone();run.settle_activity();}
                        clock.dirty=false;clock.base_revision=session.revision;failed.push(id.clone());snapshots.push(session.clone());continue;
                    }
                }
                if !clock.dirty {continue;}clock.dirty=false;
                if sink.is_some(){
                    // Only this turn crosses IPC; historical messages remain in the transcript store.
                    let start=session.messages.iter().rposition(|m|m.role=="user").map_or(0,|i|i+1);
                    let activity = session.runs.last().and_then(|run| {
                        let items: Vec<_> = feedback::live_output(&run.activity).cloned().collect();
                        (!items.is_empty()).then(|| TranscriptActivityFrame {run_id: run.id.clone(), items})
                    });
                    frames.push(TranscriptFrame{id:id.clone(),base_revision:clock.base_revision,revision:session.revision,messages:session.messages[start..].to_vec(),activity});
                }else{snapshots.push(session.clone());}
            }
            sink
        };
        for id in failed{self.materials.discard(&id);self.retire_runtime(&id, None);}
        for snapshot in snapshots{(self.sink)(&snapshot);}
        if let Some(sink)=sink{for frame in frames{sink(&frame);}}
    }
    pub fn create(&self, id: String, workspace_id: String, node_id: Option<String>, backend: String, title: String, cwd: Option<String>) -> Result<AgentSession> {
        self.create_with_role(id, workspace_id, node_id, backend, title, cwd, false)
    }
    pub(crate) fn open_manager(&self, workspace_id: String, backend: String, cwd: Option<String>) -> Result<AgentSession> {
        if self.manager_bridge.lock().map_err(|e|e.to_string())?.is_none() {return Err("AI 管家工具未初始化".into());}
        let _creation = self.manager_creation.lock().map_err(|e|e.to_string())?;
        if let Some(session) = self.list()?.into_iter().find(|s| s.workspace_manager && s.workspace_id == workspace_id) {
            return Ok(session);
        }
        self.create_with_role(uuid::Uuid::new_v4().to_string(), workspace_id, None, backend, "AI 管家".into(), cwd, true)
    }
    pub(crate) fn check_manager_run_id(&self, target: &str, id: &str) -> Result<()> {
        let sessions = self.sessions.lock().map_err(|e|e.to_string())?;
        if sessions.values().any(|s| s.id != target && s.runs.iter().any(|run| run.id == id)) {
            return Err("执行标识已用于其他会话".into());
        }
        Ok(())
    }
    fn create_with_role(&self, id: String, workspace_id: String, node_id: Option<String>, backend: String, title: String, cwd: Option<String>, workspace_manager: bool) -> Result<AgentSession> {
        if !valid_id(&id) || node_id.as_ref().is_some_and(|id| !valid_id(id)) {return Err("会话归属标识无效".into());}
        if let Ok(existing) = self.session(&id) {if existing.workspace_id == workspace_id && existing.backend == backend {return Ok(existing);} return Err("会话标识已被占用".into());}
        let prepared = self.prepare_session(workspace_id, backend, title, cwd, workspace_manager)?;
        self.register_session(id, node_id, prepared)
    }
    pub(crate) fn prepare_session(&self, workspace_id: String, backend: String, title: String, cwd: Option<String>, workspace_manager: bool) -> Result<PreparedSession> {
        if !valid_id(&workspace_id) {return Err("会话归属标识无效".into());}
        if !["codex", "claude", "pi"].contains(&backend.as_str()) {return Err("不支持的执行器".into());}
        if providers::discover(&backend).is_none() {return Err("未找到所选执行器，请先安装或确认 WSL 中的命令可用。".into());}
        let cwd = self.workspace_cwd(&workspace_id, cwd)?;
        Ok(PreparedSession { workspace_id, backend, title, cwd, workspace_manager })
    }
    pub(crate) fn register_session(&self, id: String, node_id: Option<String>, prepared: PreparedSession) -> Result<AgentSession> {
        let PreparedSession { workspace_id, backend, title, cwd, workspace_manager } = prepared;
        let session = AgentSession {
            id: id.clone(), workspace_id, node_id, backend,
            title: if title.trim().is_empty() {"新的会话".into()} else {title.chars().take(100).collect()},
            cwd, source_id: None, created_at: now(), revision: 1, messages: Vec::new(),
            runs: Vec::new(), requests: Vec::new(), error: None, effective_model: None,
            effective_effort: None, claude_permission_mode: None, workspace_manager, worktree: None,
        };
        {
            let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
            if let Some(existing) = sessions.get(&id) {
                if existing.workspace_id == session.workspace_id && existing.backend == session.backend {
                    return Ok(existing.clone());
                }
                return Err("会话标识已被占用".into());
            }
            self.persist(&session)?;
            sessions.insert(id, session.clone());
        }
        (self.sink)(&session);
        Ok(session)
    }
    fn workspace_cwd(&self, workspace_id: &str, cwd: Option<String>) -> Result<String> {
        let _probe = self.workspace_probe_gate.read().map_err(|e| e.to_string())?;
        if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
        let directory = if let Some(cwd) = cwd.filter(|s| !s.trim().is_empty()) {PathBuf::from(cwd)} else {let directory = self.root.join("workspaces").join(workspace_id); fs::create_dir_all(&directory).map_err(|e| e.to_string())?; directory};
        let directory = directory.canonicalize().map_err(|e| format!("工作目录不可用：{e}"))?;
        if !directory.is_dir() {return Err("请选择文件夹作为工作目录".into());}
        if self.root.parent().and_then(|p|p.canonicalize().ok()).is_some_and(|root|directory.starts_with(root.join("worktrees"))) {
            return Err("请为普通会话选择原项目目录。独立工作树仅供所属会话使用。".into());
        }
        let value = directory.to_string_lossy();
        Ok(if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {format!(r"\\{unc}")} else {value.strip_prefix(r"\\?\").unwrap_or(&value).to_string()})
    }
    fn model_catalog_key(session: &AgentSession) -> ModelCatalogKey {
        let source = session.source_id.clone().filter(|_| session.backend == "codex" && session.effective_model.is_none());
        (session.backend.clone(), session.cwd.clone(), source)
    }
    fn cached_model_catalog(&self, key: &ModelCatalogKey) -> Result<Option<ModelOptions>> {
        let catalogs = self.model_catalogs.lock().map_err(|e| e.to_string())?;
        Ok(catalogs.get(key).and_then(|entry| entry.cached.as_ref()).filter(|cached| cached.fresh()).map(|cached| cached.options.clone()))
    }
    fn effective_model_options(mut catalog: ModelOptions, session: &AgentSession) -> ModelOptions {
        if session.effective_model.is_some() {
            if catalog.model != session.effective_model || session.effective_effort.is_some() {
                catalog.effort = session.effective_effort.clone();
            }
            catalog.model = session.effective_model.clone();
        }
        catalog
    }
    pub fn configure_model_catalog_sink(&self, sink: ModelCatalogSink) {
        if let Ok(mut stored) = self.model_catalog_sink.lock() {*stored = Some(sink);}
    }
    fn fetch_model_catalog(&self, (backend, cwd, thread_id): &ModelCatalogKey) -> Result<ModelOptions> {
        let _probe = self.workspace_probe_gate.read().map_err(|e| e.to_string())?;
        if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
        let provider = providers::discover(backend).ok_or("未找到本机或 WSL 执行器")?;
        let (command, _, token) = provider.command(cwd, None, &self.root.join("provider-sessions"), None, true, (None, None), ClaudePermissionMode::default())?;
        let rpc = Rpc::start(command, backend.clone(), token, false, None)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        match backend.as_str() {
            "codex" => {
                rpc.initialize_codex(deadline.saturating_duration_since(Instant::now()))?;
                let request = |method: &str, params| rpc.request_with_timeout(method, params, deadline.saturating_duration_since(Instant::now()));
                let mut catalog = ModelOptions::read(cwd, request)?;
                if let Some(thread_id) = thread_id {
                    if let Ok(result) = request("thread/read", json!({"threadId": thread_id, "includeTurns": false})) {
                        let thread = &result["thread"];
                        if let Some(model) = options::string(thread, "model") {
                            catalog.model = Some(model);
                            catalog.effort = options::string(thread, "reasoningEffort");
                        }
                    }
                }
                Ok(catalog)
            },
            "claude" => claude_options::read(&rpc, deadline),
            "pi" => {
                let web_available = providers::discover_pi_web().is_some();
                let deadline = Instant::now() + Duration::from_secs(15);
                pi_options::read(&rpc, deadline, web_available, |models| provider.pi_model_scope(cwd, models))
            },
            _ => Err("执行器类型无效".into()),
        }
    }
    fn finish_model_catalog(&self, key: &ModelCatalogKey, flight: &CatalogFlight) -> Result<ModelOptions> {
        flight.get_or_init(|| {
            let outcome = self.fetch_model_catalog(key);
            let saved_at = now();
            if let Ok(options) = &outcome {
                if key.2.is_none() && !self.maintenance.load(Ordering::SeqCst) {
                    if let (Ok(data), Ok(db)) = (serde_json::to_string(&(options, &options.picker_scope)), self.db.lock()) {
                        let _ = db.execute("INSERT INTO agent_model_catalog(backend,cwd,saved_at,data) VALUES(?1,?2,?3,?4)
                            ON CONFLICT(backend,cwd) DO UPDATE SET saved_at=excluded.saved_at,data=excluded.data", params![key.0,key.1,saved_at,data]);
                    }
                }
            }
            if let Ok(mut catalogs) = self.model_catalogs.lock() {
                if let Some(entry) = catalogs.get_mut(key) {
                    entry.flight = None;
                    if let Ok(options) = &outcome {
                        entry.cached = Some(CachedModelCatalog {saved_at, checked_at: Some(Instant::now()), options: options.clone()});
                    }
                }
            }
            if outcome.is_ok() {
                let sink = self.model_catalog_sink.lock().ok().and_then(|sink| sink.clone());
                if let Some(sink) = sink {sink(&key.0, &key.1);}
            }
            outcome
        }).clone()
    }
    fn model_catalog(self: &Arc<Self>, key: ModelCatalogKey, wait_for_refresh: bool) -> Result<ModelOptions> {
        let (previous, flight, started) = {
            let mut catalogs = self.model_catalogs.lock().map_err(|e| e.to_string())?;
            let oldest = now().saturating_sub(CATALOG_SAVED_FOR_MS);
            catalogs.retain(|_, entry| entry.flight.is_some() || entry.cached.as_ref().is_some_and(|row| row.saved_at >= oldest));
            let entry = catalogs.entry(key.clone()).or_default();
            if let Some(cached) = entry.cached.as_ref().filter(|row| row.fresh()) {return Ok(cached.options.clone());}
            let previous = entry.cached.as_ref().map(|row| row.options.clone());
            let started = entry.flight.is_none();
            let flight = entry.flight.get_or_insert_with(|| Arc::new(OnceLock::new())).clone();
            (previous, flight, started)
        };
        if let Some(previous) = previous.filter(|_| !wait_for_refresh) {
            if started {
                let host = self.clone();
                std::thread::spawn(move || {let _ = host.finish_model_catalog(&key, &flight);});
            }
            return Ok(previous);
        }
        self.finish_model_catalog(&key, &flight)
    }
    pub fn prefetch_model_options(self: &Arc<Self>, backend: String, workspace_id: String, cwd: Option<String>) -> Result<()> {
        if !valid_id(&workspace_id) || !["codex", "claude", "pi"].contains(&backend.as_str()) {return Err("执行器或工作区无效".into());}
        let cwd = self.workspace_cwd(&workspace_id, cwd)?;
        self.model_catalog((backend, cwd, None), true).map(|_| ())
    }
    pub fn model_options(self: &Arc<Self>, id: &str) -> Result<ModelOptions> {
        let session = self.session(id)?;
        let catalog = self.model_catalog(Self::model_catalog_key(&session), false)?;
        let mut catalog = Self::effective_model_options(catalog, &self.session(id)?);
        if session.workspace_manager {
            catalog.models.retain(|option| option.model != pi_options::WEB_MODEL);
        }
        if !catalog.picker_scope.is_empty() {
            let scoped = catalog.picker_scope.iter()
                .filter_map(|id| catalog.models.iter().find(|model| &model.model == id).cloned())
                .collect::<Vec<_>>();
            if !scoped.is_empty() {catalog.models = scoped;}
        }
        Ok(catalog)
    }
    fn connect(self: &Arc<Self>, id: &str, run_id: &str, selection: (Option<&str>, Option<&str>)) -> Result<(Arc<Rpc>, Option<String>)> {
        let session = self.session(id)?;
        let pi_web = session.backend == "pi" && selection.0.or(session.effective_model.as_deref()) == Some(pi_options::WEB_MODEL);
        let existing = self.runtimes.lock().map_err(|e| e.to_string())?.get(id).cloned();
        if let Some(runtime) = existing.as_ref().filter(|rpc| rpc.pi_web == pi_web) {return Ok((runtime.clone(), None));}
        let provider = if pi_web {
            providers::discover_pi_web().ok_or("未找到 WSL 中的 pi-web，请重新检测 Pi")?
        } else {
            providers::discover(&session.backend).ok_or("未找到执行器")?
        };
        if let Some(old) = existing.as_ref().and_then(|rpc| self.retire_runtime(id, Some(&rpc.reader))) {old.terminate();}
        let mut tools = if pi_web {None} else {
            self.tools.lock().map_err(|e| e.to_string())?.clone().map(|tools|ToolConfig{command:tools.executable.to_string_lossy().into(),args:vec!["--northstar-mcp".into(),tools.root.to_string_lossy().into(),id.into()],definitions:tools.definitions})
        };
        {
            let bridge = self.manager_bridge.lock().map_err(|e|e.to_string())?;
            if let (Some(tools), Some(bridge)) = (tools.as_mut(), bridge.as_ref()) {
                let access = bridge.access(id)?;
                tools.args.extend([access.address.to_string(), access.token]);
                if !session.workspace_manager {tools.args.push("node".into());}
                tools.definitions = crate::workspace_tools::definitions_for_session(session.workspace_manager);
            } else if session.workspace_manager {
                return Err("AI 管家工具未初始化".into());
            }
        }
        // Serialize launching Claude with mode changes so a new process reads the latest selection.
        let is_claude = session.backend == "claude";
        let _permission_guard = is_claude
            .then(|| self.claude_permission_gate.lock().map_err(|e| e.to_string())).transpose()?;
        let permission_mode = if is_claude {
            self.session(id)?.claude_permission_mode.unwrap_or_default()
        } else {ClaudePermissionMode::default()};
        let (command, planned, token) = provider.command(&session.cwd, session.source_id.as_deref(), &self.root.join("provider-sessions"), tools.as_ref(), false, selection, permission_mode)?;
        let rpc = Rpc::start(command, session.backend.clone(), token, pi_web, Some((Arc::downgrade(self), id.to_string(), run_id.to_owned())))?;
        let mut effective_model = None;
        let mut effective_effort = None;
        let source = match session.backend.as_str() {
            "codex" => {
                rpc.initialize_codex(Duration::from_secs(45))?;
                let method = if session.source_id.is_some() {"thread/resume"} else {"thread/start"};
                let mut params = json!({"cwd":session.cwd,"approvalPolicy":"on-request","sandbox":"workspace-write"});
                if let Some(tools)=&tools {params["config"]=json!({"mcp_servers":{"northstar":{"command":tools.command,"args":tools.args,"enabled":true,"startup_timeout_sec":15,"required":true}}});}
                if let Some(source) = session.source_id {params["threadId"] = json!(source);}
                let thread = rpc.request(method, params)?;
                effective_model = options::string(&thread, "model");
                effective_effort = options::string(&thread, "reasoningEffort");
                thread["thread"]["id"].as_str().ok_or("Codex 未返回来源会话标识")?.to_string()
            },
            "claude" => planned.ok_or("缺少 Claude 会话标识")?,
            "pi" => {
                let result = if pi_web {
                    let active = || self.sessions.lock().is_ok_and(|sessions| sessions.get(id).is_some_and(|session| {
                        session.runs.last().is_some_and(|run| run.id == run_id && run.is_active() && !run.cancel_requested)
                    }));
                    rpc.request_while("get_state", json!({}), Duration::from_secs(70), Some(&active))
                        .map_err(|error| if error == PI_WEB_BUSY {error} else {PI_WEB_CONNECTION_FAILED.into()})?
                } else {rpc.request("get_state", json!({}))?};
                (effective_model, effective_effort) = pi_options::effective(&result);
                if pi_web && effective_model.as_deref() != Some(pi_options::WEB_MODEL) {
                    return Err("pi-web 未启用网页 ChatGPT 模型".into());
                }
                result["sessionFile"].as_str().map(String::from).or(planned).ok_or("缺少 Pi 会话文件")?
            },
            _ => return Err("执行器类型无效".into()),
        };
        let claude_launch = is_claude.then(|| source.clone());
        let mut attached = false;
        self.update(id, |session| {
            if rpc.reader.retired.load(Ordering::SeqCst) || session.runs.last().is_none_or(|run| {
                run.id != run_id || !["running", "needs_input"].contains(&run.state.as_str()) || run.cancel_requested
            }) {return;}
            // Claude's init event confirms the ID once its transcript exists.
            if claude_launch.is_none() {session.source_id = Some(source);}
            session.error = None;
            if effective_model.is_some() || session.backend == "claude" {
                session.effective_model = effective_model;
                session.effective_effort = effective_effort;
            }
            self.runtimes.lock().unwrap().insert(id.to_owned(), rpc.clone());
            rpc.reader.attached.store(true, Ordering::SeqCst);
            attached = true;
        })?;
        if !attached {
            rpc.reader.retired.store(true, Ordering::SeqCst);
            return Err("执行已结束，可继续此会话。".into());
        }
        Ok((rpc, claude_launch))
    }
    fn retire_runtime(&self, id: &str, owner: Option<&ReaderOwner>) -> Option<Arc<Rpc>> {
        let mut runtimes = self.runtimes.lock().unwrap();
        if owner.is_some_and(|expected| runtimes.get(id).is_none_or(|current| !std::ptr::eq(&*current.reader, expected))) {
            return None;
        }
        let rpc = runtimes.remove(id)?;
        rpc.reader.retired.store(true, Ordering::SeqCst);
        Some(rpc)
    }
    pub fn send(self: &Arc<Self>, id: &str, run_id: String, text: String) -> Result<AgentSession> {
        self.send_with_options(id, run_id, text, None, None, Vec::new())
    }
    pub fn suggest_files(&self, id: &str, query: &str) -> Result<Vec<FileSuggestion>> {
        let _probe = self.workspace_probe_gate.read().map_err(|e| e.to_string())?;
        if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
        let session = self.session(id)?;
        chat_files::suggestions(Path::new(&session.cwd), query)
    }
    pub fn steer(&self, id: &str, run_id: &str, message_id: &str, text: String, files: Vec<ChatFile>) -> Result<AgentSession> {
        if !valid_id(message_id) || !valid_id(run_id) || (text.trim().is_empty() && files.is_empty()) || text.len() > 100_000 {
            return Err("插话内容或标识无效".into());
        }
        let key = format!("steer-{message_id}");
        let rpc = self.runtimes.lock().map_err(|e|e.to_string())?.get(id).cloned().ok_or("执行器尚未连接")?;
        let _steering = rpc.steering.try_lock().map_err(|_|"上一条插话仍在等待确认")?;
        let session = self.session(id)?;
        let previous = session.messages.iter().find(|item| item.id == key);
        if previous.is_none() {steer_target(&session, run_id)?;}
        let prepared = {
            let _probe = self.workspace_probe_gate.read().map_err(|e|e.to_string())?;
            if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
            chat_files::prepare(Path::new(&session.cwd), &text, files)?
        };
        if let Some(previous) = previous {
            return if previous.text == text && previous.files == prepared.files {Ok(session)} else {Err("插话标识已被使用".into())};
        }
        let before = self.session(id)?;
        let (thread, turn) = steer_target(&before, run_id)?;
        if rpc.reader.retired.load(Ordering::SeqCst) {return Err("本轮执行器已断开".into());}
        let anchor = before.messages.last().map(|item| item.id.as_str());
        let sent_at = now();
        if session.backend == "claude" {
            let message = Message {id:key,role:"user".into(),text,at:sent_at,files:prepared.files.clone()};
            return self.steer_claude(id, run_id, &rpc, thread, message, prepared.claude_content());
        } else if session.backend == "pi" {
            let status = rpc.request_with_timeout("get_state", json!({}), Duration::from_secs(2))?;
            if !pi_can_steer(&status) {return Err("Pi 当前未在执行，或上一条插话仍在等待处理".into());}
            // Pi can keep steering inputs past abort or idle. Mark before dispatch so Stop
            // and the next turn both check the provider queue, including on a lost reply.
            rpc.pi_steer_dispatched.store(true, Ordering::SeqCst);
            steer_target(&self.session(id)?, run_id)?;
            let reply = rpc.request_with_timeout("steer", prepared.pi_prompt(), Duration::from_secs(10))?;
            if !reply.is_null() && reply["disposition"] != "queued" {return Err("Pi 没有将这条消息放入当前轮次的插话队列".into());}
            let status = rpc.request_with_timeout("get_state", json!({}), Duration::from_secs(2))?;
            if status["isStreaming"] != true {
                return Err("Pi 已结束执行，无法确认这条消息进入原轮次".into());
            }
            steer_target(&self.session(id)?, run_id)?;
        } else {
            let reply = rpc.request_with_timeout("turn/steer",
                json!({"threadId":thread,"expectedTurnId":turn,"input":prepared.codex_input()}), Duration::from_secs(10))?;
            if reply["turnId"].as_str() != Some(turn) {return Err("执行器未确认这条插话属于当前轮次".into());}
        }
        self.update(id, |session| {
            let message = Message {id:key,role:"user".into(),text,at:sent_at,files:prepared.files};
            record_steer(session, run_id, turn, anchor, message);
        })
    }
    fn steer_claude(&self, id: &str, run_id: &str, rpc: &Rpc, thread: &str, message: Message, content: Value) -> Result<AgentSession> {
        let input = uuid::Uuid::new_v4().to_string();
        let message_id = message.id.clone();
        let (reply, received) = mpsc::channel();
        {
            let mut pending = rpc.reader.claude_pending.lock().map_err(|e|e.to_string())?;
            if pending.is_some() {return Err("Claude 尚未确认上一条插话".into());}
            *pending = Some(claude_steering::Pending {parent_run:run_id.into(),next_run:uuid::Uuid::new_v4().to_string(),
                input:input.clone(),message,reply,expired:false});
        }
        let current = self.session(id)?;
        if rpc.reader.retired.load(Ordering::SeqCst) || !current.runs.last().is_some_and(|run|
            !run.cancel_requested && (run.id == run_id || run.source_turn_id.as_deref() == Some(input.as_str()))) {
            rpc.reader.claude_pending.lock().map_err(|e|e.to_string())?.take();
            return Err("原轮次已停止或切换".into());
        }
        let sent = rpc.write(claude_steering::user_message(Some(thread), &input, content, true));
        let failure = match sent {
            Err(error) => error,
            Ok(()) => match received.recv_timeout(Duration::from_secs(20)) {
                Ok(Ok(())) => return self.session(id),
                Ok(Err(error)) => return Err(error),
                Err(_) => "Claude 尚未回显这条消息，发送结果待确认".into(),
            },
        };
        let mut discarded = None;
        let snapshot = self.update(id, |session| {
            let Ok(mut slot) = rpc.reader.claude_pending.lock() else {return;};
            let Some(pending) = slot.as_mut().filter(|pending|pending.input == input) else {return;};
            if session.runs.last().is_some_and(|run|run.id == pending.parent_run && run.is_active()) {
                // The original turn may still be in a tool. Observe late replies and retire
                // the provider if that turn ends before acknowledging this input.
                pending.expired = true;
            } else {
                if session.runs.last().is_some_and(|run|run.id == pending.next_run && run.is_active()) {
                    mark_failure(session, "Claude 未确认续发，请查看输入区草稿。".into());
                }
                discarded = self.retire_runtime(id, Some(&rpc.reader));
                slot.take();
            }
        })?;
        if let Some(discarded) = discarded {discarded.terminate();}
        if snapshot.messages.iter().any(|item|item.id == message_id) {Ok(snapshot)} else {Err(failure)}
    }
    pub fn send_with_options(self: &Arc<Self>, id: &str, run_id: String, text: String, model: Option<String>, effort: Option<String>, files: Vec<ChatFile>) -> Result<AgentSession> {
        if (text.trim().is_empty() && files.is_empty()) || text.len() > 100_000 || !valid_id(&run_id) {return Err("消息内容或执行标识无效".into());}
        let _tree_guard = self.worktree_gate.read().map_err(|e|e.to_string())?;
        let session = self.session(id)?;
        if session.worktree.is_some() { self.validate_tree(&session)?; }
        if session.runs.iter().any(|r| ["running", "needs_input"].contains(&r.state.as_str())) {return Err("此会话仍有执行未结束".into());}
        if session.runs.iter().any(|r| r.id == run_id) {return Ok(session);}
        if session.backend == "pi" && session.workspace_manager && model.as_deref() == Some(pi_options::WEB_MODEL) {
            return Err("网页 ChatGPT 仅支持普通 Pi 会话，AI 管家需要工作区工具".into());
        }
        if model.is_some() || effort.is_some() {
            if [model.as_deref(), effort.as_deref()].into_iter().flatten().any(|value| {
                value.is_empty() || value.len() > 200 || value.starts_with('-') || value.trim() != value || value.chars().any(char::is_control)
            }) {return Err("模型或推理强度无效".into());}
            if let Some(catalog) = self.cached_model_catalog(&Self::model_catalog_key(&session))? {
                Self::effective_model_options(catalog, &session).validate(model.as_deref(), effort.as_deref())?;
            }
        }
        let prepared = {
            let _probe = self.workspace_probe_gate.read().map_err(|e| e.to_string())?;
            if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
            chat_files::prepare(Path::new(&session.cwd), &text, files)?
        };
        let existing_runtime = if matches!(session.backend.as_str(), "pi" | "claude") {
            self.runtimes.lock().map_err(|e|e.to_string())?.get(id).cloned()
        } else {None};
        let dispatch = existing_runtime.as_ref().map(|rpc|rpc.steering.try_lock().map_err(|_|"执行器正在确认插话"))
            .transpose()?;
        if let Some(rpc)=&existing_runtime {
            if rpc.reader.claude_pending.lock().map_err(|e|e.to_string())?.is_some() {
                return Err("Claude 尚未确认上一条插话".into());
            }
        }
        if let Some(rpc) = existing_runtime.as_ref().filter(|rpc|rpc.pi_steer_dispatched.load(Ordering::SeqCst)) {
            let latest = self.session(id)?;
            if latest.runs.last().is_some_and(|run| ["running","needs_input"].contains(&run.state.as_str())) {
                return Err("此会话仍有执行未结束".into());
            }
            let clean = rpc.request_with_timeout("get_state", json!({}), Duration::from_secs(2))
                .is_ok_and(|state|providers::pi_idle(&state));
            if clean {
                rpc.pi_steer_dispatched.store(false, Ordering::SeqCst);
            } else if let Some(old) = self.retire_runtime(id, Some(&rpc.reader)) {
                // A fresh runtime resumes the saved conversation with an empty in-memory queue.
                old.terminate();
            }
        }
        let mut rejected = false;
        let snapshot = self.update(id, |session| {
            if session.runs.iter().any(|r| ["running", "needs_input"].contains(&r.state.as_str()) || r.id == run_id) {rejected = true; return;}
            if session.messages.is_empty() && session.title.starts_with("新的会话") {
                let title = text.trim().lines().next().filter(|line| !line.is_empty())
                    .or_else(|| prepared.files.first().map(|file| file.name.as_str())).unwrap_or("新的会话");
                session.title = title.chars().take(32).collect();
            }
            session.error = None;
            session.messages.push(Message {id: format!("{run_id}-user"), role: "user".into(), text: text.clone(), at: now(), files: prepared.files.clone()});
            session.runs.push(Run::start(run_id.clone(), now(), Some(RunPhase::Connecting)));
        })?;
        drop(dispatch);
        if rejected {return Err("此会话仍有执行未结束，或执行标识重复".into());}
        let is_pi = session.backend == "pi";
        let host = self.clone(); let id = id.to_string();
        std::thread::spawn(move || {
            let mut reader = None;
            let result = (|| {
                let connection = host.connect(&id, &run_id, (model.as_deref(), effort.as_deref()));
                if is_pi && connection.is_err() {providers::invalidate_pi_discovery();}
                let (rpc, claude_launch) = connection?;
                reader = Some(rpc.reader.clone());
                let session = host.session(&id)?;
                if session.runs.last().is_none_or(|r| r.id != run_id || r.state != "running" || r.cancel_requested) {return Ok(());}
                let source = if session.backend == "codex" {
                    let submitting = host.update(&id, |s| {
                        if let Some(run) = s.runs.last_mut().filter(|r| r.id == run_id && r.state == "running" && !r.cancel_requested) {
                            run.advance_phase(RunPhase::Submitting);
                        }
                    })?;
                    if submitting.runs.last().is_none_or(|r| r.id != run_id || r.state != "running" || r.cancel_requested) {return Ok(());}
                    let mut params = json!({"threadId":session.source_id,"input":prepared.codex_input()});
                    if let Some(model) = &model {params["model"] = json!(model);}
                    if let Some(effort) = &effort {params["effort"] = json!(effort);}
                    let result = rpc.request("turn/start", params)?;
                    result["turn"]["id"].as_str().ok_or("Codex 未返回执行标识")?.to_string()
                } else {
                    if session.backend == "pi" {
                        host.update(&id, |s| {
                            if let Some(run) = s.runs.last_mut().filter(|r| r.id == run_id && r.state == "running" && !r.cancel_requested) {
                                run.advance_phase(RunPhase::Submitting);
                            }
                        })?;
                    }
                    let (applied_model, applied_effort) = if model.is_none() && effort.is_none() {
                        (None, None)
                    } else if claude_launch.is_some() {
                        (model.clone(), effort.clone())
                    } else if session.backend == "claude" {
                        let model = model.as_deref().filter(|value| Some(*value) != session.effective_model.as_deref());
                        let effort = effort.as_deref().filter(|value| model.is_some() || Some(*value) != session.effective_effort.as_deref());
                        claude_options::apply(&rpc, model, effort)?;
                        (model.map(str::to_owned), effort.map(str::to_owned))
                    } else {
                        pi_options::apply(&rpc, model.as_deref(), effort.as_deref())?
                    };
                    let input = if session.backend == "claude" {uuid::Uuid::new_v4().to_string()} else {run_id.clone()};
                    let submitting = host.update(&id, |s| {
                        if let Some(run) = s.runs.last_mut().filter(|r| r.id == run_id && r.state == "running" && !r.cancel_requested) {
                            run.source_turn_id = Some(input.clone());
                            run.advance_phase(RunPhase::Submitting);
                            if let Some(model) = applied_model {
                                if s.effective_model.as_ref() != Some(&model) {s.effective_effort = None;}
                                s.effective_model = Some(model);
                            }
                            if let Some(effort) = applied_effort {s.effective_effort = Some(effort);}
                        }
                    })?;
                    if submitting.runs.last().is_none_or(|r| r.id != run_id || r.state != "running" || r.cancel_requested) {return Ok(());}
                    if session.backend == "claude" {
                        let thread=claude_launch.as_deref().or(session.source_id.as_deref());
                        rpc.write(claude_steering::user_message(thread,&input,prepared.claude_content(),false))?;
                    }
                    else {
                        let result = rpc.request("prompt", prepared.pi_prompt())?;
                        let no_agent_started = || host.session(&id).is_ok_and(|s| s.runs.last().is_some_and(|run| {
                            run.id == run_id && run.state == "running" && run.phase == Some(RunPhase::Submitting) && !run.cancel_requested
                        }));
                        let idle = || rpc.request_with_timeout("get_state", json!({}), Duration::from_secs(2))
                            .is_ok_and(|state| providers::pi_idle(&state));
                        // Pi 0.84 also acknowledges extension-handled prompts without a disposition.
                        // Allow an agent start to arrive before treating a still-idle acknowledgement as complete.
                        let handled = result["disposition"] == "handled" || (result.is_null() && no_agent_started() && idle() && {
                            std::thread::sleep(Duration::from_millis(250));
                            no_agent_started() && idle()
                        });
                        if handled {
                            host.update(&id, |s| {
                                if let Some(run) = s.runs.last_mut().filter(|r| r.id == run_id && r.state == "running" && r.phase == Some(RunPhase::Submitting) && !r.cancel_requested) {
                                    run.state = if run.error.is_some() {"failed"} else {"succeeded"}.into();
                                    run.finished_at = Some(now());
                                }
                            })?;
                        }
                    }
                    input
                };
                let after = host.update(&id, |s| {
                    if s.backend == "codex" && s.runs.last().is_some_and(|run| run.id == run_id) {
                        if let Some(model) = model {
                            if s.effective_model.as_ref() != Some(&model) {s.effective_effort = None;}
                            s.effective_model = Some(model);
                        }
                        if let Some(effort) = effort {s.effective_effort = Some(effort);}
                    }
                    if let Some(run) = s.runs.iter_mut().find(|r| r.id == run_id) {
                        run.source_turn_id.get_or_insert_with(|| source.clone());
                        if s.backend == "codex" && ["running", "needs_input"].contains(&run.state.as_str()) {
                            run.advance_phase(RunPhase::Executing);
                        }
                    }
                })?;
                if !rpc.reader.retired.load(Ordering::SeqCst) && after.runs.last().is_some_and(|r| r.id == run_id && r.cancel_requested && ["running", "needs_input"].contains(&r.state.as_str())) {
                    interrupt(&rpc, &after, Some(&source))?;
                }
                Ok(())
            })();
            if let Err(error) = result {
                let mut discarded = None;
                let _ = host.update(&id, |s| {
                    if s.runs.last().is_none_or(|run| run.id != run_id || run.cancel_requested || !["running", "needs_input"].contains(&run.state.as_str())) {return;}
                    if let Some(reader) = reader.as_deref() {discarded = host.retire_runtime(&id, Some(reader));}
                    mark_failure(s, error);
                });
                drop(discarded);
            }
        }); Ok(snapshot)
    }
    pub fn stop(&self, id: &str) -> Result<AgentSession> {
        self.stop_run(id, None)
    }
    pub(crate) fn stop_run(&self, id: &str, expected: Option<&str>) -> Result<AgentSession> {
        let session = self.session(id)?;
        if expected.is_some_and(|id| !session.runs.last().is_some_and(|run| run.id == id)) {
            return Err("会话已切换执行，请重新读取状态".into());
        }
        let Some(run) = session.runs.last().filter(|run| ["running", "needs_input"].contains(&run.state.as_str()) && !run.cancel_requested) else {return Ok(session);};
        let run_id = &run.id;
        let mut claimed = false;
        let session = self.update(id, |s| {
            if let Some(run) = s.runs.last_mut().filter(|run| &run.id == run_id && ["running", "needs_input"].contains(&run.state.as_str()) && !run.cancel_requested) {
                run.cancel_requested = true;
                claimed = true;
            }
        })?;
        if !claimed {return Ok(session);}
        let run = session.runs.last().unwrap();
        let rpc = self.runtimes.lock().unwrap().get(id).cloned();
        if let Some(rpc) = &rpc {
            if session.backend != "codex" || run.source_turn_id.is_some() {
                if session.backend == "pi" && rpc.pi_steer_dispatched.load(Ordering::SeqCst) {
                    if let Ok(_dispatch) = rpc.steering.try_lock() {
                        // Pi's soft abort may continue queued inputs. Only use it once the queue is clear.
                        if rpc.request_with_timeout("clear_queue", json!({}), Duration::from_secs(2)).is_ok() {
                            let _ = interrupt(rpc, &session, run.source_turn_id.as_deref());
                        }
                    }
                } else if session.backend != "claude" || rpc.reader.claude_pending.lock().is_ok_and(|slot|slot.is_none()) {
                    let _ = interrupt(rpc, &session, run.source_turn_id.as_deref());
                }
            }
        }
        // An interrupt ACK does not guarantee the provider's final event has arrived.
        // Retire an unconfirmed connection before another turn can consume those events.
        let discarded = {
            let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            let latest = sessions.get(id).ok_or("会话不存在")?;
            if latest.runs.last().is_none_or(|r| &r.id != run_id || !["running", "needs_input"].contains(&r.state.as_str())) {
                return Ok(latest.clone());
            }
            self.retire_runtime(id, rpc.as_ref().map(|r| &*r.reader))
        };
        if let Some(discarded) = &discarded {discarded.terminate();}
        self.update(id, |s| {
            if let Some(run) = s.runs.last_mut().filter(|run| &run.id == run_id && ["running", "needs_input"].contains(&run.state.as_str())) {
                run.state = "cancelled".into();
                run.finished_at = Some(now());
                s.requests.clear();
            }
        })
    }
    pub fn set_claude_permission_mode(&self, id: &str, mode: ClaudePermissionMode) -> Result<AgentSession> {
        let _guard = self.claude_permission_gate.lock().map_err(|e| e.to_string())?;
        if self.maintenance.load(Ordering::SeqCst) {return Err("正在恢复会话，请稍后重试".into());}
        let session = self.session(id)?;
        if session.backend != "claude" {return Err("仅 Claude Code 会话支持切换授权模式".into());}
        if session.claude_permission_mode.unwrap_or_default() == mode {return Ok(session);}
        let runtime = self.runtimes.lock().map_err(|e| e.to_string())?.get(id).cloned();
        if let Some(rpc) = runtime {
            rpc.request_with_timeout("set_permission_mode", json!({"mode":mode}), Duration::from_secs(5))?;
        }
        self.update(id, |session| session.claude_permission_mode = Some(mode))
    }
    pub fn respond(&self, id: &str, request_id: &str, answer: Value) -> Result<AgentSession> {
        let session = self.session(id)?;
        let request = session.requests.iter().find(|r| r.id == request_id).ok_or("请求已结束或不存在")?;
        let rpc = self.runtimes.lock().unwrap().get(id).cloned().ok_or("执行器已断开")?;
        let result = match request.kind.as_str() {
            "approval" => {let decision = answer["decision"].as_str().filter(|s| ["accept", "decline", "cancel"].contains(s)).ok_or("请选择允许或拒绝")?; json!({"decision":decision})},
            "input" => {if !answer["answers"].is_object() {return Err("回答内容无效".into());} answer},
            "elicitation" => {let action=answer["action"].as_str().filter(|action|["accept","decline","cancel"].contains(action)).ok_or("请选择允许或拒绝")?;if action=="accept" && !answer["content"].is_object(){return Err("表单内容无效".into());}json!({"action":action,"content":if action=="accept"{answer["content"].clone()}else{Value::Null}})},
            _ => return Err("请求类型暂不支持".into()),
        };
        let label = match result["decision"].as_str().or_else(||result["action"].as_str()) {
            Some("accept") => "已允许本次",
            Some("decline") => "已拒绝",
            Some("cancel") => "已取消请求",
            _ => "已提交回答",
        };
        let run_id = session.runs.last().map(|run| run.id.as_str());
        let anchor = session.messages.last().map(|message| message.id.clone());
        rpc.write(if session.backend == "codex" {json!({"id":request.source_id,"result":result})} else {providers::response(&session.backend, request, result)?})?;
        self.update(id, |s| {
            if let Some(run) = s.runs.last_mut().filter(|r| Some(r.id.as_str()) == run_id) {
                s.requests.retain(|r| r.id != request_id);
                feedback::upsert(&mut run.activity, feedback::answered_request(request_id, &request.title, label, anchor));
                if s.requests.is_empty() && run.state == "needs_input" {run.state = "running".into();}
            }
        })
    }
    pub fn shutdown(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            // Persist before killing the processes, while excluding late protocol events.
            if !self.maintenance.swap(true, Ordering::SeqCst) {
                for session in sessions.values_mut() {
                    mark_host_exit(session);
                    let _ = self.persist(session);
                }
            }
        }
        self.materials.clear();
        if let Ok(mut runtimes) = self.runtimes.lock() {
            for rpc in runtimes.values() {rpc.reader.retired.store(true, Ordering::SeqCst);}
            runtimes.clear();
        }
    }
    pub fn checkpoint_all(&self)->Result<()> {let ids=self.list()?.into_iter().map(|s|s.id).collect::<Vec<_>>();for id in ids {self.update(&id,|_|{})?;}Ok(())}
    pub fn prepare_restore(&self)->Result<()> {
        let _trees=self.worktree_gate.write().map_err(|e|e.to_string())?;
        self.maintenance.store(true,Ordering::SeqCst);let active=self.sessions.lock().map_err(|e|e.to_string())?.values().any(|s|s.runs.iter().any(|r|["running","needs_input"].contains(&r.state.as_str())));
        if active {self.maintenance.store(false,Ordering::SeqCst);return Err("请先等待正在执行的会话结束，或停止它们，再恢复备份。".into());}
        self.shutdown();
        // Windows cannot replace a workspace directory held by a catalog probe.
        let _drained = self.workspace_probe_gate.write().map_err(|e| e.to_string())?;
        Ok(())
    }
    pub fn cancel_restore(&self){self.maintenance.store(false,Ordering::SeqCst);}
    fn claude_event(&self, id: &str, value: &Value, reader: Option<&ReaderOwner>) {
        let kind = value["type"].as_str().unwrap_or("");
        let replay = kind == "user" && value["isReplay"] == true;
        let attributed = claude_steering::attributable(value);
        let relevant = providers::relevant("claude", value);
        if !replay && !attributed && !relevant {return;}
        // Frames that confirm input may insert a user message or start a turn. Publish a full snapshot.
        let stream = kind == "stream_event" && !attributed;
        let mut receipt = None;
        let mut discarded = None;
        let saved = self.update_stream(id, stream, |session| {
            if reader.is_some_and(|owner|!owner.applies_to(session)) {return;}
            if kind == "control_request" {providers::apply_event(session,value);return;}
            if !claude_steering::root(session,value) {return;}
            let mut pending = reader.and_then(|owner|owner.claude_pending.lock().ok());
            if let Some(slot) = &mut pending {
                if slot.as_ref().is_some_and(|input|claude_steering::accepts(input,value)) {
                    let input = slot.take().unwrap();
                    let result = if claude_steering::can_record(session,&input) {
                        claude_steering::record(session,&input);
                        Ok(())
                    } else {Err("原轮次已停止或切换".into())};
                    receipt = Some((input.reply,result));
                }
            }
            if let Some(run) = session.runs.last_mut() {
                if attributed && run.source_turn_id.is_some() && !claude_steering::matches_run(run,value) {return;}
                if run.is_active() && !run.cancel_requested && (replay && run.source_turn_id.as_deref()
                    .is_some_and(|input|claude_steering::echoed(value,input)) || matches!(kind,"assistant" | "stream_event")) {
                    run.advance_phase(RunPhase::Executing);
                }
            }
            if relevant {providers::apply_event(session, value);}
            if kind != "result" {return;}
            let (Some(owner),Some(slot)) = (reader,&mut pending) else {return;};
            let Some(input) = slot.as_ref().filter(|input|session.runs.last()
                .is_some_and(|run|run.id == input.parent_run && !run.is_active())) else {return;};
            if !input.expired && claude_steering::can_record(session,input) {
                claude_steering::reserve_follow_up(session,input);
            } else {
                // A dispatched input can still be waiting in Claude's process. Never allow
                // that process to reuse it after a cancelled, failed, or unconfirmed handoff.
                discarded = self.retire_runtime(id,Some(owner));
                let input = slot.take().unwrap();
                receipt = Some((input.reply,Err("Claude 未确认这条插话".into())));
            }
        });
        if let Some(discarded)=discarded {discarded.terminate();}
        if let Some((reply,result))=receipt {let _=reply.send(saved.map(|_|()).and(result));}
    }
    fn event(&self, id: &str, value: &Value, reader: Option<&ReaderOwner>) {
        if reader.is_some_and(|r| r.retired.load(Ordering::SeqCst)) {return;}
        let applies = |session: &AgentSession| reader.is_none_or(|r| r.applies_to(session));
        let backend = self.sessions.lock().ok().and_then(|sessions| sessions.get(id).map(|s| s.backend.clone()));
        if backend.as_deref() == Some("claude") {self.claude_event(id,value,reader);return;}
        if let Some(backend) = backend.filter(|backend| backend != "codex") {
            if providers::relevant(&backend, value) {
                let stream = value["type"] == "stream_event" || value["type"] == "tool_execution_update"
                    || (value["type"] == "message_update" && value["assistantMessageEvent"]["type"] == "text_delta");
                let _ = self.update_stream(id, stream, |s| {if applies(s) {providers::apply_event(s, value);}});
            }
            return;
        }
        let method = value["method"].as_str().unwrap_or(""); let p = &value["params"];
        if value.get("id").is_some() && value.get("method").is_some() {
            let kind = if ["item/commandExecution/requestApproval","item/fileChange/requestApproval"].contains(&method) {"approval"} else if method=="mcpServer/elicitation/request" && p["mode"]=="form" {"elicitation"} else if method == "item/tool/requestUserInput" {"input"} else {"unsupported"};
            let title = p["message"].as_str().or(p["reason"].as_str()).or(p["command"].as_str()).unwrap_or(method).chars().take(2000).collect();
            let _ = self.update(id, |s| {
                if !applies(s) {return;}
                let Some((run, turn)) = codex_run(s, p) else {return;};
                if run.cancel_requested {return;}
                if let Some(turn) = turn {run.source_turn_id.get_or_insert_with(|| turn.to_owned());}
                run.state = "needs_input".into();
                let request_id = value["id"].to_string();
                if !s.requests.iter().any(|r| r.id == request_id) {
                    s.requests.push(Request {id: request_id, kind: kind.into(), title, payload: p.clone(), source_id: value["id"].clone()});
                }
            }); return;
        }
        let activity = match method {
            "item/started" | "item/completed" => feedback::item(&p["item"], method == "item/completed"),
            "turn/plan/updated" => feedback::plan(p),
            _ => None,
        };
        let stream = matches!(method, "item/agentMessage/delta" | "item/commandExecution/outputDelta");
        if activity.is_some() || stream || ["turn/started", "turn/completed", "error"].contains(&method)
            || (method == "item/completed" && p["item"]["type"] == "agentMessage") {
            let _ = self.update_stream(id, stream, |s| {
                if applies(s) {apply_codex_event(s, method, p, activity);}
            });
        }
    }
}

fn steer_target<'a>(session: &'a AgentSession, run_id: &str) -> Result<(&'a str, &'a str)> {
    if !matches!(session.backend.as_str(), "codex" | "pi" | "claude") {return Err("当前执行器暂不支持插话".into());}
    let active = session.runs.last().filter(|run| run.id == run_id && run.state == "running" && !run.cancel_requested
        && (session.backend == "codex" || run.phase >= Some(RunPhase::Executing)));
    match (session.source_id.as_deref(), active.and_then(|run|run.source_turn_id.as_deref())) {
        (Some(thread), Some(turn)) if session.requests.is_empty() => Ok((thread,turn)),
        _ => Err("原轮次已结束、尚未开始或正在等待你的回答".into()),
    }
}

fn pi_can_steer(status: &Value) -> bool {
    status["isStreaming"] == true && status["isCompacting"] == false && status["pendingMessageCount"].as_u64() == Some(0)
}

fn record_steer(session: &mut AgentSession, run_id: &str, turn: &str, anchor: Option<&str>, message: Message) {
    if !session.runs.iter().any(|run| run.id == run_id && run.source_turn_id.as_deref() == Some(turn))
        || session.messages.iter().any(|item| item.id == message.id) {return;}
    let opener = format!("{run_id}-user");
    let index = session.messages.iter().position(|item| Some(item.id.as_str()) == anchor)
        .or_else(||session.messages.iter().position(|item|item.id == opener))
        .map_or(session.messages.len(), |index| index + 1);
    session.messages.insert(index,message);
}
fn mark_failure(session: &mut AgentSession, error: String) {
    let Some(run) = session.runs.last_mut().filter(|run| ["running", "needs_input"].contains(&run.state.as_str())) else {return;};
    run.state = if run.cancel_requested {"cancelled"} else {"failed"}.into();
    run.finished_at = Some(now());
    run.error = (!run.cancel_requested).then_some(error);
    session.error = run.error.clone();
    session.requests.clear();
}
fn read_protocol(stdout: std::process::ChildStdout, pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>, events: Option<(Weak<AgentHost>, String, String)>, backend: String, web_diagnostics: Option<mpsc::Receiver<bool>>, reader: Arc<ReaderOwner>) {
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else {break;}; let Ok(value) = serde_json::from_str::<Value>(&line) else {continue;};
        if let Some((key, reply)) = providers::reply(&backend, &value) {if let Some(sender) = pending.lock().unwrap().remove(&key) {let _ = sender.send(reply);}}
        else if let Some((host, id, _)) = &events {
            let Some(host) = host.upgrade() else {break;};
            host.event(id, &value, Some(&reader));
        }
    }
    let startup_error = web_diagnostics.filter(|_| !reader.attached.load(Ordering::SeqCst)).map(|diagnostics| {
        if diagnostics.recv_timeout(Duration::from_millis(300)) == Ok(true) {PI_WEB_BUSY} else {PI_WEB_CONNECTION_FAILED}
    });
    for (_, sender) in pending.lock().unwrap().drain() {
        if let Some(error) = startup_error {let _ = sender.send(json!({"error":{"message":error}}));}
    }
    if let Some(input) = reader.claude_pending.lock().unwrap().take() {
        let _=input.reply.send(Err("Claude 已断开，未确认这条插话".into()));
    }
    if reader.retired.load(Ordering::SeqCst) {return;}
    if let Some((host, id, _)) = events {
        if let Some(host) = host.upgrade() {
            if backend == "pi" {providers::invalidate_pi_discovery();}
            let mut discarded = None;
            let _ = host.update(&id, |s| {
                if !reader.applies_to(s) {return;}
                discarded = host.retire_runtime(&id, Some(&reader));
                reader.retired.store(true, Ordering::SeqCst);
                let error = startup_error.unwrap_or("执行器连接已关闭，可继续此会话。");
                mark_failure(s, error.into());
            });
            drop(discarded);
        }
    }
}
fn interrupt(rpc: &Rpc, session: &AgentSession, turn: Option<&str>) -> Result<()> {
    let (method, params) = match session.backend.as_str() {"codex" => ("turn/interrupt", json!({"threadId":session.source_id,"turnId":turn})), "claude" => ("interrupt", json!({"cancel_queued":true})), "pi" => ("abort", json!({})), _ => return Err("执行器类型无效".into())};
    rpc.request(method, params).map(|_| ())
}
fn codex_run<'a, 'b>(s: &'a mut AgentSession, p: &'b Value) -> Option<(&'a mut Run, Option<&'b str>)> {
    if p["threadId"].as_str().is_some_and(|id| s.source_id.as_deref().is_some_and(|own| own != id)) {return None;}
    let incoming_turn = p["turnId"].as_str().or_else(|| p["turn"]["id"].as_str());
    let (current, previous) = s.runs.split_last_mut()?;
    if !["running", "needs_input"].contains(&current.state.as_str()) {return None;}
    if incoming_turn.is_some_and(|turn| current.source_turn_id.as_deref().is_some_and(|own| own != turn)
        || previous.iter().any(|run| run.source_turn_id.as_deref() == Some(turn))) {return None;}
    Some((current, incoming_turn))
}
fn apply_codex_event(s: &mut AgentSession, method: &str, p: &Value, activity: Option<Activity>) {
    let anchor = activity.as_ref().and_then(|_| s.messages.last()).map(|message| message.id.clone());
    let Some((current, incoming_turn)) = codex_run(s, p) else {return;};
    if current.cancel_requested && method != "turn/completed" {return;}
    if current.phase == Some(RunPhase::Connecting) && method != "error" {return;}
    if let Some(incoming) = incoming_turn {
        current.source_turn_id.get_or_insert_with(|| incoming.to_owned());
    }
    if let Some(mut activity) = activity {
        current.advance_phase(RunPhase::Executing);
        activity.after_message_id = anchor;
        feedback::upsert(&mut current.activity, activity);
        return;
    }
    match method {
        "item/commandExecution/outputDelta" => feedback::update_output(&mut current.activity, &p["itemId"], &p["delta"], true),
        "turn/started" => current.advance_phase(RunPhase::Executing),
        "item/agentMessage/delta" => {
            let Some(delta) = p["delta"].as_str().filter(|delta| !delta.is_empty()) else {return;};
            current.advance_phase(RunPhase::Responding);
            let id = p["itemId"].as_str().unwrap_or("assistant"); let key = format!("{}-{id}", current.id);
            if !s.messages.iter().any(|m| m.id == key) {s.messages.push(Message {id: key.clone(), role: "assistant".into(), text: String::new(), at: now(), files: Vec::new()});}
            if let Some(message) = s.messages.iter_mut().find(|m| m.id == key) {message.text.push_str(delta);}
        },
        "item/completed" if p["item"]["type"] == "agentMessage" => {
            let item = &p["item"]; let key = format!("{}-{}", current.id, item["id"].as_str().unwrap_or("assistant"));
            let Some(text) = item["text"].as_str().filter(|text| !text.is_empty()).map(str::to_owned) else {return;};
            current.advance_phase(RunPhase::Responding);
            if let Some(message) = s.messages.iter_mut().find(|m| m.id == key) {message.text = text;} else {s.messages.push(Message {id: key, role: "assistant".into(), text, at: now(), files: Vec::new()});}
        },
        "turn/completed" => {
            current.state = if current.cancel_requested {"cancelled"} else {match p["turn"]["status"].as_str() {Some("completed") => "succeeded", Some("interrupted") => "cancelled", _ => "failed"}}.into();
            current.finished_at = Some(now());
            current.error = if current.cancel_requested {None} else {p["turn"]["error"]["message"].as_str().map(String::from)};
            current.settle_activity();
            s.requests.clear();
        },
        "error" if p["willRetry"] != true => {s.error = p["error"]["message"].as_str().map(String::from);},
        _ => {}
    }
}
pub fn codex_executable() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("NORTHSTAR_CODEX").map(PathBuf::from).filter(|p| p.is_file()) {return Some(path);}
    for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {let path = dir.join(if cfg!(windows) {"codex.exe"} else {"codex"}); if path.is_file() {return Some(path);}}
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("LOCALAPPDATA") {
        let root = Path::new(&root);
        if let Some(path) = codex_desktop_executable(root) {
            return Some(path);
        }
        let installer = root.join("Programs/OpenAI/Codex/bin/codex.exe");
        if installer.is_file() {
            return Some(installer);
        }
    }
    #[cfg(windows)] if let Some(appdata) = std::env::var_os("APPDATA") {
        let base = Path::new(&appdata).join("npm/node_modules/@openai/codex/node_modules/@openai");
        for package in ["codex-win32-x64", "codex-win32-arm64"] {for arch in ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"] {let file = base.join(package).join("vendor").join(arch).join("bin/codex.exe"); if file.is_file() {return Some(file);}}}
    }
    #[cfg(windows)]
    for directory in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        for name in ["codex.cmd", "codex.bat"] {
            let launcher = directory.join(name);
            if launcher.is_file() {
                return Some(launcher);
            }
        }
    }
    None
}

#[cfg(windows)]
fn codex_desktop_executable(local_app_data: &Path) -> Option<PathBuf> {
    // Desktop updates use versioned directories and can leave old directories behind.
    fs::read_dir(local_app_data.join("OpenAI/Codex/bin"))
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let executable = entry.path().join("codex.exe");
            let metadata = executable.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((metadata.modified().ok(), executable))
        })
        .max()
        .map(|(_, executable)| executable)
}

pub fn backends() -> Vec<Backend> {
    providers::invalidate_pi_discovery();
    ["codex", "claude", "pi"].into_iter().map(|id| {let provider = providers::discover(id); Backend {id: id.into(), available: provider.is_some(), detail: provider.map(|p| format!("{} · {}", if p.wsl {"WSL"} else {"本机"}, id)).unwrap_or_else(|| "未安装或不可用".into())}}).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn discovers_newest_complete_codex_desktop_install() {
        let root = std::env::temp_dir().join(format!("draftway-codex-desktop-{}", uuid::Uuid::new_v4()));
        let bin = root.join("OpenAI/Codex/bin");
        fs::create_dir_all(bin.join("unfinished")).unwrap();
        assert_eq!(codex_desktop_executable(&root), None);

        for (version, seconds) in [("z-older", 10), ("a-newer", 20)] {
            let folder = bin.join(version);
            fs::create_dir(&folder).unwrap();
            fs::File::create(folder.join("codex.exe"))
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(seconds))
                .unwrap();
        }

        assert_eq!(codex_desktop_executable(&root), Some(bin.join("a-newer/codex.exe")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_management_is_durable_and_rejects_active_batches_and_failed_writes() {
        let root=std::env::temp_dir().join(format!("northstar-session-management-{}",uuid::Uuid::new_v4()));let host=AgentHost::open(root.clone(),Arc::new(|_|{})).unwrap();
        let mut a=record();a.runs.clear();a.cwd=root.to_string_lossy().into();let mut b=a.clone();b.id="b".into();let mut other=a.clone();other.id="other".into();other.workspace_id="other".into();
        for s in [&a,&b,&other]{host.persist(s).unwrap();host.sessions.lock().unwrap().insert(s.id.clone(),s.clone());}
        assert!(host.rename("s","  ").is_err());assert!(host.rename("s","line\nbreak").is_err());
        host.rename("s","Renamed").unwrap();assert_eq!(host.session("s").unwrap().title,"Renamed");
        for state in ["running","needs_input"] {let mut run=record().runs.remove(0);run.state=state.into();host.sessions.lock().unwrap().get_mut("b").unwrap().runs=vec![run];assert!(host.delete(&["s".into(),"b".into()],None).is_err());assert!(host.session("s").is_ok());}
        host.sessions.lock().unwrap().get_mut("b").unwrap().runs.clear();
        host.db.lock().unwrap().execute_batch("CREATE TRIGGER reject_delete BEFORE DELETE ON agent_sessions BEGIN SELECT RAISE(ABORT,'fixture failure'); END;").unwrap();
        assert!(host.delete(&[],Some("w")).is_err());assert!(host.session("s").is_ok());assert!(host.session("b").is_ok());
        host.db.lock().unwrap().execute_batch("DROP TRIGGER reject_delete;").unwrap();
        std::fs::write(root.join("keep.txt"),"Keep files").unwrap();assert_eq!(host.delete(&[],Some("w")).unwrap().len(),2);
        assert!(host.session("s").is_err());assert!(host.session("b").is_err());assert!(host.session("other").is_ok());
        assert!(host.delete(&["s".into()],None).unwrap().is_empty());host.shutdown();drop(host);
        let reopened=AgentHost::open(root.clone(),Arc::new(|_|{})).unwrap();assert!(reopened.session("s").is_err());assert_eq!(reopened.list().unwrap().len(),1);assert_eq!(std::fs::read_to_string(root.join("keep.txt")).unwrap(),"Keep files");
    }
    #[test]
    fn deleting_and_undoing_a_node_only_changes_session_binding(){
        let root=std::env::temp_dir().join(format!("northstar-node-binding-{}",uuid::Uuid::new_v4()));let host=AgentHost::open(root.clone(),Arc::new(|_|{})).unwrap();let mut session=record();session.node_id=Some("node".into());session.messages.push(Message{id:"user".into(),role:"user".into(),text:"Keep prompt".into(),at:1, files: Vec::new()});host.persist(&session).unwrap();host.sessions.lock().unwrap().insert("s".into(),session);
        let mut snapshot=json!({"spaces":[{"id":"w","nodes":[{"id":"root"}]}],"sessions":[{"id":"s","workspaceId":"w","nodeId":null}]});host.reconcile_nodes(&snapshot).unwrap();let detached=host.session("s").unwrap();assert!(detached.node_id.is_none());assert_eq!(detached.messages[0].text,"Keep prompt");assert_eq!(detached.runs[0].state,"running");assert_eq!(detached.source_id.as_deref(),Some("thread"));
        snapshot["spaces"][0]["nodes"]=json!([{"id":"node"}]);snapshot["sessions"][0]["nodeId"]=json!("node");host.reconcile_nodes(&snapshot).unwrap();assert_eq!(host.session("s").unwrap().node_id.as_deref(),Some("node"));
        host.shutdown();drop(host);assert_eq!(AgentHost::open(root,Arc::new(|_|{})).unwrap().session("s").unwrap().node_id.as_deref(),Some("node"));
    }
    fn record() -> AgentSession {
        let mut run = Run::start("run".into(),0,Some(RunPhase::Responding));
        run.source_turn_id = Some("turn".into());
        AgentSession {id:"s".into(),workspace_id:"w".into(),node_id:None,backend:"codex".into(),title:"test".into(),
            cwd:String::new(),source_id:Some("thread".into()),created_at:0,revision:1,messages:vec![],requests:vec![],
            error:None,effective_model:None,effective_effort:None,claude_permission_mode:None,workspace_manager:false,worktree:None,runs:vec![run]}
    }
    #[test]
    fn successful_native_turns_attach_new_files_to_their_node_or_workspace_root() {
        let root = std::env::temp_dir().join(format!("northstar-auto-materials-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::store::Store::open(root.clone()).unwrap());
        crate::workspace_state::save(&store, &json!({
            "version":2,"activeId":"w","spaces":[{"id":"w","name":"Work","nodes":[
                {"id":"root","parentId":null},{"id":"branch","parentId":"root"}],"dock":{}}],
            "sessions":[{"id":"pi","workspaceId":"w","linkedNodeIds":["branch"]}],"runs":[],"artifacts":[],"notices":[]
        })).unwrap();
        let host = AgentHost::open(root.join("agents"), Arc::new(|_| {})).unwrap();
        host.configure_materials(store.clone());
        let directory = root.join("agents/workspaces/w");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("existing.txt"), "Existing file").unwrap();
        // Seed idle sessions locally. The test replays provider events without launching a CLI.
        let seed = |id: &str, backend: &str, binding: Option<&str>| {
            let session = AgentSession {
                id: id.into(), backend: backend.into(), node_id: binding.map(str::to_owned),
                cwd: host.workspace_cwd("w", None).unwrap(), source_id: None, runs: Vec::new(),
                ..record()
            };
            host.persist(&session).unwrap();
            assert!(host.sessions.lock().unwrap().insert(id.into(), session).is_none());
        };
        for (backend, binding, output, terminal) in [
            ("claude", None, "report.html", json!({"type":"result","subtype":"success","result":"完成"})),
            ("codex", Some("branch"), "code.ts", json!({"method":"turn/completed","params":{"turn":{"status":"completed"}}})),
            ("pi", None, "notes.md", json!({"type":"agent_settled","aborted":false})),
        ] {
            seed(backend, backend, binding);
            host.update(backend, |s| s.runs.push(Run::start("run".into(), 1, None))).unwrap();
            std::fs::write(directory.join(output), "Created by a fixture").unwrap();
            std::fs::write(directory.join(format!("{backend}.tmp")), "Temporary").unwrap();
            host.event(backend, &terminal, None);
            host.event(backend, &terminal, None);
        }
        let cancelled = "cancelled";
        seed(cancelled, "pi", None);
        host.update(cancelled, |s| s.runs.push(Run::start("run".into(), 1, None))).unwrap();
        std::fs::write(directory.join("unfinished.html"), "Incomplete").unwrap();
        host.event(cancelled, &json!({"type":"agent_settled","aborted":true}), None);

        let snapshot = crate::workspace_state::load(&store).unwrap().unwrap();
        let nodes = snapshot["spaces"][0]["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 2);
        let titles = |node: &Value| node["materials"].as_array().unwrap().iter()
            .map(|item| item["title"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(titles(&nodes[0]), ["report.html"]);
        assert_eq!(titles(&nodes[1]), ["code.ts", "notes.md"]);
        assert_eq!(nodes[0]["updates"][0]["sessionId"], "claude");
    }

    #[test]
    fn automatic_materials_attribute_parallel_outputs_using_their_own_run() {
        let root = std::env::temp_dir().join(format!("northstar-parallel-materials-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::store::Store::open(root.clone()).unwrap());
        crate::workspace_state::save(&store, &json!({
            "version":2,"activeId":"w","spaces":[{"id":"w","name":"Work","nodes":[
                {"id":"root","parentId":null},{"id":"left","parentId":"root"},{"id":"right","parentId":"root"}],
                "dock":{}}],"sessions":[],"runs":[],"artifacts":[],"notices":[]
        })).unwrap();
        let host = AgentHost::open(root.join("agents"), Arc::new(|_| {})).unwrap();
        host.configure_materials(store.clone());
        for id in ["left", "right"] {
            host.create(id.into(), "w".into(), Some(id.into()), "codex".into(), id.into(), None).unwrap();
            host.update(id, |s| s.runs.push(Run::start("run".into(), 1, None))).unwrap();
        }
        let directory = root.join("agents/workspaces/w");
        for file in ["left.html", "right.ts", "unattributed.txt"] {
            std::fs::write(directory.join(file), "Fixture").unwrap();
        }
        host.event("left", &json!({"method":"item/completed","params":{
            "item":{"type":"fileChange","id":"write","status":"completed","changes":[{"path":"left.html"}]}
        }}), None);
        host.event("right", &json!({"method":"item/completed","params":{
            "item":{"type":"agentMessage","id":"reply","text":"产物：`right.ts`"}
        }}), None);
        let finished = json!({"method":"turn/completed","params":{"turn":{"status":"completed"}}});
        host.event("right", &finished, None);
        host.event("left", &finished, None);
        let shell = crate::workspace_state::load(&store).unwrap().unwrap();
        assert_eq!(shell["spaces"][0]["nodes"][1]["materials"].as_array().unwrap().len(), 1);
        assert_eq!(shell["spaces"][0]["nodes"][1]["materials"][0]["title"], "left.html");
        assert_eq!(shell["spaces"][0]["nodes"][2]["materials"].as_array().unwrap().len(), 1);
        assert_eq!(shell["spaces"][0]["nodes"][2]["materials"][0]["title"], "right.ts");
    }
    #[test]
    fn claude_permission_mode_is_saved_per_session() {
        let root = std::env::temp_dir().join(format!("draftway-claude-permission-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(root.clone(), Arc::new(|_| {})).unwrap();
        let mut session = record();
        host.persist(&session).unwrap();
        host.sessions.lock().unwrap().insert(session.id.clone(), session.clone());
        assert!(host.set_claude_permission_mode(&session.id, ClaudePermissionMode::Auto).is_err());
        session.backend = "claude".into();
        session.id = "claude".into();
        host.persist(&session).unwrap();
        host.sessions.lock().unwrap().insert(session.id.clone(), session);
        host.set_claude_permission_mode("claude", ClaudePermissionMode::AcceptEdits).unwrap();
        drop(host);
        let reopened = AgentHost::open(root, Arc::new(|_| {})).unwrap();
        assert_eq!(reopened.session("claude").unwrap().claude_permission_mode, Some(ClaudePermissionMode::AcceptEdits));
        assert_eq!(reopened.session("s").unwrap().claude_permission_mode, None);
    }
    #[test]
    fn steer_targets_only_the_requested_active_turn() {
        let mut session = record();
        assert_eq!(steer_target(&session,"run").unwrap(),("thread","turn"));
        assert!(steer_target(&session,"another-run").is_err());
        session.runs[0].cancel_requested = true;
        assert!(steer_target(&session,"run").is_err());
        session.runs[0].cancel_requested = false;
        session.runs[0].state = "needs_input".into();
        assert!(steer_target(&session,"run").is_err());
        session.runs[0].state = "running".into();
        session.backend = "unknown".into();
        assert!(steer_target(&session,"run").is_err());
        session.backend = "claude".into();
        assert_eq!(steer_target(&session,"run").unwrap(),("thread","turn"));
        session.runs[0].phase = Some(RunPhase::Submitting);
        assert!(steer_target(&session,"run").is_err());
        session.backend = "pi".into();
        session.runs[0].phase = Some(RunPhase::Executing);
        assert_eq!(steer_target(&session,"run").unwrap(),("thread","turn"));
        session.runs[0].phase = Some(RunPhase::Submitting);
        assert!(steer_target(&session,"run").is_err());
    }
    #[test]
    fn pi_steering_requires_a_live_stream_and_an_empty_input_queue() {
        let live = json!({"isStreaming":true,"isCompacting":false,"pendingMessageCount":0});
        assert!(pi_can_steer(&live));
        for (field, value) in [("isStreaming",json!(false)),("isCompacting",json!(true)),("pendingMessageCount",json!(1)),
            ("pendingMessageCount",Value::Null)] {
            let mut state = live.clone();
            state[field] = value;
            assert!(!pi_can_steer(&state));
        }
    }
    fn claude_steer_fixture() -> (Arc<AgentHost>, ReaderOwner, mpsc::Receiver<Result<()>>) {
        let root = std::env::temp_dir().join(format!("claude-steer-{}",uuid::Uuid::new_v4()));
        let host = AgentHost::open(root, Arc::new(|_|{})).unwrap();
        let mut session = record();
        session.backend = "claude".into();
        session.messages.push(Message {id:"run-user".into(),role:"user".into(),text:"first prompt".into(),at:0,files:vec![]});
        host.sessions.lock().unwrap().insert("s".into(), session);
        let (reply,recv)=mpsc::channel();
        let pending=claude_steering::Pending {parent_run:"run".into(),next_run:"next".into(),input:"second".into(),
            message:Message {id:"steer-message".into(),role:"user".into(),text:"steer".into(),at:1,files:vec![]},
            reply,expired:false};
        let owner=ReaderOwner {attached:AtomicBool::new(true),claude_pending:Mutex::new(Some(pending)),..Default::default()};
        (host,owner,recv)
    }
    #[test]
    fn claude_records_the_merged_input_before_unattributed_output() {
        let (host,reader,receipt)=claude_steer_fixture();
        let frame=|value|host.event("s",&value,Some(&reader));
        frame(json!({"type":"assistant","session_id":"thread","user_message_uuid":"turn","message":{"content":[{"type":"text","text":"before"}]}}));
        frame(json!({"type":"user","session_id":"another","isReplay":true,"uuid":"second"}));
        assert!(receipt.try_recv().is_err());
        frame(json!({"type":"user","session_id":"thread","uuid":"second"}));
        assert!(receipt.try_recv().is_err());
        frame(json!({"type":"user","session_id":"thread","isReplay":true,"uuid":"second"}));
        assert_eq!(receipt.try_recv(),Ok(Ok(())));
        frame(json!({"type":"stream_event","session_id":"thread","event":{"delta":{"type":"text_delta","text":"after"}}}));
        frame(json!({"type":"result","subtype":"success","result":"after","user_message_uuids":["turn","second"]}));
        let saved=host.session("s").unwrap();
        assert_eq!(saved.runs.len(),1);
        assert_eq!(saved.runs[0].state,"succeeded");
        assert_eq!(saved.messages.iter().map(|message|message.text.as_str()).collect::<Vec<_>>(),
            ["first prompt","before","steer","after"]);
    }
    #[test]
    fn claude_follows_an_ended_turn_and_drops_its_late_result() {
        let (host,reader,receipt)=claude_steer_fixture();
        let frame=|value|host.event("s",&value,Some(&reader));
        frame(json!({"type":"result","subtype":"success","result":"first reply","user_message_uuid":"turn","queued_turn_count":1}));
        let waiting=host.session("s").unwrap();
        assert_eq!(waiting.runs[0].state,"succeeded");
        assert_eq!(waiting.runs[1].phase,Some(RunPhase::Submitting));
        assert!(receipt.try_recv().is_err());
        frame(json!({"type":"result","subtype":"success","result":"stale","user_message_uuid":"turn"}));
        assert_eq!(host.session("s").unwrap().runs[1].state,"running");
        frame(json!({"type":"stream_event","user_message_uuid":"second","event":{"delta":{"type":"text_delta","text":"second reply"}}}));
        assert_eq!(receipt.try_recv(),Ok(Ok(())));
        frame(json!({"type":"result","subtype":"success","result":"second reply","user_message_uuid":"second"}));
        let saved=host.session("s").unwrap();
        assert_eq!(saved.runs.iter().map(|run|run.state.as_str()).collect::<Vec<_>>(),["succeeded","succeeded"]);
        assert_eq!(saved.messages.iter().map(|message|message.text.as_str()).collect::<Vec<_>>(),
            ["first prompt","first reply","steer","second reply"]);
    }
    #[test]
    fn late_steer_receipt_keeps_original_turn_order_and_is_idempotent() {
        let mut session = record();
        let message = |id:&str, role:&str| Message{id:id.into(),role:role.into(),text:id.into(),at:0,files:Vec::new()};
        session.messages = vec![message("run-user","user"),message("assistant","assistant"),message("next-user","user")];
        session.runs[0].state = "succeeded".into();
        let mut next = session.runs[0].clone();
        next.id = "next".into();
        next.source_turn_id = Some("next-turn".into());
        next.state = "running".into();
        session.runs.push(next);
        record_steer(&mut session,"run","turn",Some("assistant"),message("steer-1","user"));
        record_steer(&mut session,"run","turn",Some("assistant"),message("steer-1","user"));
        record_steer(&mut session,"run","next-turn",Some("assistant"),message("steer-2","user"));
        assert_eq!(session.messages.iter().map(|item|item.id.as_str()).collect::<Vec<_>>(),["run-user","assistant","steer-1","next-user"]);
        assert_eq!(session.runs.len(),2);
    }

    #[test]
    fn workspace_manager_controls_only_its_workspace_and_the_requested_run() {
        let root = std::env::temp_dir().join(format!("draftway-manager-test-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(crate::store::Store::open(root.clone()).unwrap());
        crate::workspace_state::save(&store, &json!({"version":2,"activeId":"w","spaces":[
            {"id":"w","name":"Work","nodes":[{"id":"task"}],"dock":{}},
            {"id":"other","name":"Other","nodes":[{"id":"foreign"}],"dock":{}}
        ],"sessions":[{"id":"queued","queuedMessages":[{}]}],"runs":[],"artifacts":[],"notices":[]})).unwrap();
        let host = AgentHost::open(root.join("agents"), Arc::new(|_| {})).unwrap();
        let mut manager = record();
        manager.id = "manager".into();
        manager.workspace_manager = true;
        let mut worker = record();
        worker.id = "worker-manager-assignment".into();
        worker.node_id = Some("task".into());
        worker.runs[0].id = "worker-manager-assignment-start".into();
        worker.messages.push(Message {id:"worker-manager-assignment-start-user".into(),role:"user".into(),
            text:"Review changes".into(),at:1,files:vec![]});
        let mut queued = record();
        queued.id = "queued".into();
        queued.runs.clear();
        let mut foreign = record();
        foreign.id = "foreign".into();
        foreign.workspace_id = "other".into();
        for session in [manager,worker,queued,foreign] {
            host.sessions.lock().unwrap().insert(session.id.clone(),session);
        }
        let bridge = crate::workspace_manager::Bridge::start(store, Arc::downgrade(&host)).unwrap();
        let access = bridge.access("manager").unwrap();
        let ordinary = bridge.access("worker-manager-assignment").unwrap();
        host.configure_manager(bridge).unwrap();
        assert_eq!(host.open_manager("w".into(),"pi".into(),None).unwrap().id,"manager");
        assert!(access.call("foreign","northstar_session_list",&json!({})).is_err());
        assert!(ordinary.call("worker-manager-assignment","northstar_session_list",&json!({})).is_err());
        assert!(access.call("manager","northstar_session_read",&json!({"sessionId":"foreign"})).is_err());
        let roster = access.call("manager","northstar_session_list",&json!({})).unwrap();
        assert_eq!(roster["sessions"].as_array().unwrap().len(),3);
        let delegated = json!({"nodeId":"task","title":"test","operationId":"assignment","message":"Review changes"});
        let accepted = access.call("manager","northstar_session_delegate",&delegated).unwrap();
        assert_eq!(accepted["acceptedRunId"],"worker-manager-assignment-start");
        assert_eq!(host.session("worker-manager-assignment").unwrap().runs.len(),1);
        let pending = access.call("manager","northstar_session_send",&json!({"sessionId":"queued","operationId":"q","message":"Another task"}));
        assert!(pending.unwrap_err().contains("排队消息"));
        let stop = |run_id| access.call("manager","northstar_session_stop",&json!({"sessionId":"worker-manager-assignment","runId":run_id}));
        assert!(stop("old-run").is_err());
        assert_eq!(stop("worker-manager-assignment-start").unwrap()["state"],"cancelled");
        host.update("manager", |session| session.runs[0].state = "succeeded".into()).unwrap();
        assert!(access.call("manager","northstar_session_list",&json!({})).is_err());
    }
    #[test]
    fn streams_without_duplicate_final_messages_and_never_maps_failure_to_success() {
        let mut s = record();
        apply_codex_event(&mut s, "item/agentMessage/delta", &json!({"threadId":"thread","itemId":"a","delta":"Hel"}),None);
        apply_codex_event(&mut s, "item/agentMessage/delta", &json!({"threadId":"thread","itemId":"a","delta":"lo"}),None);
        apply_codex_event(&mut s, "item/completed", &json!({"item":{"type":"agentMessage","id":"a","text":"Hello"}}),None);
        assert_eq!(s.messages.len(), 1); assert_eq!(s.messages[0].text, "Hello");
        apply_codex_event(&mut s, "turn/completed", &json!({"turn":{"status":"failed","error":{"message":"network"}}}),None);
        assert_eq!(s.runs[0].state, "failed"); assert_eq!(s.runs[0].error.as_deref(), Some("network"));
        apply_codex_event(&mut s, "item/agentMessage/delta", &json!({"itemId":"late","delta":"ignore"}),None); assert_eq!(s.messages.len(), 1);
    }
    #[test]
    fn ignores_other_threads_and_keeps_cancelled_run_cancelled() {
        let mut s = record(); apply_codex_event(&mut s, "item/agentMessage/delta", &json!({"threadId":"other","itemId":"a","delta":"wrong"}),None); assert!(s.messages.is_empty());
        s.runs[0].state = "cancelled".into(); apply_codex_event(&mut s, "turn/completed", &json!({"turn":{"status":"completed"}}),None); assert_eq!(s.runs[0].state, "cancelled");
    }
    #[test]
    fn codex_approvals_only_pause_the_matching_active_turn() {
        let root = std::env::temp_dir().join(format!("draftway-approval-routing-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(root, Arc::new(|_| {})).unwrap();
        let mut session = record();
        session.runs[0].state = "succeeded".into();
        host.sessions.lock().unwrap().insert("s".into(), session);
        let approval = |id, thread, turn| json!({"id":id,"method":"item/commandExecution/requestApproval",
            "params":{"threadId":thread,"turnId":turn}});
        host.event("s", &approval("late", "thread", "turn"), None);
        let saved = host.session("s").unwrap();
        assert_eq!(saved.runs[0].state, "succeeded");
        assert!(saved.requests.is_empty());
        host.update("s", |s| {
            let mut next = record().runs.remove(0);
            next.id = "next-run".into();
            next.source_turn_id = None;
            s.runs.push(next);
        }).unwrap();
        host.event("s", &approval("previous", "thread", "turn"), None);
        host.event("s", &approval("other", "other-thread", "next"), None);
        let saved = host.session("s").unwrap();
        assert_eq!(saved.runs[1].state, "running");
        assert!(saved.requests.is_empty());
        host.event("s", &approval("current", "thread", "next"), None);
        host.event("s", &approval("current", "thread", "next"), None);
        let saved = host.session("s").unwrap();
        assert_eq!(saved.runs[1].state, "needs_input");
        assert_eq!(saved.runs[1].source_turn_id.as_deref(), Some("next"));
        assert_eq!(saved.requests.len(), 1);
    }
    #[test]
    fn retired_or_superseded_reader_cannot_finish_new_turn() {
        let root = std::env::temp_dir().join(format!("draftway-reader-fence-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(root, Arc::new(|_| {})).unwrap();
        let mut session = record();
        session.backend = "claude".into();
        session.runs[0].id = "new-run".into();
        host.sessions.lock().unwrap().insert("s".into(), session);
        let old = ReaderOwner {startup_run: "old-run".into(), ..Default::default()};
        let frame = json!({"type":"result","subtype":"success","session_id":"thread","result":"Late"});
        host.event("s", &frame, Some(&old));
        old.attached.store(true, Ordering::SeqCst);
        old.retired.store(true, Ordering::SeqCst);
        host.event("s", &frame, Some(&old));
        let saved = host.session("s").unwrap();
        assert_eq!(saved.runs[0].state, "running");
        assert!(saved.messages.is_empty());
        let current = ReaderOwner {startup_run: "new-run".into(), ..Default::default()};
        host.event("s", &frame, Some(&current));
        assert_eq!(host.session("s").unwrap().runs[0].state, "succeeded");
    }
    #[test]
    fn codex_feedback_uses_real_current_turn_events_and_keeps_terminal_rows() {
        let mut session = record();
        let mut previous = session.runs[0].clone();
        previous.id = "older".into();
        previous.source_turn_id = Some("old-turn".into());
        previous.state = "succeeded".into();
        session.runs.insert(0, previous);
        session.runs[1].phase = Some(RunPhase::Connecting);
        session.runs[1].source_turn_id = None;
        apply_codex_event(&mut session, "turn/started", &json!({"turn":{"id":"old-turn"}}), None);
        assert_eq!(session.runs[1].phase, Some(RunPhase::Connecting));
        session.runs[1].advance_phase(RunPhase::Submitting);
        let done = json!({"id":"cmd", "type":"commandExecution", "command":"test", "aggregatedOutput":"failure", "exitCode":1});
        apply_codex_event(&mut session, "item/completed", &json!({"turnId":"old-turn"}), feedback::item(&done, true));
        assert!(session.runs[1].activity.is_empty());
        apply_codex_event(&mut session, "item/completed", &json!({"turnId":"turn"}), feedback::item(&done, true));
        apply_codex_event(&mut session, "item/started", &json!({"turnId":"turn"}), feedback::item(&done, false));
        assert_eq!(session.runs[1].phase, Some(RunPhase::Executing));
        assert_eq!(session.runs[1].activity.len(), 1);
        let current = serde_json::to_value(&session.runs[1]).unwrap();
        assert_eq!(current["activity"][0]["status"], "failed");
        assert_eq!(current["activity"][0]["detail"], "test");
        assert_eq!(current["activity"][0]["output"], "failure");
        assert_eq!(current["activity"][0]["exitCode"], 1);
        apply_codex_event(&mut session, "item/agentMessage/delta", &json!({"turnId":"turn","delta":"正文"}), None);
        apply_codex_event(&mut session, "turn/started", &json!({"turn":{"id":"turn"}}), None);
        assert_eq!(session.runs[1].phase, Some(RunPhase::Responding));
        let plan = json!({"turnId":"turn","plan":[{"step":"检查结果","status":"inProgress"}]});
        apply_codex_event(&mut session, "turn/plan/updated", &plan, feedback::plan(&plan));
        apply_codex_event(&mut session, "turn/completed", &json!({"turn":{"id":"turn","status":"completed"}}), None);
        let current = serde_json::to_value(&session.runs[1]).unwrap();
        assert_eq!(current["activity"][1]["status"], "completed");
        assert_eq!(current["activity"][0]["status"], "failed");
        let mut legacy = current;
        let fields = legacy.as_object_mut().unwrap();
        fields.remove("phase");
        fields.remove("activity");
        let legacy: Run = serde_json::from_value(legacy).unwrap();
        assert!(legacy.phase.is_none() && legacy.activity.is_empty());
    }
    #[test]
    fn codex_web_action_and_command_delta_anchor_after_streamed_text() {
        let mut s = record();
        let text = json!({"turnId":"turn","itemId":"intro","delta":"Checking sources."});
        apply_codex_event(&mut s, "item/agentMessage/delta", &text, None);
        let search = json!({"id":"search","type":"webSearch","query":"","action":{"type":"openPage","url":"https://example.com/source"}});
        apply_codex_event(&mut s, "item/completed", &json!({"turnId":"turn"}), feedback::item(&search, true));
        let command = json!({"id":"cmd","type":"commandExecution","command":"rg TODO src",
            "commandActions":[{"type":"search","command":"rg TODO src","query":"TODO","path":"src"}]});
        apply_codex_event(&mut s, "item/started", &json!({"turnId":"turn"}), feedback::item(&command, false));
        for delta in ["working ", "tree clean"] {
            let output = json!({"turnId":"turn","itemId":"cmd","delta":delta});
            apply_codex_event(&mut s, "item/commandExecution/outputDelta", &output, None);
        }
        let rows = serde_json::to_value(&s.runs[0].activity).unwrap();
        assert_eq!(rows[0]["detail"], "https://example.com/source");
        assert_eq!(rows[0]["afterMessageId"], "run-intro");
        assert_eq!(rows[1]["afterMessageId"], "run-intro");
        assert_eq!(rows[1]["title"], "搜索文件内容");
        assert_eq!(rows[1]["subject"], "TODO");
        assert_eq!(rows[1]["detail"], "rg TODO src");
        assert_eq!(rows[1]["output"], "working tree clean");
    }
    #[test]
    fn restores_unfinished_execution_as_interrupted_and_retains_transcript() {
        for graceful in [false, true] {
            let dir = std::env::temp_dir().join(format!("northstar-agent-test-{}", uuid::Uuid::new_v4()));
            let host = AgentHost::open(dir.clone(), Arc::new(|_| {})).unwrap();
            let mut session = record();
            session.runs[0].source_turn_id = None;
            session.messages.push(Message {id: "run-user".into(), role: "user".into(), text: "keep".into(), at: 0, files: Vec::new()});
            host.persist(&session).unwrap();
            if graceful {
                host.sessions.lock().unwrap().insert(session.id.clone(), session);
                host.shutdown();
                assert_eq!(host.session("s").unwrap().runs[0].state, "interrupted");
            }
            drop(host);
            let restored = AgentHost::open(dir, Arc::new(|_| {})).unwrap().session("s").unwrap();
            assert_eq!(restored.runs.len(), 1);
            assert_eq!(restored.runs[0].state, "interrupted");
            assert!(restored.runs[0].source_turn_id.is_none());
            assert_eq!(restored.messages.len(), 1);
            assert_eq!(restored.messages[0].text, "keep");
            assert_eq!(restored.source_id.as_deref(), Some("thread"));
        }
    }
    #[test]
    fn host_exit_migrates_legacy_interruptions_but_retains_failures_and_explicit_stops() {
        let mut session = record();
        let mut failed = session.runs[0].clone();
        failed.state = "failed".into();
        failed.error = Some("network".into());
        let mut previously_interrupted = failed.clone();
        previously_interrupted.error = Some("上次执行随宿主退出而中断，可继续此会话。".into());
        session.runs[0].cancel_requested = true;
        session.runs.extend([failed, previously_interrupted]);
        mark_host_exit(&mut session);
        assert_eq!(session.runs.iter().map(|run| run.state.as_str()).collect::<Vec<_>>(), ["cancelled", "failed", "interrupted"]);
        assert_eq!(session.runs[1].error.as_deref(), Some("network"));
        assert!(session.runs[2].error.is_none());
        let revision = session.revision;
        mark_host_exit(&mut session);
        assert_eq!(session.revision, revision);
    }
    #[test]
    fn restore_requires_idle_agents_and_blocks_updates_until_cancelled(){
        let root=std::env::temp_dir().join(format!("northstar-agent-restore-{}",uuid::Uuid::new_v4()));let host=AgentHost::open(root,Arc::new(|_|{})).unwrap();host.sessions.lock().unwrap().insert("s".into(),record());assert!(host.prepare_restore().is_err());host.update("s",|s|s.runs[0].state="cancelled".into()).unwrap();host.prepare_restore().unwrap();assert!(host.update("s",|s|s.title="overwrite".into()).is_err());assert_eq!(host.session("s").unwrap().title,"test");host.cancel_restore();host.update("s",|s|s.title="after".into()).unwrap();
    }
    #[test]
    fn restore_drains_workspace_probes_and_rejects_new_ones() {
        let root = std::env::temp_dir().join(format!("draftway-restore-probes-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(root, Arc::new(|_| {})).unwrap();
        let ongoing = host.workspace_probe_gate.read().unwrap();
        let (done, result) = mpsc::channel();
        let restoring = host.clone();
        std::thread::spawn(move || {done.send(restoring.prepare_restore()).unwrap();});
        let started = Instant::now();
        while !host.maintenance.load(Ordering::SeqCst) && started.elapsed() < Duration::from_secs(2) {
            std::thread::yield_now();
        }
        assert!(host.maintenance.load(Ordering::SeqCst));
        assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
        drop(ongoing);
        assert!(result.recv_timeout(Duration::from_secs(2)).unwrap().is_ok());
        assert!(host.workspace_cwd("workspace", None).is_err());
    }
    #[test]
    fn sparse_stream_publishes_without_another_token_and_omits_history() {
        let root=std::env::temp_dir().join(format!("northstar-stream-frame-{}",uuid::Uuid::new_v4()));
        let host=AgentHost::open(root,Arc::new(|_|{})).unwrap();let mut session=record();
        session.messages=(0..1000).map(|i|Message{id:format!("old-{i}"),role:"assistant".into(),text:"history ".repeat(100),at:0,files:Vec::new()}).collect();
        session.messages.push(Message{id:"run-user".into(),role:"user".into(),text:"raw prompt".into(),at:1, files: Vec::new()});
        host.sessions.lock().unwrap().insert("s".into(),session);let base=host.update("s",|_|{}).unwrap().revision;
        let (tx,rx)=mpsc::channel();host.configure_transcript_sink(Arc::new(move|frame|{let _=tx.send(frame.clone());}));
        host.update_stream("s",true,|s|apply_codex_event(s,"item/agentMessage/delta",&json!({"threadId":"thread","itemId":"a","delta":"first token"}),None)).unwrap();
        let frame=rx.recv_timeout(Duration::from_millis(500)).expect("a paused stream must still reach the UI");
        assert_eq!(frame.base_revision,base);assert_eq!(frame.messages.len(),1);assert_eq!(frame.messages[0].text,"first token");
        let compact=serde_json::to_vec(&frame).unwrap().len();let full=serde_json::to_vec(&host.session("s").unwrap()).unwrap().len();
        assert!(compact*100<full,"stream IPC must not carry the history");
    }
    #[test]
    fn quiet_stream_is_checkpointed_and_disk_failure_stops_it() {
        let root=std::env::temp_dir().join(format!("northstar-stream-checkpoint-{}",uuid::Uuid::new_v4()));
        let host=AgentHost::open(root,Arc::new(|_|{})).unwrap();host.sessions.lock().unwrap().insert("s".into(),record());
        host.update_stream("s",true,|s|apply_codex_event(s,"item/agentMessage/delta",&json!({"threadId":"thread","itemId":"a","delta":"saved partial reply"}),None)).unwrap();
        host.flush_streams();
        let saved:String=host.db.lock().unwrap().query_row("select data from agent_sessions where id='s'",[],|row|row.get(0)).unwrap();
        assert!(saved.contains("saved partial reply"));
        host.db.lock().unwrap().execute_batch("PRAGMA query_only=ON").unwrap();
        host.update_stream("s",true,|s|s.messages[0].text.push_str(" unsaved")).unwrap();
        host.checkpoints.lock().unwrap().get_mut("s").unwrap().saved_at=0;host.flush_streams();
        assert_eq!(host.session("s").unwrap().runs[0].state,"failed");assert!(host.session("s").unwrap().error.unwrap().contains("保存失败"));
    }
    #[test]
    fn stream_is_coalesced_but_terminal_update_flushes_every_delta() {
        let dir = std::env::temp_dir().join(format!("northstar-stream-test-{}",uuid::Uuid::new_v4()));
        let count=Arc::new(AtomicU64::new(0));let calls=count.clone();let host=AgentHost::open(dir.clone(),Arc::new(move |_| {calls.fetch_add(1,Ordering::SeqCst);})).unwrap();
        host.sessions.lock().unwrap().insert("s".into(),record());
        for _ in 0..100 {host.update_stream("s",true,|s|apply_codex_event(s,"item/agentMessage/delta",&json!({"threadId":"thread","itemId":"a","delta":"x"}),None)).unwrap();}
        assert!(count.load(Ordering::SeqCst)<100);
        host.update("s",|s|s.runs[0].state="succeeded".into()).unwrap();
        let restored=AgentHost::open(dir,Arc::new(|_|{})).unwrap().session("s").unwrap();assert_eq!(restored.messages[0].text.len(),100);assert_eq!(restored.runs[0].state,"succeeded");
    }
    #[test]
    fn failed_persistence_is_reported_and_never_published_as_success() {
        let dir = std::env::temp_dir().join(format!("northstar-agent-test-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(dir, Arc::new(|_| {})).unwrap(); host.sessions.lock().unwrap().insert("s".into(), record());
        host.db.lock().unwrap().execute_batch("PRAGMA query_only=ON").unwrap();
        assert!(host.update("s", |s| {s.runs[0].state = "succeeded".into();}).is_err());
        let state = host.session("s").unwrap(); assert_eq!(state.runs[0].state, "failed"); assert!(state.error.as_deref().unwrap().contains("保存失败"));
    }
    #[test]
    fn stop_closes_an_unreachable_owned_runtime_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("northstar-agent-test-{}", uuid::Uuid::new_v4()));
        let host = AgentHost::open(dir, Arc::new(|_| {})).unwrap(); host.sessions.lock().unwrap().insert("s".into(), record());
        let mut command = std::process::Command::new(std::env::current_exe().unwrap()); command.arg("--help").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(windows)] {use std::os::windows::process::CommandExt; command.creation_flags(0x08000000);}
        let mut child = command.spawn().unwrap(); let writer = child.stdin.take().unwrap(); child.wait().unwrap();
        host.runtimes.lock().unwrap().insert("s".into(), Arc::new(Rpc {writer: Mutex::new(writer), child: Mutex::new(child), pending: Arc::new(Mutex::new(HashMap::new())), serial: AtomicU64::new(1), backend: "codex".into(), pi_web: false, ownership: process::Ownership::empty(), reader: Arc::new(ReaderOwner::default()), steering: Mutex::new(()), pi_steer_dispatched: AtomicBool::new(false)}));
        assert_eq!(host.stop("s").unwrap().runs[0].state, "cancelled"); assert!(host.runtimes.lock().unwrap().is_empty()); assert_eq!(host.stop("s").unwrap().runs[0].state, "cancelled");
    }
}
