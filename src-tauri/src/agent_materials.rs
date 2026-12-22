use super::{Activity, AgentSession, Run};
use crate::{map_ops::{self, Operation}, resources, store::Store, workspace_state};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs, io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};

#[derive(PartialEq)]
struct FileStamp {
    len: u64,
    modified: SystemTime,
}

type Inventory = HashMap<PathBuf, FileStamp>;

struct Capture {
    directory: PathBuf,
    before: Option<Inventory>,
    shared: bool,
}

#[derive(Default)]
pub(super) struct AgentMaterials {
    store: OnceLock<Arc<Store>>,
    captures: Mutex<HashMap<(String, String), Capture>>,
}

impl AgentMaterials {
    pub(super) fn configure(&self, store: Arc<Store>) {
        let _ = self.store.set(store);
    }

    pub(super) fn observe(&self, session: &AgentSession, previous: Option<&str>) {
        let Some(store) = self.store.get() else { return };
        let active = session.runs.last().filter(|run| run.is_active());
        if previous == active.map(|run| run.id.as_str()) { return; }

        if let Some(run) = previous.and_then(|id| session.runs.iter().rev().find(|run| run.id == id)) {
            self.finish(store, session, run);
        }
        if let Some(run) = active {
            self.begin(session, run);
        }
    }

    pub(super) fn discard(&self, session_id: &str) {
        self.captures.lock().unwrap().retain(|(id, _), _| id != session_id);
    }

    pub(super) fn clear(&self) {
        self.captures.lock().unwrap().clear();
    }

    fn begin(&self, session: &AgentSession, run: &Run) {
        let Ok(directory) = Path::new(&session.cwd).canonicalize() else { return };
        let key = (session.id.clone(), run.id.clone());
        {
            let mut captures = self.captures.lock().unwrap();
            let mut shared = false;
            for other in captures.values_mut() {
                if directory.starts_with(&other.directory) || other.directory.starts_with(&directory) {
                    other.shared = true;
                    shared = true;
                }
            }
            captures.insert(key.clone(), Capture {directory: directory.clone(), before: None, shared});
        }
        let before = inventory(&directory);
        if let Some(capture) = self.captures.lock().unwrap().get_mut(&key) {
            capture.before = before;
        }
    }

    fn finish(&self, store: &Store, session: &AgentSession, run: &Run) {
        let key = (session.id.clone(), run.id.clone());
        let directory = self.captures.lock().unwrap().get(&key)
            .filter(|capture| capture.before.is_some() && run.state == "succeeded")
            .map(|capture| capture.directory.clone());
        let after = directory.as_deref().and_then(inventory);
        let capture = self.captures.lock().unwrap().remove(&key);
        let Some(capture) = capture else { return };
        let Some(after) = after else {
            // Large repositories may exceed the inventory budget. Only trust
            // positively acknowledged file writes, never links in the answer.
            if session.worktree.is_some() && run.state == "succeeded" {
                let cwd = resources::display_path(&capture.directory);
                let files: Vec<_> = run.activity.iter().filter_map(Activity::written_paths)
                    .flat_map(str::lines).filter_map(|line| {
                        let path = Path::new(line);
                        let relative = path.strip_prefix(&cwd).or_else(|_| path.strip_prefix(&capture.directory)).unwrap_or(path);
                        crate::agent_backup::safe_path(relative).then(|| capture.directory.join(relative))
                    }).collect();
                if !files.is_empty() { let _ = attach(store, session, run, files); }
            }
            return;
        };
        let Some(before) = capture.before else { return };
        let references = output_references(session, run);
        let mut files: Vec<_> = after.into_iter().filter_map(|(path, stamp)| {
            let is_new = !before.contains_key(&path);
            let changed = before.get(&path).is_some_and(|old| *old != stamp);
            if !is_new && !changed { return None; }
            if (!is_new || capture.shared) && !referenced(&references, &capture.directory, &path) {
                return None;
            }
            Some(path)
        }).collect();
        files.sort_unstable();
        if session.worktree.is_some() {
            files.retain(|file| report_format(file).is_some());
            files.sort_by_cached_key(|file| !referenced(&references, &capture.directory, file));
        }
        if !files.is_empty() {
            let _ = attach(store, session, run, files);
        }
    }
}

