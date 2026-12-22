use super::*;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Barrier},
    thread,
};

const COUNT: usize = 10;
const SHARED: &str = "shared.txt";
const BASE: &str = "baseline\n";

// The fixture owns the repository, every worktree and the SQLite session store.
// Never run a Git command in the development checkout, even on a failed assertion.
struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("dw-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn open(&self) -> Arc<AgentHost> {
        AgentHost::open(self.0.join("agents"), Arc::new(|_| {})).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let (Ok(temp), Ok(dir)) = (std::env::temp_dir().canonicalize(), self.0.canonicalize()) {
            if dir.parent() == Some(temp.as_path()) && dir.file_name() == self.0.file_name() {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }
}

fn fixture_git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .args(args)
        .output()
        .expect("Git is required to test real worktrees");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn private_path(index: usize) -> String {
    format!("worker-{index}.txt")
}

fn assert_original(repo: &Path, head: &str) {
    assert_eq!(fixture_git(repo, &["rev-parse", "HEAD"]), head);
    assert_eq!(fixture_git(repo, &["status", "--porcelain", "-uall"]), "");
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), BASE);
    for index in 0..COUNT {
        assert!(!repo.join(private_path(index)).exists());
    }
}

fn init_repo(fixture: &Fixture) -> PathBuf {
    let repo = fixture.0.join("source repo");
    fs::create_dir(&repo).unwrap();
    fixture_git(&repo, &["init", "-q", "-b", "main"]);
    for (key, value) in [
        ("user.name", "Draftway Fixture"),
        ("user.email", "fixture@example.invalid"),
        ("core.autocrlf", "false"),
        ("core.hooksPath", ".unused-hooks"),
        ("commit.gpgSign", "false"),
    ] {
        fixture_git(&repo, &["config", "--local", key, value]);
    }
    fs::write(repo.join(SHARED), BASE).unwrap();
    fixture_git(&repo, &["add", "--", SHARED]);
    fixture_git(&repo, &["commit", "-qm", "fixture baseline"]);
    repo
}

fn make_workers(count: usize) -> Vec<Worker> {
    (0..count)
        .map(|index| Worker {
            id: uuid::Uuid::new_v4().to_string(),
            title: format!("Worker {index}"),
            backend: "codex".into(),
        })
        .collect()
}

#[test]
fn tracked_snapshot_includes_staged_and_later_edits_without_touching_source_index() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let cwd = Some(repo.to_string_lossy().into_owned());
    fs::write(repo.join(SHARED), "staged edit\n").unwrap();
    fs::write(repo.join("new.txt"), "staged new file\n").unwrap();
    fs::write(repo.join("only-staged.txt"), "staged only\n").unwrap();
    fixture_git(&repo, &["add", "--", SHARED, "new.txt", "only-staged.txt"]);
    fs::write(repo.join(SHARED), "local work after staging\n").unwrap();
    fs::write(repo.join("new.txt"), "edited after adding\n").unwrap();
    fs::write(repo.join("untracked.txt"), "local only\n").unwrap();
    let index = repo.join(".git/index");
    let before = fs::read(&index).unwrap();
    let staged = fixture_git(&repo, &["ls-files", "--stage", "-z"]);
    let probe = host.probe_tree("w", cwd.clone()).unwrap();
    assert_eq!((probe.tracked, probe.untracked), (3, 1));
    let sessions = host
        .prepare_trees("w", cwd, "tracked", &probe.head, make_workers(2), false)
        .unwrap();
    assert_eq!(sessions.len(), 2);
    for session in &sessions {
        let dir = Path::new(&session.cwd);
        assert_eq!(fs::read_to_string(dir.join(SHARED)).unwrap(), "local work after staging\n");
        assert_eq!(fs::read_to_string(dir.join("new.txt")).unwrap(), "edited after adding\n");
        assert_eq!(fs::read_to_string(dir.join("only-staged.txt")).unwrap(), "staged only\n");
        assert!(!dir.join("untracked.txt").exists());
        assert!(host.review_tree(&session.id).unwrap().clean);
    }
    assert_eq!(fs::read(&index).unwrap(), before);
    let session = &sessions[0];
    fs::write(Path::new(&session.cwd).join(SHARED), "local work after staging\nworker edit\n").unwrap();
    let review = host.review_tree(&session.id).unwrap();
    assert_eq!(review.files.len(), 1);
    assert_eq!(review.files[0].path, SHARED);
    assert!(review.conflict.is_none(), "{:?}", review.conflict);
    host.apply_tree(&session.id, &review.digest).unwrap();
    assert_eq!(fs::read(&index).unwrap(), before);
    assert_eq!(fixture_git(&repo, &["ls-files", "--stage", "-z"]), staged);
    assert_eq!(fixture_git(&repo, &["rev-parse", "HEAD"]), probe.head);
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "local work after staging\nworker edit\n");
    assert_eq!(fs::read_to_string(repo.join("new.txt")).unwrap(), "edited after adding\n");
    assert_eq!(fs::read_to_string(repo.join("untracked.txt")).unwrap(), "local only\n");
    host.shutdown();
}

