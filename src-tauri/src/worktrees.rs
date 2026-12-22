//! Managed Git worktrees. Native session records are authoritative; never accept a
//! cleanup path, branch name, patch or base tree from the renderer.
use super::{now, providers, valid_id, AgentHost, AgentSession, Result};
use crate::{resources::display_path,store::Store};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet,fs,path::{Path,PathBuf},process::{Command,Stdio},sync::atomic::Ordering};
use uuid::Uuid;
#[path="worktree_patch.rs"]
mod patch;
#[cfg(test)]
#[path="worktree_stress.rs"]
mod stress;

#[derive(Clone,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Worktree {
    pub id:String, pub root:String, pub cwd:String, pub branch:String, pub base:String,
    pub batch:String, pub mode:String, pub removed:bool,
    source_branch:String, source_head:String,
    applied_digest:Option<String>,
    #[serde(default, skip_serializing_if="Option::is_none")]
    checkpoint: Option<String>,
    #[serde(default)]
    applied_count: u32,
}
#[derive(Deserialize)]
pub struct Worker {pub id:String,pub backend:String,pub title:String}
#[derive(Serialize,Default)]
pub struct Probe {
    git:bool,root:String,head:String,branch:String,tracked:usize,untracked:usize,reason:Option<String>,
}
#[derive(Serialize)]
pub struct FileChange {path:String,status:String,overlaps:Vec<String>}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct Review {
    applied_count: u32, baseline: String,
    files:Vec<FileChange>,digest:String,clean:bool,applied:bool,head:String,
    #[serde(skip_serializing_if="Option::is_none")] conflict:Option<String>,
    #[serde(skip_serializing_if="Option::is_none")] warning:Option<String>,
}
fn err(e:impl ToString)->String {e.to_string()}
fn git_cmd(dir:&Path)->Command{
    let mut cmd=Command::new("git");
    cmd.current_dir(dir).env("GIT_TERMINAL_PROMPT","0").env("GIT_OPTIONAL_LOCKS","0")
        .stdin(Stdio::null()).args(["-c","core.quotepath=false","-c","core.hooksPath=NUL"]);
    for name in ["GIT_DIR","GIT_INDEX_FILE","GIT_WORK_TREE","GIT_COMMON_DIR","GIT_PREFIX"] {cmd.env_remove(name);}
    #[cfg(windows)] {use std::os::windows::process::CommandExt;cmd.creation_flags(0x08000000);}
    cmd
}
fn run(cmd:&mut Command)->Result<String>{
    let output=cmd.output().map_err(|e|format!("Git 无法启动：{e}"))?;
    if !output.status.success(){return Err(String::from_utf8_lossy(&output.stderr).trim().chars().take(1200).collect());}
    String::from_utf8(output.stdout).map(|s|s.trim_end_matches(['\r','\n']).into()).map_err(|_|"Git 输出包含无法识别的路径。".into())
}
fn git(dir:&Path,args:&[&str])->Result<String>{run(git_cmd(dir).args(args))}
fn branch(dir:&Path)->Result<String>{git(dir,&["rev-parse","--abbrev-ref","HEAD"])}
fn head(dir:&Path)->Result<String>{git(dir,&["rev-parse","--verify","HEAD^{commit}"])}
fn root(dir:&Path)->Result<PathBuf>{PathBuf::from(git(dir,&["rev-parse","--show-toplevel"])?).canonicalize().map_err(err)}
fn check_repository(dir:&Path)->Result<()>{
    if root(dir)?!=dir.canonicalize().map_err(err)?{return Err("请将工作区目录设为仓库根目录后再创建独立工作树。".into());}
    if !git(dir,&["ls-files","-u","-z"])?.is_empty(){return Err("原仓库有未解决的冲突。".into());}
    let git_dir=PathBuf::from(git(dir,&["rev-parse","--absolute-git-dir"])?);
    if ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-apply","rebase-merge","index.lock"].iter().any(|n|git_dir.join(n).exists()){
        return Err("仓库有未完成的 Git 操作，请处理后重试。".into());
    }
    Ok(())
}
fn inspect(dir:&Path)->Result<Probe>{
    check_repository(dir)?;
    let status=git(dir,&["status","--porcelain=v1","-z","--no-renames","--untracked-files=all"])?;
    let (mut tracked,mut untracked)=(0,0);
    for entry in status.split_terminator('\0'){
        if entry.starts_with("?? "){untracked+=1;}else{tracked+=1;}
    }
    Ok(Probe{git:true,root:display_path(dir),head:head(dir).map_err(|_|"请先在仓库创建首个提交。")?,branch:branch(dir)?,tracked,untracked,reason:None})
}

