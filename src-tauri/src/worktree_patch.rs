//! Freeze edits in a private index, then generate every preview and patch from Git object IDs.
use super::{err,git,git_cmd,head,run,Index,Result};
use std::{collections::HashSet, path::{Path,PathBuf}, fs, process::{Command,Stdio}, io::{ErrorKind,Write}};
use uuid::Uuid;

#[derive(Clone)]
pub(super) struct Snapshot {
    pub files: Vec<(String,String)>,
    pub digest:String,
    dir:PathBuf,
    base:String,
    tree:String,
    // Frozen index-info records, parallel to files. No later selection rereads working files.
    records:Vec<String>,
}

pub(super) fn snapshot(dir:&Path,base:&str)->Result<Snapshot>{
    let tip=head(dir)?;
    let index=Index(std::env::temp_dir().join(format!("draftway-snapshot-{}",Uuid::new_v4())));
    let source=git(dir,&["rev-parse","--path-format=absolute","--git-path","index"])?;
    fs::copy(source,&index.0).map_err(err)?;
    let indexed=|args:&[&str]|run(git_cmd(dir).env("GIT_INDEX_FILE",&index.0).args(args));
    if !indexed(&["ls-files","-u","-z"])?.is_empty(){return Err("工作树有未解决的冲突。".into());}
    let staged=indexed(&["write-tree"])?;
    let status=git(dir,&["status","--porcelain=v1","--no-renames","--untracked-files=all","-z"])?;
    let mut total=0u64;
    for entry in status.split_terminator('\0'){
        let path=entry.get(3..).ok_or("无法识别改动路径")?;
        if let Ok(meta)=fs::symlink_metadata(dir.join(path)){
            total=total.saturating_add(meta.len());
            if total>64*1024*1024||!meta.is_file(){return Err(format!("无法自动审查目录、链接或超过 64 MB 的改动：{path}"));}
        }
    }
    indexed(&["add","--all","--","."])?;
    let tree=indexed(&["write-tree"])?;
    let list=git(dir,&["diff","--raw","--no-abbrev","--no-ext-diff","--no-renames","-z",base,&tree,"--"])?;
    let mut entries=list.split_terminator('\0');
    let mut files=vec![];
    let mut records=vec![];
    let mut blobs=String::new();
    while let Some(item)=entries.next(){
        let cols:Vec<_>=item.trim_start_matches(':').split_whitespace().collect();
        let path=entries.next().ok_or("改动路径不完整")?;
        if files.len()>=500||cols.len()!=5||!matches!(cols[4],"A"|"M"|"D")||
            cols[..2].iter().any(|m|!matches!(*m,"000000"|"100644"|"100755"))||
            !Path::new(path).components().all(|component|matches!(component,std::path::Component::Normal(_))){
            return Err(format!("工作树包含特殊文件或改动超过 500 个文件，请先处理：{path}"));
        }
        for i in 0..2{
            if cols[i]!="000000"{
                blobs.push_str(cols[i+2]);
                blobs.push('\n');
            }
        }
        let mode=if cols[4]=="D"{"0"}else{cols[1]};
        records.push(format!("{mode} {}\t{path}\0",cols[3]));
        files.push((path.into(),cols[4].into()));
    }
    if !blobs.is_empty(){
        let output=with_input(dir,&["cat-file","--batch-check=%(objectsize)"],blobs.as_bytes())?;
        let sizes=String::from_utf8(output).map_err(err)?;
        let mut bytes=0u64;
        if sizes.lines().count()!=blobs.lines().count(){return Err("无法获取文件大小。".into());}
        for size in sizes.lines(){
            bytes=bytes.saturating_add(size.parse::<u64>().map_err(err)?);
            if bytes>64*1024*1024{return Err("变更前后文件合计超过 64 MB，请拆分后再审查。".into());}
        }
    }
    if head(dir)?!=tip{return Err("审查期间分支发生变化，请刷新。".into());}
    // A partial application advances the baseline without changing the worker's own tree.
    Ok(Snapshot{dir:dir.into(),base:base.into(),digest:format!("{tip}.{staged}.{tree}.{base}"),files,tree,records})
}