fn git_inventory(repo: &Path) -> (String, String) {
    (
        fixture_git(repo, &["worktree", "list", "--porcelain"]),
        fixture_git(repo, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
    )
}

#[test]
fn parallel_node_binding_survives_restart_and_routes_reports_to_the_selected_node() {
    use crate::{native_agents::Run, workspace_state, workspace_tools};
    use serde_json::json;

    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let store = Arc::new(Store::open(fixture.0.clone()).unwrap());
    workspace_state::save(&store, &json!({
        "version": 2, "activeId": "w", "spaces": [
            {"id":"w", "name":"Work", "cwd":repo, "nodes":[
                {"id":"root","parentId":null}, {"id":"analysis","parentId":"root"}
            ], "dock":{}},
            {"id":"other", "name":"Other", "nodes":[{"id":"foreign","parentId":null}], "dock":{}}
        ], "sessions":[], "runs":[], "artifacts":[], "notices":[]
    })).unwrap();
    let host = fixture.open();
    let head = fixture_git(&repo, &["rev-parse", "HEAD"]);
    let inventory = git_inventory(&repo);
    let prepare = |node: &str| host.prepare_bound_trees(
        "w", Some(display_path(&repo)), "head", &head, make_workers(2),
        Some((store.as_ref(), node)), false,
    );
    for invalid in ["", "missing", "foreign"] {
        assert!(prepare(invalid).is_err());
    }
    assert_eq!(git_inventory(&repo), inventory);
    assert!(!fixture.0.join("worktrees").exists());
    assert!(host.list().unwrap().is_empty());

    let sessions = prepare("analysis").unwrap();
    assert_eq!(sessions.len(), 2);
    assert!(sessions.iter().all(|s| s.node_id.as_deref() == Some("analysis")));
    host.shutdown();
    drop(host);

    let restored = fixture.open();
    restored.configure_materials(store.clone());
    for s in &sessions {
        assert_eq!(restored.session(&s.id).unwrap().node_id.as_deref(), Some("analysis"));
    }
    // No corresponding renderer session is present. Both the workspace context and
    // the automatic report snapshot must use the durable native node binding.
    let worker = &sessions[0];
    restored.update(&worker.id, |s| s.runs.push(Run::start("run".into(), 1, None))).unwrap();
    let scope = workspace_tools::call(&store, &worker.id, "northstar_workspace_read", &json!({})).unwrap();
    assert_eq!(scope["sessionNodeId"], "analysis");
    fs::write(Path::new(&worker.cwd).join("report.md"), "Bound report").unwrap();
    restored.update(&worker.id, |s| s.runs[0].state = "succeeded".into()).unwrap();
    let state = workspace_state::load(&store).unwrap().unwrap();
    let nodes = &state["spaces"][0]["nodes"];
    assert!(nodes[0]["materials"].as_array().is_none_or(Vec::is_empty));
    let reports = nodes[1]["materials"].as_array().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["title"], "report.md");
    assert!(reports[0]["target"].as_str().unwrap().contains(".draftway-snapshots"));
    assert!(state["spaces"][1]["nodes"][0]["materials"].as_array().is_none_or(Vec::is_empty));
    restored.shutdown();
}