struct Index(PathBuf);
impl Drop for Index {fn drop(&mut self){let _=fs::remove_file(&self.0);}}
fn tracked_snapshot(dir:&Path,base:&str)->Result<String>{
    // Copy the index so staged new files are tracked too. All staging stays private.
    let index=Index(std::env::temp_dir().join(format!("draftway-index-{}",Uuid::new_v4())));
    let source=git(dir,&["rev-parse","--path-format=absolute","--git-path","index"])?;
    fs::copy(source,&index.0).map_err(err)?;
    let indexed=|args:&[&str]|run(git_cmd(dir).env("GIT_INDEX_FILE",&index.0).args(args));
    indexed(&["add","-u","--","."])?;
    let tree=indexed(&["write-tree"])?;
    if tree==git(dir,&["rev-parse",&format!("{base}^{{tree}}")])?{return Ok(base.to_string());}
    run(git_cmd(dir).env("GIT_AUTHOR_NAME","Draftway").env("GIT_AUTHOR_EMAIL","snapshot@draftway.invalid")
        .env("GIT_COMMITTER_NAME","Draftway").env("GIT_COMMITTER_EMAIL","snapshot@draftway.invalid")
        .args(["commit-tree",&tree,"-p",base,"-m","Draftway local tracked baseline"]))
}

fn rollback(dir:&Path,trees:&[AgentSession])->String{
    let mut left=Vec::new();
    for s in trees.iter().rev(){
        let Some(w)=&s.worktree else {continue};
        if !clean(Path::new(&w.cwd)).unwrap_or(false)||git(dir,&["worktree","remove","--",&w.cwd]).is_err(){
            left.push(w.cwd.clone());continue;
        }
        // Only remove a branch if its tip still points to our just-created baseline.
        if git(dir,&["update-ref","-d",&format!("refs/heads/{}",w.branch),&w.base]).is_err(){left.push(w.branch.clone());}
    }
    if left.is_empty(){String::new()}else{format!("；已保留无法安全回收的工作树或分支：{}",left.join("、"))}
}

impl AgentHost {
    pub fn probe_tree(&self,workspace:&str,cwd:Option<String>)->Result<Probe>{
        if !valid_id(workspace){return Err("工作区标识无效".into());}
        let directory=self.workspace_cwd(workspace,cwd)?;
        Ok(inspect(Path::new(&directory)).unwrap_or_else(|e|Probe{root:directory,reason:Some(e),..Default::default()}))
    }
    fn managed_dir(&self,workspace:&str,id:&str)->Result<PathBuf>{
        if !valid_id(workspace)||!valid_id(id)||Uuid::parse_str(id).is_err() {return Err("工作树标识无效".into());}
        Ok(self.root.parent().ok_or("找不到工作台数据目录")?.join("worktrees").join(workspace).join(id))
    }
    #[cfg(test)]
    fn prepare_trees(&self,workspace:&str,cwd:Option<String>,mode:&str,expected:&str,workers:Vec<Worker>,check_provider:bool)->Result<Vec<AgentSession>>{
        self.prepare_bound_trees(workspace, cwd, mode, expected, workers, None, check_provider)
    }