fn eligible_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    !name.starts_with('.') && !name.starts_with("~$") && !name.ends_with('~') &&
        !matches!(name.as_str(), "node_modules" | "target" | "__pycache__" | "vendor" | "tmp" | "temp") &&
        ![".tmp", ".temp", ".swp", ".swo", ".part", ".crdownload"].iter().any(|suffix| name.ends_with(suffix))
}

fn inventory(root: &Path) -> Option<Inventory> {
    let deadline = Instant::now() + Duration::from_millis(350);
    let mut pending = vec![root.to_owned()];
    let mut files = HashMap::new();
    let mut examined = 0;
    while let Some(directory) = pending.pop() {
        let entries = fs::read_dir(directory).ok()?;
        for entry in entries {
            examined += 1;
            if examined > 20_000 || Instant::now() >= deadline { return None; }
            let entry = entry.ok()?;
            if !eligible_name(&entry.file_name().to_string_lossy()) { continue; }
            let metadata = entry.metadata().ok()?;
            if metadata.file_type().is_symlink() { continue; }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 { continue; }
            }
            if metadata.is_dir() { pending.push(entry.path()); }
            else if metadata.is_file() {
                files.insert(entry.path(), FileStamp { len: metadata.len(), modified: metadata.modified().ok()? });
            }
        }
    }
    Some(files)
}

fn output_references(session: &AgentSession, run: &Run) -> Vec<String> {
    let prefix = format!("{}-", run.id);
    let writes = run.activity.iter().filter_map(Activity::written_paths);
    let replies = session.messages.iter().filter(|message| message.role == "assistant" && message.id.starts_with(&prefix))
        .map(|message| message.text.as_str());
    writes.chain(replies).map(|text| text.replace('\\', "/")).collect()
}

fn referenced(references: &[String], directory: &Path, path: &Path) -> bool {
    let Some(relative) = path.strip_prefix(directory).ok().and_then(Path::to_str) else { return false };
    let relative = relative.replace('\\', "/");
    let name_char = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '.');
    references.iter().any(|text| text.match_indices(&relative).any(|(index, _)| {
        !text[..index].chars().next_back().is_some_and(name_char) &&
            !text[index + relative.len()..].chars().next().is_some_and(name_char)
    }))
}

fn report_format(file: &Path) -> Option<(u64, bool)> {
    match file.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" | "html" | "htm" | "txt" | "csv" => Some((1_000_000, true)),
        "pdf" | "png" | "jpg" | "jpeg" | "webp" | "docx" | "xlsx" | "pptx" => Some((4_000_000, false)),
        _ => None,
    }
}

// Copy only small deliverables, not an agent's edited repository. Each run
// has a fresh namespace, shared by every linked node, under the backup root.
fn snapshot_report(store: &Store, workspace: &str, session: &str, run: &str, cwd: &Path, source: &Path) -> Option<PathBuf> {
    if !super::valid_id(run) { return None; }
    let (limit, text) = report_format(source)?;
    let cwd = resources::worktree_cwd(store, workspace, session, cwd)?;
    let relative = source.strip_prefix(&cwd).ok()?;
    if !crate::agent_backup::safe_path(relative) || relative.iter().any(|part| {
        let name = part.to_string_lossy().to_ascii_lowercase();
        !eligible_name(&name) || ["secret", "password", "credential", "token", "private", "config", "apikey",
            "api_key", "api-key", "cookie", "密钥", "密码"].iter().any(|word| name.contains(*word))
    }) { return None; }
    if source.canonicalize().ok()? != source { return None; }
    let input = fs::File::open(source).ok()?;
    let metadata = input.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit { return None; }
    let mut contents = Vec::new();
    input.take(limit + 1).read_to_end(&mut contents).ok()?;
    if contents.len() as u64 != metadata.len() ||
        (text && (contents.contains(&0) || std::str::from_utf8(&contents).is_err())) { return None; }

    let mut destination = store.root.canonicalize().ok()?;
    let folders = Path::new("agents/workspaces").join(workspace).join(".draftway-snapshots")
        .join(session).join(run).join(relative.parent()?);
    if !crate::agent_backup::safe_path(&folders) { return None; }
    for part in folders.iter() {
        destination.push(part);
        if let Err(err) = fs::create_dir(&destination) {
            if err.kind() != std::io::ErrorKind::AlreadyExists { return None; }
        }
        // Reject redirected parents before creating anything under them.
        if destination.canonicalize().ok()? != destination || !destination.is_dir() { return None; }
    }
    destination.push(relative.file_name()?);
    if resources::display_path(&destination).encode_utf16().count() > 4096 { return None; }
    let mut output = fs::File::create_new(&destination).ok()?;
    if output.write_all(&contents).and_then(|_| output.sync_all()).is_err() {
        drop(output);
        let _ = fs::remove_file(&destination);
        return None;
    }
    Some(destination)
}