#[test]
fn second_worker_path_collision_rolls_back_batch_and_preserves_existing_files() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let cwd = Some(repo.to_string_lossy().into_owned());
    let head = host.probe_tree("w", cwd.clone()).unwrap().head;
    let before = git_inventory(&repo);
    let workers = make_workers(3);
    let paths: Vec<_> = workers.iter().map(|w| host.managed_dir("w", &w.id).unwrap()).collect();
    fs::create_dir_all(&paths[1]).unwrap();
    let marker = paths[1].join("keep.txt");
    fs::write(&marker, "not a managed checkout\n").unwrap();
    assert!(host.prepare_trees("w", cwd, "head", &head, workers, false).is_err());
    assert!(!paths[0].exists());
    assert!(!paths[2].exists());
    assert_eq!(fs::read_to_string(&marker).unwrap(), "not a managed checkout\n");
    assert_eq!(git_inventory(&repo), before);
    assert_original(&repo, &head);
    assert!(host.list().unwrap().is_empty());
    host.shutdown();
    drop(host);
    let restored = fixture.open();
    assert!(restored.list().unwrap().is_empty());
    restored.shutdown();
}

#[test]
fn changed_head_since_probe_rejects_entire_batch_even_if_files_are_identical() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let cwd = Some(repo.to_string_lossy().into_owned());
    let probe = host.probe_tree("w", cwd.clone()).unwrap();
    assert!(probe.git);
    fixture_git(&repo, &["commit", "--allow-empty", "-qm", "new head, same tree"]);
    let current = fixture_git(&repo, &["rev-parse", "HEAD"]);
    assert_ne!(current, probe.head);
    let before = git_inventory(&repo);
    let workers = make_workers(2);
    let paths: Vec<_> = workers.iter().map(|w| host.managed_dir("w", &w.id).unwrap()).collect();
    assert!(host.prepare_trees("w", cwd, "head", &probe.head, workers, false).is_err());
    assert!(paths.iter().all(|path| !path.exists()));
    assert_eq!(git_inventory(&repo), before);
    assert_original(&repo, &current);
    assert!(host.list().unwrap().is_empty());
    host.shutdown();
}