    pub fn prepare_bound_trees(
        &self, workspace: &str, cwd: Option<String>, mode: &str, expected: &str,
        workers: Vec<Worker>, binding: Option<(&Store, &str)>, check_provider: bool,
    ) -> Result<Vec<AgentSession>> {
        let _gate=self.worktree_gate.write().map_err(err)?;
        if !valid_id(workspace)||!(2..=10).contains(&workers.len())||!matches!(mode,"head"|"tracked"){return Err("请选择 2–10 个执行器及有效的 Git 基线。".into());}
        let validate_binding = || -> Result<()> {
            let Some((store, node)) = binding else { return Ok(()) };
            if !valid_id(node) { return Err("关联节点标识无效。".into()); }
            let space = crate::resources::space(store, workspace)?;
            if !space["nodes"].as_array().is_some_and(|nodes| nodes.iter().any(|n| n["id"] == node)) {
                return Err("关联节点不在当前工作区中，请刷新后重新选择。".into());
            }
            Ok(())
        };
        validate_binding()?;
        let node_id = binding.map(|(_, node)| node.to_owned());
        let mut ids=HashSet::new();
        let mut backends=HashSet::new();
        for w in &workers{
            if !valid_id(&w.id)||Uuid::parse_str(&w.id).is_err()||!ids.insert(w.id.to_ascii_lowercase())||self.session(&w.id).is_ok()
                ||!matches!(w.backend.as_str(),"codex"|"claude"|"pi"){return Err("执行器或任务标识无效或重复。".into());}
            if check_provider&&backends.insert(&w.backend)&&providers::discover(&w.backend).is_none(){return Err(format!("执行器 {} 当前不可用。",w.backend));}
        }
        let directory=self.workspace_cwd(workspace,cwd)?;
        let dir=Path::new(&directory);
        let probe=inspect(dir)?;
        if probe.head!=expected {return Err("基线已变化，请重新检测仓库。".into());}
        let base=if mode=="tracked"{tracked_snapshot(dir,expected)?}else{expected.to_string()};
        let batch=Uuid::new_v4().to_string();
        let mut created=vec![];
        let result=(||->Result<()>{
            for w in workers{
                let path=self.managed_dir(workspace,&w.id)?;
                let parent=path.parent().ok_or("工作树目录无效")?;
                fs::create_dir_all(parent).map_err(err)?;
                let owned=self.root.parent().ok_or("无效数据目录")?.canonicalize().map_err(err)?.join("worktrees").join(workspace);
                if parent.canonicalize().map_err(err)?!=owned||owned.starts_with(dir.canonicalize().map_err(err)?)||path.try_exists().map_err(err)?{
                    return Err("工作树目录已占用、存在重定向或位于原仓库内部。".into());
                }
                let cwd=display_path(&path);
                let name=format!("draftway/{}",w.id);
                git(dir,&["worktree","add","-b",&name,"--",&cwd,&base])?;
                let tree=Worktree{id:w.id.clone(),root:directory.clone(),cwd:cwd.clone(),branch:name,base:base.clone(),batch:batch.clone(),
                    mode:mode.into(),removed:false,source_branch:probe.branch.clone(),source_head:expected.to_string(),applied_digest:None,checkpoint:None,applied_count:0};
                created.push(AgentSession{id:w.id,workspace_id:workspace.to_string(),node_id:node_id.clone(),backend:w.backend,title:w.title.chars().take(100).collect(),
                    cwd,source_id:None,created_at:now(),revision:1,messages:vec![],runs:vec![],requests:vec![],error:None,
                    workspace_manager:false,worktree:Some(tree),effective_model:None,effective_effort:None,claude_permission_mode:None});
            }
            if head(dir)?!=expected||branch(dir)?!=probe.branch{return Err("准备期间原仓库已切换，请重新检测。".into());}
            // Creating multiple worktrees can outlive the selected node. Roll back
            // the batch if the node was deleted while Git was checking out files.
            validate_binding()?;
            // No renderer can dispatch a task until every directory and every session is durable.
            let mut sessions=self.sessions.lock().map_err(err)?;
            if self.maintenance.load(Ordering::SeqCst){return Err("工作台正在恢复。".into());}
            let mut db=self.db.lock().map_err(err)?;
            let tx=db.transaction().map_err(err)?;
            for s in &created{
                tx.execute("INSERT INTO agent_sessions(id,data) VALUES(?1,?2)",rusqlite::params![s.id,serde_json::to_string(s).map_err(err)?]).map_err(err)?;
            }
            tx.commit().map_err(err)?;
            for s in &created {sessions.insert(s.id.clone(),s.clone());}
            Ok(())
        })();
        if let Err(e)=result{return Err(format!("{e}{}",rollback(dir,&created)));}
        Ok(created)
    }