// Drain both output pipes concurrently with the input writer. A large patch or
// many diagnostics can otherwise block Git while we are still writing stdin.
fn with_input(dir:&Path,args:&[&str],data:&[u8])->Result<Vec<u8>>{
    command_with_input(git_cmd(dir).args(args),data)
}
fn command_with_input(cmd:&mut Command,data:&[u8])->Result<Vec<u8>>{
    let mut child=cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(err)?;
    let mut stdin=child.stdin.take().ok_or("Git 未建立输入管道")?;
    std::thread::scope(|scope|{
        let writer=scope.spawn(move||stdin.write_all(data));
        let output=child.wait_with_output().map_err(err)?;
        let result=writer.join().map_err(|_|"写入 Git 失败")?;
        if !output.status.success(){
            return Err(String::from_utf8_lossy(&output.stderr).chars().take(800).collect());
        }
        result.map_err(err)?;
        Ok(output.stdout)
    })
}

impl Snapshot{
    /// Project a previously reviewed tree onto an exact subset. Feeding object IDs
    /// rather than a set of pathspecs keeps glob characters and prefix paths literal.
    pub(super) fn select(&self, paths: Option<&[String]>) -> Result<Snapshot> {
        let Some(paths) = paths else { return Ok(self.clone()) };
        if paths.is_empty() || paths.len() > self.files.len() {
            return Err("请选择审查清单中的文件。".into());
        }
        let chosen: HashSet<&str> = paths.iter().map(String::as_str).collect();
        if chosen.len() != paths.len() {
            return Err("选择的文件有重复，请重新选择。".into());
        }
        let mut files = Vec::with_capacity(chosen.len());
        let mut records = Vec::with_capacity(chosen.len());
        for (file, record) in self.files.iter().zip(&self.records) {
            if chosen.contains(file.0.as_str()) {
                files.push(file.clone());
                records.push(record.clone());
            }
        }
        if files.len() != chosen.len() {
            return Err("所选路径不在本次审查中，请刷新。".into());
        }
        if files.len() == self.files.len() { return Ok(self.clone()); }

        let index = Index(std::env::temp_dir().join(format!("draftway-select-{}", Uuid::new_v4())));
        let mut cmd = git_cmd(&self.dir);
        cmd.env("GIT_INDEX_FILE", &index.0);
        run(cmd.args(["read-tree", &self.base]))?;
        // Remove entries before adding replacements, including any file/directory changes.
        let mut input = Vec::new();
        for deleted in [true, false] {
            for (file, record) in files.iter().zip(&records) {
                if (file.1 == "D") == deleted { input.extend_from_slice(record.as_bytes()); }
            }
        }
        command_with_input(git_cmd(&self.dir).env("GIT_INDEX_FILE", &index.0)
            .args(["update-index", "-z", "--index-info"]), &input)?;
        let tree = run(git_cmd(&self.dir).env("GIT_INDEX_FILE", &index.0).arg("write-tree"))?;
        let changed = git(&self.dir, &["diff", "--name-status", "--no-renames", "--no-ext-diff",
            "-z", &self.base, &tree, "--"])?;
        let expected = files.iter().flat_map(|(path, kind)| [kind.as_str(), path.as_str()]);
        if !changed.split_terminator('\0').eq(expected) {
            return Err("所选变更还会影响其他路径，请先处理文件与目录的冲突。".into());
        }
        Ok(Snapshot {
            dir: self.dir.clone(), base: self.base.clone(), digest: self.digest.clone(),
            tree, files, records,
        })
    }