#[test]
fn ten_parallel_worktrees_isolate_writes_and_reject_stale_or_conflicting_reviews() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let head = fixture_git(&repo, &["rev-parse", "HEAD"]);
    let host = fixture.open();
    let workers = make_workers(COUNT);
    let sessions = host
        .prepare_trees("w", Some(repo.to_string_lossy().into_owned()), "head", &head, workers, false)
        .unwrap();
    assert_eq!(sessions.len(), COUNT);
    let root = fixture.0.canonicalize().unwrap();
    let original = repo.canonicalize().unwrap();
    let paths: Vec<_> = sessions
        .iter()
        .map(|s| fs::canonicalize(&s.cwd).unwrap())
        .collect();
    assert_eq!(paths.iter().collect::<HashSet<_>>().len(), COUNT);
    for path in &paths {
        assert!(path.starts_with(&root) && !path.starts_with(&original));
        assert_eq!(fs::read_to_string(path.join(SHARED)).unwrap(), BASE);
    }

    // The workers do real concurrent IO with a synchronized start, not provider calls.
    let start = Barrier::new(COUNT);
    thread::scope(|scope| {
        for (index, path) in paths.iter().enumerate() {
            let start = &start;
            scope.spawn(move || {
                start.wait();
                fs::write(path.join(SHARED), format!("worker {index}\n")).unwrap();
                fs::write(path.join(private_path(index)), format!("private {index}\n")).unwrap();
            });
        }
    });
    assert_original(&repo, &head);
    for (index, path) in paths.iter().enumerate() {
        assert_eq!(fs::read_to_string(path.join(SHARED)).unwrap(), format!("worker {index}\n"));
        for other in 0..COUNT {
            assert_eq!(path.join(private_path(other)).is_file(), index == other);
        }
    }

    let winner = &sessions[0].id;
    let rejected = &sessions[1].id;
    let first = host.review_tree(winner).unwrap();
    assert!(!first.clean && !first.applied && first.conflict.is_none());
    assert_eq!(first.files.len(), 2);
    let shared = first.files.iter().find(|f| f.path == SHARED).unwrap();
    assert_eq!(
        shared.overlaps.iter().collect::<HashSet<_>>(),
        sessions[1..].iter().map(|s| &s.id).collect::<HashSet<_>>()
    );
    let private = first.files.iter().find(|f| f.path == private_path(0)).unwrap();
    assert!(private.overlaps.is_empty());
    let patch = host.tree_diff(winner, &shared.path, &first.digest).unwrap();
    assert!(patch.contains("-baseline") && patch.contains("+worker 0"));

    // Change only an untracked file and keep its length unchanged. A digest of
    // the path list, status letters or tracked diff alone would miss this edit.
    fs::write(paths[0].join(private_path(0)), "revised 0\n").unwrap();
    assert!(host.apply_tree(winner, &first.digest).is_err());
    assert_original(&repo, &head);
    let current = host.review_tree(winner).unwrap();
    assert_ne!(current.digest, first.digest);
    assert!(host.remove_tree(winner, &current.digest, None).is_err());
    assert_eq!(fs::read_to_string(paths[0].join(private_path(0))).unwrap(), "revised 0\n");

    host.apply_tree(winner, &current.digest).unwrap();
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "worker 0\n");
    assert_eq!(fs::read_to_string(repo.join(private_path(0))).unwrap(), "revised 0\n");
    host.shutdown();
    drop(host);

    let restored = fixture.open();
    assert!(restored.review_tree(winner).unwrap().applied);
    let second = restored.review_tree(rejected).unwrap();
    assert!(second.conflict.is_some() && !second.applied);
    assert!(restored.apply_tree(rejected, &second.digest).is_err());
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "worker 0\n");
    assert!(!repo.join(private_path(1)).exists(), "conflict left a partial change");
    assert_eq!(fs::read_to_string(paths[1].join(SHARED)).unwrap(), "worker 1\n");

    // Revert only the last worker's two fixture writes, then verify that
    // cleanup is scoped to that worktree and leaves its siblings intact.
    let last = &sessions[COUNT - 1].id;
    let dir = &paths[COUNT - 1];
    fs::write(dir.join(SHARED), BASE).unwrap();
    fs::remove_file(dir.join(private_path(COUNT - 1))).unwrap();
    let clean = restored.review_tree(last).unwrap();
    assert!(clean.clean);
    restored.remove_tree(last, &clean.digest, None).unwrap();
    assert!(!dir.exists());
    assert!(paths[..COUNT - 1].iter().all(|path| path.join(SHARED).is_file()));
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "worker 0\n");
    restored.shutdown();
}

#[test]
fn binary_addition_deletion_and_ignored_files_are_handled_without_losing_local_work() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    fs::write(repo.join(".gitignore"), "cache/\n").unwrap();
    fixture_git(&repo, &["add", ".gitignore"]);
    fixture_git(&repo, &["commit", "-qm", "ignore generated cache"]);
    let head = fixture_git(&repo, &["rev-parse", "HEAD"]);
    let host = fixture.open();
    let sessions = host.prepare_trees("w", Some(repo.to_string_lossy().into_owned()),
        "head", &head, make_workers(2), false).unwrap();
    let session = &sessions[0];
    let dir = Path::new(&session.cwd);
    let name = "图 01[1].bin";
    let bytes = [0, 4, 5, 255, 18, 0, 78];
    fs::write(dir.join(name), bytes).unwrap();
    fs::remove_file(dir.join(SHARED)).unwrap();
    fixture_git(dir, &["add", "-A"]);
    fixture_git(dir, &["commit", "-qm", "worker changes"]);
    fs::create_dir(dir.join("cache")).unwrap();
    fs::write(dir.join("cache/ignored.txt"), "keep me").unwrap();
    let review = host.review_tree(&session.id).unwrap();
    assert_eq!(review.files.len(), 2);
    assert!(!review.clean);
    assert!(review.files.iter().any(|item| item.path == SHARED && item.status == "D"));
    assert!(host.tree_diff(&session.id, "../elsewhere", &review.digest).is_err());
    assert!(host.remove_tree(&session.id, &review.digest, None).is_err());
    assert!(host.delete(&[session.id.clone()], None).is_err());
    assert!(dir.join("cache/ignored.txt").exists());

    // Even a different branch at the same commit is not the selected destination.
    fixture_git(&repo, &["switch", "-qc", "other"]);
    assert!(host.apply_tree(&session.id, &review.digest).is_err());
    fixture_git(&repo, &["switch", "-q", "main"]);
    fs::write(repo.join(name), "local only").unwrap();
    assert!(host.apply_tree(&session.id, &review.digest).is_err());
    assert_eq!(fs::read_to_string(repo.join(name)).unwrap(), "local only");
    assert!(repo.join(SHARED).is_file());
    fs::remove_file(repo.join(name)).unwrap();
    host.apply_tree(&session.id, &review.digest).unwrap();
    assert_eq!(fs::read(repo.join(name)).unwrap(), bytes);
    assert!(!repo.join(SHARED).exists());
    assert!(!repo.join("cache").exists());
    assert_eq!(fixture_git(&repo, &["rev-parse", "HEAD"]), head);
    host.shutdown();
}