    pub(super) fn validate_tree<'a>(&self,s:&'a AgentSession)->Result<&'a Worktree>{
        let w=s.worktree.as_ref().ok_or("该会话没有工作树。")?;
        if w.removed{return Err("工作树已移除，历史会话为只读。".into());}
        let managed=self.managed_dir(&s.workspace_id,&s.id)?;
        let owned=self.root.parent().ok_or("无效数据目录")?.canonicalize().map_err(err)?.join("worktrees").join(&s.workspace_id).join(&s.id);
        let dir=Path::new(&s.cwd);
        if s.id!=w.id||s.cwd!=w.cwd||managed!=dir||dir.canonicalize().ok().as_ref()!=Some(&owned)||!dir.join(".git").is_file()
            ||root(dir)?!=owned||w.branch!=format!("draftway/{}",s.id)||branch(dir)?!=w.branch{
            return Err("工作树缺失、路径变化或已切换分支，已停止操作。请先恢复原目录和分支。".into());
        }
        let common=|path:&Path|PathBuf::from(git(path,&["rev-parse","--path-format=absolute","--git-common-dir"])?).canonicalize().map_err(err);
        if common(dir)?!=common(Path::new(&w.root))? {return Err("原仓库与工作树不匹配。".into());}
        Ok(w)
    }
}

pub(crate) fn check_queue(store:&Store,id:&str)->Result<()>{
    if let Some(state)=crate::workspace_state::load(store)?{
        if state["sessions"].as_array().is_some_and(|items|items.iter().any(|session|
            session["id"]==id && session["queuedMessages"].as_array().is_some_and(|q|!q.is_empty()))){
            return Err("请先处理本会话的排队消息。".into());
        }
    }
    Ok(())
}
fn unchanged(snap:&patch::Snapshot,expected:&str)->Result<()> {
    if snap.digest!=expected{return Err("审查后工作树内容发生变化，请刷新并重新确认。".into());}
    Ok(())
}
fn clean(dir:&Path)->Result<bool>{
    Ok(git(dir,&["status","--porcelain=v1","-z","--untracked-files=all","--ignored"])?.is_empty())
}
fn same_source(w:&Worktree)->Result<()> {
    let dir=Path::new(&w.root);
    check_repository(dir)?;
    if branch(dir)?!=w.source_branch||(w.source_branch=="HEAD"&&head(dir)?!=w.source_head){
        return Err("原目录已切换分支或游离提交，请恢复后重试。".into());
    }
    Ok(())
}
impl Worktree {
    fn checkpoint_ref(&self) -> String { format!("refs/draftway/checkpoints/{}", self.id) }

    fn baseline(&self) -> Result<&str> {
        if let Some(checkpoint) = &self.checkpoint {
            return Ok(checkpoint);
        }
        // The first worktree release stored tip.index.tree after a full application.
        // That last object is the exact accepted tree, even if HEAD never moved.
        if let Some(digest) = &self.applied_digest {
            let oid = digest.split('.').nth(2).filter(|oid|
                matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
            ).ok_or("无法识别旧版合入记录，请核对原目录。")?;
            if git(Path::new(&self.cwd), &["cat-file", "-t", oid]).as_deref() != Ok("tree") {
                return Err("旧版合入快照已不可用，已停止自动合入，请手动核对两个目录。".into());
            }
            return Ok(oid);
        }
        Ok(&self.base)
    }
    fn applied_count(&self) -> u32 {
        self.applied_count.max(u32::from(self.applied_digest.is_some()))
    }
}

#[derive(Serialize)]
pub struct BatchChange {
    id: String,
    paths: Vec<String>,
    #[serde(skip_serializing_if="Option::is_none")]
    error: Option<String>,
}

impl AgentHost {
    fn changed_paths(&self, id: &str) -> Result<Vec<String>> {
        let s = self.session(id)?;
        let tree = self.validate_tree(&s)?;
        let dir = Path::new(&tree.cwd);
        if tree.checkpoint.is_some() || tree.applied_digest.is_some() {
            // An added file can still be untracked in this worker after the user accepted it.
            return Ok(patch::snapshot(dir, tree.baseline()?)?.files.into_iter().map(|f| f.0).collect());
        }
        let tracked = git(dir, &["diff","--no-ext-diff","--name-only","-z","--no-renames",&tree.base,"--"])?;
        let others = git(dir, &["ls-files","--others","--exclude-standard","-z"])?;
        let mut paths: Vec<_> = tracked.split_terminator('\0').chain(others.split_terminator('\0')).map(str::to_owned).collect();
        paths.sort_unstable();
        paths.dedup();
        if paths.len() > 500 { return Err("改动超过 500 个文件，请先拆分。".into()); }
        Ok(paths)
    }