    /// Only create an immutable object. The host owns ref retention and the
    /// transition to this baseline once the original directory accepts the patch.
    pub(super) fn checkpoint(&self, parent: &str) -> Result<String> {
        if self.files.is_empty() { return Err("没有新的可应用改动。".into()); }
        run(git_cmd(&self.dir)
            .env("GIT_AUTHOR_NAME","Draftway").env("GIT_AUTHOR_EMAIL","snapshot@draftway.invalid")
            .env("GIT_COMMITTER_NAME","Draftway").env("GIT_COMMITTER_EMAIL","snapshot@draftway.invalid")
            .args(["commit-tree", &self.tree, "-p", parent, "-m", "Draftway applied files"]))
    }

    fn patch_bytes(&self,path:Option<&str>)->Result<Vec<u8>>{
        let mut cmd=git_cmd(&self.dir);
        cmd.args(["--literal-pathspecs","diff","--no-color","--no-textconv","--no-ext-diff","--no-renames","--full-index",
            "--src-prefix=a/","--dst-prefix=b/"]);
        if path.is_none(){cmd.arg("--binary");}
        cmd.args([&self.base,&self.tree,"--"]);
        if let Some(name)=path{cmd.arg(name);}
        let output=cmd.output().map_err(err)?;
        if !output.status.success(){return Err(String::from_utf8_lossy(&output.stderr).into_owned());}
        Ok(output.stdout)
    }
    pub fn diff(&self,path:&str)->Result<String>{
        if !self.files.iter().any(|(name,_)|name==path){return Err("所选文件不在审查清单内。".into());}
        let bytes=self.patch_bytes(Some(path))?;
        if bytes.len()>2_000_000{return Err("文件差异过大，请在工作树内查看。".into());}
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
    fn apply_patch(&self,target:&Path,bytes:&[u8],dry:bool)->Result<()>{
        let mut args=vec!["apply","--whitespace=nowarn","--binary"];
        if dry{args.push("--check");}
        args.push("-");
        with_input(target,&args,bytes).map(|_|())
    }
    fn verify(&self,target:&Path,patch:&[u8])->Result<()>{
        // The final file can be absent even when an ancestor redirects writes
        // to a symlink or a Windows directory junction outside the project.
        let root = target.canonicalize().map_err(err)?;
        let mut checked = HashSet::new();
        for (path, _) in &self.files {
            for parent in Path::new(path).ancestors().skip(1) {
                if parent.as_os_str().is_empty() || !checked.insert(parent) { break; }
                let folder = root.join(parent);
                match fs::symlink_metadata(&folder) {
                    Ok(meta) if meta.is_dir() && folder.canonicalize().map_err(err)? == folder => (),
                    Err(e) if e.kind() == ErrorKind::NotFound => (),
                    _ => return Err(format!("原目录中 {path} 的上级目录已移动或重定向，请先检查。")),
                }
            }
        }
        // New files applied in a prior round are still untracked by the user's
        // index. Compare disk contents to our checkpoint through a private one.
        let index = Index(std::env::temp_dir().join(format!("draftway-verify-{}", Uuid::new_v4())));
        let indexed = |args: &[&str]| run(git_cmd(target).env("GIT_INDEX_FILE", &index.0).args(args));
        indexed(&["read-tree", &self.base])?;
        // Limit disk comparisons to reviewed paths. A fresh private index has no stat
        // cache, so diffing the entire tree would re-read every file in a large repo.
        let prefix = ["--literal-pathspecs", "diff", "--name-only", "--no-renames",
            "--no-ext-diff", "-z", &self.base, "--"];
        let mut args = prefix.to_vec();
        let mut length = 0;
        let mut modified = HashSet::new();
        let mut compare = |args: &[&str]| -> Result<()> {
            let changes = indexed(args)?;
            modified.extend(changes.split_terminator('\0').map(str::to_lowercase));
            Ok(())
        };
        for (path, _) in &self.files {
            let extra = path.encode_utf16().count() + 3;
            if length > 0 && length + extra > 16000 {
                compare(&args)?;
                args.truncate(prefix.len());
                length = 0;
            }
            args.push(path.as_str());
            length += extra;
        }
        if length > 0 { compare(&args)?; }
        for (path,kind) in &self.files{
            let file=target.join(path);
            match fs::symlink_metadata(&file) {
                Ok(_) if kind == "A" => return Err(format!("原目录已存在 {path}，未覆盖。")),
                Ok(meta) if !meta.is_file() => return Err(format!("原目录的 {path} 不是普通文件，已停止应用。")),
                Ok(_) => (),
                Err(e) if kind == "A" && e.kind() == ErrorKind::NotFound => (),
                Err(_) => return Err(format!("无法确认原目录中 {path} 的状态，已停止应用。")),
            }
            if modified.contains(&path.to_lowercase()){
                return Err(format!("原目录中 {path} 与基线不同，未覆盖。"));
            }
        }
        self.apply_patch(target,patch,true)
    }
    pub fn check(&self,target:&Path)->Result<()>{self.verify(target,&self.patch_bytes(None)?)}
    pub fn apply(&self,target:&Path)->Result<()>{
        let patch=self.patch_bytes(None)?;
        self.verify(target,&patch)?;
        self.apply_patch(target,&patch,false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_freezes_exact_paths_and_does_not_advance_head_or_index() {
        let dir = std::env::temp_dir().join(format!("dw-select-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]).unwrap();
        git(&dir, &["config", "core.autocrlf", "false"]).unwrap();
        let literal = "文 件/例[1].txt";
        let sibling = "文 件/例1.txt";
        let removed = "旧.md";
        fs::create_dir(dir.join("文 件")).unwrap();
        for path in [literal, sibling, removed] {
            fs::write(dir.join(path), "before\n").unwrap();
        }
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["-c", "user.name=Fixture", "-c", "user.email=fixture@draftway.invalid",
            "commit", "--no-gpg-sign", "-qm", "baseline"]).unwrap();
        let base = head(&dir).unwrap();
        fs::write(dir.join(literal), "reviewed\n").unwrap();
        fs::write(dir.join(sibling), "sibling\n").unwrap();
        fs::remove_file(dir.join(removed)).unwrap();
        git(&dir, &["add", "--", sibling]).unwrap();
        let index = fs::read(dir.join(".git/index")).unwrap();
        let frozen = snapshot(&dir, &base).unwrap();
        fs::write(dir.join(literal), "later\n").unwrap();
        fs::write(dir.join(removed), "restored\n").unwrap();

        for invalid in [vec![], vec![literal.into(), literal.into()], vec!["文 件".into()],
            vec!["文 件/*.txt".into()], vec!["../outside".into()]] {
            assert!(frozen.select(Some(&invalid)).is_err());
        }
        let selected = frozen.select(Some(&[removed.into(), literal.into()])).unwrap();
        let checkpoint = selected.checkpoint(&base).unwrap();
        assert_eq!(git(&dir, &["show", &format!("{checkpoint}:{literal}")]).unwrap(), "reviewed");
        assert_eq!(git(&dir, &["show", &format!("{checkpoint}:{sibling}")]).unwrap(), "before");
        assert!(git(&dir, &["cat-file", "-e", &format!("{checkpoint}:{removed}")]).is_err());
        assert_eq!(git(&dir, &["rev-parse", &format!("{checkpoint}^")]).unwrap(), base);
        assert_eq!(head(&dir).unwrap(), base);
        assert_eq!(fs::read(dir.join(".git/index")).unwrap(), index);
        assert_eq!(fs::read_to_string(dir.join(literal)).unwrap(), "later\n");
        assert_eq!(fs::read_to_string(dir.join(removed)).unwrap(), "restored\n");
        if let (Ok(temp), Ok(owned)) = (std::env::temp_dir().canonicalize(), dir.canonicalize()) {
            if owned.parent() == Some(temp.as_path()) && owned.file_name() == dir.file_name() {
                let _ = fs::remove_dir_all(owned);
            }
        }
    }
}