fn prepare_pair(host: &AgentHost, repo: &Path) -> Vec<AgentSession> {
    let head = fixture_git(repo, &["rev-parse", "HEAD"]);
    host.prepare_trees(
        "w", Some(repo.to_string_lossy().into_owned()), "head", &head, make_workers(2), false,
    ).unwrap()
}

#[test]
fn selected_deletion_and_literal_addition_leave_conflicting_and_unselected_paths_alone() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let sessions = prepare_pair(&host, &repo);
    let id = &sessions[0].id;
    let dir = Path::new(&sessions[0].cwd);
    let add = "图 [1].bin";
    let similar = "图 1.bin";
    let bytes = [0u8, 255, 10, 0];
    let before = git_inventory(&repo);
    let index = fs::read(repo.join(".git/index")).unwrap();

    fs::remove_file(dir.join(SHARED)).unwrap();
    fs::write(dir.join(add), bytes).unwrap();
    fs::write(dir.join(similar), "unselected").unwrap();
    fs::write(dir.join("occupied.txt"), "worker").unwrap();
    fs::write(repo.join("occupied.txt"), "local").unwrap();
    let full = host.review_tree(id).unwrap();
    assert!(full.conflict.is_some());
    let selected = [SHARED.to_owned(), add.to_owned()];
    let preview = host.review_selection(id, Some(&selected)).unwrap();
    assert_eq!(preview.files.len(), 4, "the UI must keep the complete file list");
    assert_eq!(preview.digest, full.digest);
    assert!(preview.conflict.is_none(), "{:?}", preview.conflict);
    host.apply_selection(id, &preview.digest, Some(&selected)).unwrap();

    assert!(!repo.join(SHARED).exists());
    assert_eq!(fs::read(repo.join(add)).unwrap(), bytes);
    assert!(!repo.join(similar).exists(), "a literal path matched a wildcard sibling");
    assert_eq!(fs::read_to_string(repo.join("occupied.txt")).unwrap(), "local");
    assert_eq!(fs::read_to_string(dir.join("occupied.txt")).unwrap(), "worker");
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    assert_eq!(git_inventory(&repo), before);

    let pending = host.review_tree(id).unwrap();
    assert!(!pending.applied && pending.conflict.is_some());
    assert_eq!(
        pending.files.iter().map(|file| file.path.as_str()).collect::<HashSet<_>>(),
        HashSet::from(["occupied.txt", similar]),
    );
    host.shutdown();
}