    fn scan_batch(&self, batch: &str, skip: Option<&str>) -> Result<Vec<BatchChange>> {
        let mut ids: Vec<_> = self.sessions.lock().map_err(err)?.values()
            .filter_map(|s| s.worktree.as_ref())
            .filter(|w| !w.removed && w.batch == batch && Some(w.id.as_str()) != skip)
            .map(|w| w.id.clone()).collect();
        ids.sort_unstable();
        let mut changes = Vec::new();
        for group in ids.chunks(3) {
            std::thread::scope(|scope| {
                let scans: Vec<_> = group.iter().map(|id| (id, scope.spawn(move || self.changed_paths(id)))).collect();
                for (id, task) in scans {
                    let result = task.join().unwrap_or_else(|_| Err("无法读取工作树。".into()));
                    changes.push(match result {
                        Ok(paths) => BatchChange { id: id.clone(), paths, error: None },
                        Err(error) => BatchChange { id: id.clone(), paths: vec![], error: Some(error) },
                    });
                }
            });
        }
        Ok(changes)
    }

    pub fn batch_changes(&self, batch: &str) -> Result<Vec<BatchChange>> {
        let _gate = self.worktree_gate.read().map_err(err)?;
        if self.maintenance.load(Ordering::SeqCst) { return Err("工作台正在恢复。".into()); }
        self.scan_batch(batch, None)
    }