fn attach(store: &Store, session: &AgentSession, run: &Run, files: Vec<PathBuf>) -> Result<(), String> {
    let snapshot = workspace_state::load(store)?.ok_or("工作区尚未保存")?;
    let space = snapshot["spaces"].as_array().into_iter().flatten()
        .find(|space| space["id"] == session.workspace_id).ok_or("工作区不存在")?;
    let nodes = space["nodes"].as_array().ok_or("工作区节点无效")?;
    let linked = snapshot["sessions"].as_array().into_iter().flatten()
        .find(|item| item["id"] == session.id && item["workspaceId"] == session.workspace_id);
    let mut seen = HashSet::new();
    let mut targets: Vec<_> = session.node_id.as_deref().into_iter().chain(linked
        .and_then(|item| item["linkedNodeIds"].as_array()).into_iter().flatten().filter_map(Value::as_str))
        .filter(|id| nodes.iter().any(|node| node["id"] == *id) && seen.insert(*id)).collect();
    if targets.is_empty() {
        targets.extend(nodes.iter().find(|node| node["parentId"].is_null()).and_then(|node| node["id"].as_str()));
    }
    let files = if let Some(tree) = &session.worktree {
        if tree.removed { return Ok(()); }
        let capacity = nodes.iter().filter(|node| node["id"].as_str().is_some_and(|id| targets.contains(&id)))
            .map(|node| 100usize.saturating_sub(node["materials"].as_array().map_or(0, Vec::len)))
            .max().unwrap_or(0).min(10);
        files.iter().filter_map(|file| snapshot_report(store, &session.workspace_id, &session.id, &run.id,
            Path::new(&session.cwd), file)).take(capacity).collect()
    } else { files };
    let mut scope = space.clone();
    resources::set_owned_root(store, &session.workspace_id, &mut scope);
    for (target_index, node_id) in targets.into_iter().enumerate() {
        for (file_index, file) in files.iter().enumerate() {
            let Ok(file) = resources::material_attachment_path(&scope, "", &resources::display_path(file)) else { continue };
            let Some(title) = file.file_name().and_then(|name| name.to_str()).filter(|title|
                title.encode_utf16().count() <= 240 && !title.trim().is_empty() && !title.chars().any(char::is_control)) else { continue };
            let target = resources::display_path(&file);
            if target.encode_utf16().count() > 4096 { continue; }
            let operation = Operation {
                id: format!("auto-material:{}:{}:{target_index}:{file_index}", session.id, run.id),
                seq: 0, workspace_id: session.workspace_id.clone(), node_id: node_id.into(), session_id: session.id.clone(),
                run_id: run.id.clone(), kind: "material".into(), payload: json!({"title":title,"target":target}),
                at: run.finished_at.unwrap_or_else(super::now),
            };
            if map_ops::append(store, operation).is_err_and(|error| error.contains("100 个素材")) {
                break;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_html_is_scoped_and_report_snapshot_survives_cleanup() {
        let root = std::env::temp_dir().join(format!("draftway-tree-report-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(root.clone()).unwrap());
        let source = root.join("worktrees/w/session/docs");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(root.join("agents")).unwrap();
        workspace_state::save(&store,&json!({
            "version":2, "activeId":"w", "spaces":[
                {"id":"w","name":"Work","nodes":[{"id":"root","parentId":null}],"dock":{}},
                {"id":"other","name":"Other","nodes":[{"id":"other"}],"dock":{}}
            ], "sessions":[],"runs":[],"artifacts":[],"notices":[]
        })).unwrap();
        let mut session:AgentSession = serde_json::from_value(json!({
            "id":"session","backend":"pi","workspaceId":"w","nodeId":null,"cwd":source,
            "title":"Test","createdAt":1,"revision":1,"messages":[],"requests":[],"runs":[],
            "worktree":{"id":"session","root":"project","cwd":source,"base":"base","branch":"draftway/session",
                "batch":"batch","mode":"head","removed":false,"sourceBranch":"main","sourceHead":"head"}
        })).unwrap();
        let db = rusqlite::Connection::open(root.join("agents/agent-sessions.sqlite3")).unwrap();
        db.execute_batch("CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,data TEXT NOT NULL)").unwrap();
        db.execute("INSERT INTO agent_sessions VALUES('session', ?1)",[serde_json::to_string(&session).unwrap()]).unwrap();
        let capture=AgentMaterials::default();
        capture.configure(store.clone());
        session.runs.push(Run::start("run".into(),1,None));
        capture.observe(&session,None);
        let file=source.join("报告.html");
        fs::write(&file,"<h1>review</h1>").unwrap();
        for name in ["config.txt","passwords.md","app.ts",".env","tokens.csv","settings.json"] {
            fs::write(source.join(name),"not a report").unwrap();
        }
        fs::File::create(source.join("too-big.md")).unwrap().set_len(1_000_001).unwrap();
        let target = resources::display_path(&file);
        assert_eq!(resources::workspace_html(&store,"w",&target).unwrap().text,"<h1>review</h1>");
        assert!(resources::workspace_html(&store,"other",&target).is_err());
        assert!(resources::target(&resources::space(&store,"w").unwrap(),&target).is_err());
        assert_eq!(resources::available_session_materials(&store,"w",&session.cwd,vec![target.clone()]).unwrap(),[target.clone()]);
        let outside = source.parent().unwrap().join("outside.html");
        fs::write(&outside,"outside").unwrap();
        assert!(resources::workspace_html(&store,"w",&resources::display_path(&outside)).is_err());
        session.runs[0].state="succeeded".into();
        capture.observe(&session,Some("run"));
        let loaded=workspace_state::load(&store).unwrap().unwrap();
        let items=loaded["spaces"][0]["nodes"][0]["materials"].as_array().unwrap();
        assert_eq!(items.len(),1);
        let saved=items[0]["target"].as_str().unwrap();
        assert!(saved.contains(".draftway-snapshots"));
        db.execute("UPDATE agent_sessions SET data=json_set(data,'$.worktree.removed',1)",[]).unwrap();
        assert!(resources::workspace_html(&store,"w",&target).is_err());
        fs::remove_file(file).unwrap();
        assert_eq!(resources::workspace_html(&store,"w",saved).unwrap().text,"<h1>review</h1>");
        assert!(resources::workspace_html(&store,"other",saved).is_err());
        assert_eq!(resources::read_material(&store,"w","root",items[0]["id"].as_str().unwrap()).unwrap().text,"<h1>review</h1>");
    }

    #[test]
    fn snapshots_never_overwrite_existing_versions_or_escape_the_current_tree() {
        let store = Store::open(std::env::temp_dir().join(format!("draftway-tree-safe-{}",uuid::Uuid::new_v4()))).unwrap();
        let cwd = store.root.join("worktrees/w/s");
        fs::create_dir_all(&cwd).unwrap();
        let cwd = cwd.canonicalize().unwrap();
        let source = cwd.join("report.md");
        fs::write(&source,"one").unwrap();
        let old = snapshot_report(&store,"w","s","first",&cwd,&source).unwrap();
        fs::write(&source,"two").unwrap();
        assert!(snapshot_report(&store,"w","s","first",&cwd,&source).is_none());
        assert!(snapshot_report(&store,"w","s","../bad",&cwd,&source).is_none());
        assert!(snapshot_report(&store,"w","another","next",&cwd,&source).is_none());
        let outside=cwd.parent().unwrap().join("other.md");
        fs::write(&outside,"unrelated").unwrap();
        assert!(snapshot_report(&store,"w","s","next",&cwd,&cwd.join("../other.md")).is_none());
        assert_eq!(fs::read_to_string(old).unwrap(),"one");
        let new=snapshot_report(&store,"w","s","next",&cwd,&source).unwrap();
        assert_eq!(fs::read_to_string(new).unwrap(),"two");
    }
}