#[test]
fn partial_checkpoint_survives_restart_and_reapplies_tracked_and_new_files_incrementally() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let sessions = prepare_pair(&host, &repo);
    let id = &sessions[0].id;
    let dir = Path::new(&sessions[0].cwd);
    let before = git_inventory(&repo);
    let index = fs::read(repo.join(".git/index")).unwrap();
    let new = "new.txt";
    let deferred = "later.txt";
    fs::write(dir.join(SHARED), "first version\n").unwrap();
    fs::write(dir.join(new), "first addition\n").unwrap();
    fs::write(dir.join(deferred), "later\n").unwrap();
    let first = host.review_tree(id).unwrap();
    host.apply_selection(id, &first.digest, Some(&[SHARED.into(), new.into()])).unwrap();
    assert!(!repo.join(deferred).exists());
    host.shutdown();
    drop(host);

    let restored = fixture.open();
    let pending = restored.review_tree(id).unwrap();
    assert!(!pending.applied);
    assert_eq!(pending.files.len(), 1);
    assert_eq!(pending.files[0].path, deferred);
    // A partial application changes the baseline without changing the worker's HEAD,
    // index or files. An older confirmation must not apply the remaining work.
    assert_ne!(pending.digest, first.digest);
    assert!(restored.apply_tree(id, &first.digest).is_err());
    assert!(!repo.join(deferred).exists());
    fs::write(dir.join(SHARED), "second version\n").unwrap();
    fs::write(dir.join(new), "second addition\n").unwrap();
    let second = restored.review_tree(id).unwrap();
    assert_eq!(second.files.len(), 3);
    assert!(second.files.iter().any(|file| file.path == new && file.status == "M"));
    assert!(second.conflict.is_none(), "{:?}", second.conflict);
    let patch = restored.tree_diff(id, SHARED, &second.digest).unwrap();
    assert!(patch.contains("-first version") && patch.contains("+second version"));
    assert!(!patch.contains("-baseline"));
    // This file still isn't tracked by the source index. A local edit after
    // preview must block the entire second application, including the other paths.
    fs::write(repo.join(new), "edited locally\n").unwrap();
    assert!(restored.apply_tree(id, &second.digest).is_err());
    assert_eq!(fs::read_to_string(repo.join(new)).unwrap(), "edited locally\n");
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "first version\n");
    assert!(!repo.join(deferred).exists());
    fs::write(repo.join(new), "first addition\n").unwrap();
    restored.apply_tree(id, &second.digest).unwrap();
    assert_eq!(fs::read_to_string(repo.join(SHARED)).unwrap(), "second version\n");
    assert_eq!(fs::read_to_string(repo.join(new)).unwrap(), "second addition\n");
    assert_eq!(fs::read_to_string(repo.join(deferred)).unwrap(), "later\n");
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    assert_eq!(git_inventory(&repo), before);
    let complete = restored.review_tree(id).unwrap();
    assert!(complete.files.is_empty() && complete.applied);
    assert!(!complete.clean, "applying changes must not clean the worker's files");
    restored.shutdown();
}

#[test]
fn invalid_selections_never_fall_back_to_a_full_or_partial_apply() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let sessions = prepare_pair(&host, &repo);
    let id = &sessions[0].id;
    let dir = Path::new(&sessions[0].cwd);
    let guard = fixture.0.join("keep.txt");
    fs::write(&guard, "keep").unwrap();
    fs::write(dir.join(SHARED), "changed\n").unwrap();
    fs::write(dir.join("other.txt"), "other\n").unwrap();
    let review = host.review_tree(id).unwrap();
    assert!(review.conflict.is_none());
    let head = fixture_git(&repo, &["rev-parse", "HEAD"]);
    for paths in [
        vec![],
        vec![SHARED, SHARED],
        vec![SHARED, "missing.txt"],
        vec![SHARED, "../keep.txt"],
        vec![":(glob)*"],
    ] {
        let selected: Vec<String> = paths.into_iter().map(str::to_owned).collect();
        assert!(
            host.apply_selection(id, &review.digest, Some(&selected)).is_err(),
            "accepted invalid selection {selected:?}",
        );
        assert_eq!(fs::read_to_string(&guard).unwrap(), "keep");
        assert_original(&repo, &head);
    }
    assert_eq!(host.review_tree(id).unwrap().digest, review.digest);
    host.shutdown();
}