    fn writable_tree<'a>(&self, s: &'a AgentSession) -> Result<&'a Worktree> {
        if self.maintenance.load(Ordering::SeqCst) || s.runs.iter().any(|r|r.is_active()) || !s.requests.is_empty() {
            return Err("会话正在运行或等待输入，请稍后重试。".into());
        }
        let w = self.validate_tree(s)?;
        check_repository(Path::new(&w.cwd))?;
        Ok(w)
    }

    pub fn review_tree(&self, id: &str) -> Result<Review> {
        self.review_selection(id, None)
    }

    pub fn review_selection(&self, id: &str, paths: Option<&[String]>) -> Result<Review> {
        let _gate = self.worktree_gate.read().map_err(err)?;
        let s = self.session(id)?;
        let w = self.validate_tree(&s)?;
        let dir = Path::new(&w.cwd);
        let baseline = w.baseline()?;
        let snap = patch::snapshot(dir, baseline)?;
        let applied_count = w.applied_count();
        let applied = applied_count > 0 && snap.files.is_empty();
        let conflict = if paths.is_none() && snap.files.is_empty() {
            None
        } else {
            let selected = snap.select(paths)?;
            same_source(w).and_then(|_| selected.check(Path::new(&w.root))).err()
        };
        let mut files: Vec<_> = snap.files.iter().map(|(path, status)| FileChange {
            path: path.clone(), status: status.clone(), overlaps: vec![],
        }).collect();
        let mut skipped = 0;
        if !files.is_empty() {
            for peer in self.scan_batch(&w.batch, Some(id))? {
                if peer.error.is_some() { skipped += 1; continue; }
                let paths: HashSet<_> = peer.paths.iter().map(|p| p.to_lowercase()).collect();
                for file in &mut files {
                    if paths.contains(&file.path.to_lowercase()) { file.overlaps.push(peer.id.clone()); }
                }
            }
        }
        let warning = (skipped > 0).then(|| format!("有 {skipped} 个同批工作树无法检查，路径重叠信息可能不完整。"));
        Ok(Review { files, digest: snap.digest, clean: clean(dir)?, applied, applied_count,
            baseline: baseline.to_owned(), head: head(dir)?, conflict, warning })
    }

    pub fn tree_diff(&self, id: &str, path: &str, digest: &str) -> Result<String> {
        let _gate = self.worktree_gate.read().map_err(err)?;
        let s = self.session(id)?;
        let w = self.validate_tree(&s)?;
        let snap = patch::snapshot(Path::new(&w.cwd), w.baseline()?)?;
        unchanged(&snap,digest)?;
        snap.diff(path)
    }

    pub fn apply_tree(&self, id: &str, digest: &str) -> Result<()> {
        self.apply_selection(id, digest, None)
    }

    pub fn apply_selection(&self, id: &str, digest: &str, paths: Option<&[String]>) -> Result<()> {
        let _gate = self.worktree_gate.write().map_err(err)?;
        let s = self.session(id)?;
        let w = self.writable_tree(&s)?;
        let target = Path::new(&w.root);
        if self.sessions.lock().map_err(err)?.values().any(|other| other.id != id
            && other.runs.iter().any(|r| r.is_active()) && Path::new(&other.cwd).starts_with(target)) {
            return Err("原目录还有执行中的会话，请等它结束后再应用。".into());
        }
        let dir = Path::new(&w.cwd);
        let snap = patch::snapshot(dir, w.baseline()?)?;
        unchanged(&snap,digest)?;
        if snap.files.is_empty() { return Err("没有新的可应用改动。".into()); }
        let selected = snap.select(paths)?;
        same_source(w)?;
        // Keep the accepted subset reachable independently from either user's branch.
        // The new commit refers to the previous one so a crash cannot discard the old baseline.
        let next = selected.checkpoint(w.checkpoint.as_deref().unwrap_or(&w.base))?;
        let reference = w.checkpoint_ref();
        let previous = w.checkpoint.as_deref().unwrap_or("");
        git(dir, &["update-ref", &reference, &next, previous])
            .map_err(|e| format!("无法保存增量基线，原目录未修改。{e}"))?;
        if let Err(e) = selected.apply(target) {
            let result = match &w.checkpoint {
                Some(old) => git(dir, &["update-ref", &reference, old, &next]),
                None => git(dir, &["update-ref", "-d", &reference, &next]),
            };
            return match result {
                Ok(_) => Err(e),
                Err(reason) => Err(format!("{e}；无法还原内部基线：{reason}")),
            };
        }
        let count = w.applied_count().saturating_add(1);
        self.update(id, |s| if let Some(tree) = &mut s.worktree {
            tree.applied_digest = None;
            tree.applied_count = count;
            tree.checkpoint = Some(next);
        }).map_err(|e| format!("文件已应用，但无法记录结果，请检查原目录。{e}"))?;
        Ok(())
    }
    pub fn remove_tree(&self,id:&str,digest:&str,store:Option<&Store>)->Result<()> {
        let _gate=self.worktree_gate.write().map_err(err)?;
        let s=self.session(id)?;
        let w=self.writable_tree(&s)?;
        let dir=Path::new(&w.cwd);
        if self.sessions.lock().map_err(err)?.values().any(|other|other.id!=id&&Path::new(&other.cwd).starts_with(dir)){
            return Err("其他会话仍在使用该目录。".into());
        }
        if let Some(store)=store{
            check_queue(store,id)?;
            let space=crate::resources::space(store,&s.workspace_id)?;
            let owned=dir.canonicalize().map_err(err)?;
            let linked=space["nodes"].as_array().into_iter().flatten().flat_map(|n|n["materials"].as_array().into_iter().flatten())
                .filter_map(|m|m["target"].as_str()).map(Path::new).filter(|p|p.is_absolute())
                .any(|p|p.starts_with(dir)||p.canonicalize().is_ok_and(|p|p.starts_with(&owned)));
            if linked{return Err("地图仍引用工作树文件，请先将这些材料复制到工作树之外并更新引用。".into());}
        }
        if let Some(rpc)=self.retire_runtime(id,None){rpc.terminate();}
        let snap=patch::snapshot(dir,w.baseline()?)?;
        unchanged(&snap,digest)?;
        if !clean(dir)?{return Err("目录含未提交、未跟踪或忽略的文件，已保留工作树。".into());}
        git(Path::new(&w.root),&["worktree","remove","--",&w.cwd])?;
        self.update(id,|s|if let Some(tree)=&mut s.worktree{tree.removed=true;})
            .map_err(|e|format!("目录已移除，但无法保存归档状态。分支已保留。{e}"))?;
        if let Some(checkpoint) = &w.checkpoint {
            // Never delete a ref that has moved since this session was saved.
            let _ = git(Path::new(&w.root), &["update-ref", "-d", &w.checkpoint_ref(), checkpoint]);
        }
        Ok(())
    }
}