#[test]
fn batch_and_peer_overlap_only_count_pending_paths_after_selective_application() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let sessions = prepare_pair(&host, &repo);
    let batch = &sessions[0].worktree.as_ref().unwrap().batch;
    let first = &sessions[0].id;
    let peer = &sessions[1].id;
    let new = "both-new.txt";
    for (i, session) in sessions.iter().enumerate() {
        let dir = Path::new(&session.cwd);
        fs::write(dir.join(SHARED), format!("edit {i}\n")).unwrap();
        fs::write(dir.join(new), format!("addition {i}\n")).unwrap();
    }
    let both = [SHARED, new];
    let check_paths = |expected: &[&str]| {
        let changes = host.batch_changes(batch).unwrap();
        assert_eq!(changes.len(), 2);
        for id in [first, peer] {
            let row = changes.iter().find(|row| &row.id == id).unwrap();
            assert!(row.error.is_none(), "{:?}", row.error);
            let wanted = if id == first { expected } else { &both[..] };
            assert_eq!(
                row.paths.iter().map(String::as_str).collect::<HashSet<_>>(),
                wanted.iter().copied().collect::<HashSet<_>>(),
            );
            assert_eq!(row.paths.len(), wanted.len());
        }
    };
    check_paths(&both);
    let review = host.review_tree(first).unwrap();
    assert_eq!(review.files.len(), 2);
    assert!(review.files.iter().all(|file| file.overlaps.contains(peer)));
    host.apply_selection(first, &review.digest, Some(&[new.into()])).unwrap();
    check_paths(&[SHARED]);
    let other = host.review_tree(peer).unwrap();
    assert!(other.conflict.is_some());
    assert!(other.files.iter().find(|f| f.path == new).unwrap().overlaps.is_empty());
    assert!(other.files.iter().find(|f| f.path == SHARED).unwrap().overlaps.contains(first));
    let remaining = host.review_tree(first).unwrap();
    host.apply_tree(first, &remaining.digest).unwrap();
    check_paths(&[]);
    let other = host.review_tree(peer).unwrap();
    assert!(other.files.iter().all(|file| file.overlaps.is_empty()));
    assert!(other.conflict.is_some(), "the original still differs from the peer's baseline");
    host.shutdown();
}

#[test]
fn prior_full_apply_is_migrated_without_replaying_the_original_patch() {
    let fixture = Fixture::new();
    let repo = init_repo(&fixture);
    let host = fixture.open();
    let sessions = prepare_pair(&host, &repo);
    let first = &sessions[0];
    let cwd = Path::new(&first.cwd);
    let base = &first.worktree.as_ref().unwrap().base;
    fs::write(cwd.join("notes.md"), "revision one\n").unwrap();
    let snap = patch::snapshot(cwd, base).unwrap();
    snap.apply(&repo).unwrap();
    let legacy = snap.digest.split('.').take(3).collect::<Vec<_>>().join(".");
    host.update(&first.id, |s| s.worktree.as_mut().unwrap().applied_digest = Some(legacy)).unwrap();
    host.shutdown();
    drop(host);

    let restored = fixture.open();
    let initial = restored.review_tree(&first.id).unwrap();
    assert!(initial.applied && initial.files.is_empty());
    assert_eq!(initial.applied_count, 1);
    fs::write(cwd.join("notes.md"), "revision two\n").unwrap();
    let delta = restored.review_tree(&first.id).unwrap();
    assert_eq!(delta.files[0].status, "M");
    assert!(!delta.applied && delta.conflict.is_none());
    let diff = restored.tree_diff(&first.id, "notes.md", &delta.digest).unwrap();
    assert!(diff.contains("-revision one") && diff.contains("+revision two"));
    restored.apply_tree(&first.id, &delta.digest).unwrap();
    assert_eq!(fs::read_to_string(repo.join("notes.md")).unwrap(), "revision two\n");
    let current = restored.review_tree(&first.id).unwrap();
    assert!(current.applied && current.files.is_empty());
    assert_eq!(current.applied_count, 2);
    let tree = restored.session(&first.id).unwrap().worktree.unwrap();
    assert_eq!(fixture_git(&repo, &["rev-parse", &tree.checkpoint_ref()]), current.baseline);
    fixture_git(cwd, &["add", "notes.md"]);
    fixture_git(cwd, &["commit", "-qm", "save working branch"]);
    let clean = restored.review_tree(&first.id).unwrap();
    restored.remove_tree(&first.id, &clean.digest, None).unwrap();
    assert!(fixture_git(&repo, &["for-each-ref", "refs/draftway/checkpoints"]).is_empty());
    assert_eq!(fixture_git(&repo, &["rev-parse", "HEAD"]), *base);
    assert_eq!(fixture_git(&repo, &["show", &format!("{}:notes.md", tree.branch)]), "revision two");
    restored.shutdown();
}
