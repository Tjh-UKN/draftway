//! Built-in plugin. Only the host talks to the two fixed API origins.
mod platform;
pub(crate) use platform::credential;
pub mod threads;
use crate::{
    background::Background,
    store::{error, Result, Store},
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::Emitter;

#[derive(Clone, Serialize, Deserialize, Default)]
struct Check {
    name: String,
    status: String,
    url: String,
    verified: bool,
}
#[derive(Clone, Serialize, Deserialize, Default)]
struct Pull {
    platform: String,
    repo: String,
    number: u64,
    url: String,
    title: String,
    updated: String,
    state: String,
    draft: bool,
    head: String,
    branch: String,
    base: String,
    additions: Option<u64>,
    deletions: Option<u64>,
    files: Option<u64>,
    comments: Option<u64>,
    ci: String,
    total: u64,
    checks: Vec<Check>,
    progress: String,
    gates: Vec<String>,
    labels: Vec<String>,
    warning: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
struct Source {
    login: String,
    at: i64,
    error: String,
    pulls: Vec<Pull>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Snapshot {
    enabled: bool,
    sources: HashMap<String, Source>,
    #[serde(default)]
    links: HashMap<String, Vec<String>>,
    #[serde(skip)]
    generation: u64,
    #[serde(default, skip_deserializing)]
    busy: bool,
    #[serde(default, skip_deserializing)]
    revision: u64,
    #[serde(default, skip_deserializing)]
    error: String,
}
impl Default for Snapshot {
    fn default() -> Self {
        Self {
            enabled: true,
            sources: HashMap::new(),
            links: HashMap::new(),
            generation: 0,
            busy: false,
            revision: 0,
            error: String::new(),
        }
    }
}
fn changes(old: &Source, next: &Source) -> Vec<(String, String, String)> {
    if old.login != next.login || old.at == 0 {
        return vec![];
    }
    let index: HashMap<_, _> = old.pulls.iter().map(|p| (&p.url, p)).collect();
    let mut notices = vec![];
    for p in &next.pulls {
        let message = match index.get(&p.url) {
            None if p.state == "open" => "新建 PR".into(),
            Some(prev) if p.state != prev.state => match p.state.as_str() {
                "merged" => "已合入",
                "closed" => "已关闭",
                _ => "重新打开",
            }
            .into(),
            Some(prev) if p.state == "open" => {
                if prev.head != p.head && !p.head.is_empty() {
                    "有新提交".into()
                } else if (prev.ci != p.ci
                    || prev.checks.first().map(|c| &c.url) != p.checks.first().map(|c| &c.url))
                    && ["失败", "取消", "通过"].contains(&p.ci.as_str())
                {
                    format!(
                        "{}{}",
                        if p.checks.iter().any(|c| !c.verified) {
                            "最近运行（版本未确认）"
                        } else {
                            "CI "
                        },
                        p.ci
                    )
                } else if p.progress != prev.progress
                    && !p.progress.is_empty()
                    && !prev.progress.is_empty()
                {
                    p.progress.clone()
                } else if p.gates != prev.gates && !p.gates.is_empty() {
                    p.gates.join(" · ")
                } else if p.comments > prev.comments && prev.comments.is_some() {
                    "有新评论".into()
                } else {
                    continue;
                }
            }
            _ => continue,
        };
        notices.push((
            p.url.clone(),
            format!("{} #{} · {message}", p.repo, p.number),
            p.title.clone(),
        ));
    }
    notices
}
pub struct Monitor {
    store: Arc<Store>,
    background: Arc<Background>,
    state: Mutex<Snapshot>,
    app: tauri::AppHandle,
    generation: AtomicU64,
    stopped: AtomicBool,
}
impl Monitor {
    fn save(&self, s: &Snapshot) -> Result<()> {
        self.store.write_db()?.execute("INSERT INTO metadata(key,value) VALUES('pr-monitor-v1',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[serde_json::to_string(s).map_err(error)?]).map_err(error)?;
        Ok(())
    }
    fn publish(&self, s: &mut Snapshot) {
        s.revision += 1;
        let _ = self.app.emit_to("main", "pr-monitor-changed", &*s);
    }
    pub fn start(
        app: tauri::AppHandle,
        store: Arc<Store>,
        background: Arc<Background>,
    ) -> Arc<Self> {
        let saved = store
            .db
            .lock()
            .map_err(error)
            .and_then(|db| {
                db.query_row(
                    "SELECT value FROM metadata WHERE key='pr-monitor-v1'",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(error)
            })
            .and_then(|v| {
                v.map(|raw| serde_json::from_str::<Snapshot>(&raw).map_err(error))
                    .transpose()
            });
        let state = match saved {
            Ok(v) => v.unwrap_or_default(),
            Err(e) => Snapshot {
                enabled: false,
                error: format!("无法载入 PR 缓存 · {e}"),
                ..Default::default()
            },
        };
        let host = Arc::new(Self {
            app,
            store,
            background,
            state: Mutex::new(state),
            generation: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
        });
        let worker = host.clone();
        std::thread::spawn(move || {
            while !worker.stopped.load(Ordering::Relaxed) {
                let _ = worker.refresh();
                std::thread::sleep(Duration::from_secs(300));
            }
        });
        host
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release)
    }
    fn refresh(self: &Arc<Self>) -> Result<()> {
        let mut s = self.state.lock().map_err(error)?;
        if !s.enabled || s.busy || self.store.maintenance.load(Ordering::SeqCst) {
            return Ok(());
        }
        let generation = s.generation;
        s.busy = true;
        s.error.clear();
        self.publish(&mut s);
        drop(s);
        let host = self.clone();
        std::thread::spawn(move || {
            let active = || {
                !host.stopped.load(Ordering::Acquire)
                    && host.generation.load(Ordering::Acquire) == generation
                    && !host.store.maintenance.load(Ordering::SeqCst)
            };
            std::thread::scope(|scope| {
                for name in ["GitHub", "GitCode"] {
                    let monitor = &host;
                    let check = &active;
                    scope.spawn(move || {
                        let result = if name == "GitHub" {
                            platform::github(check)
                        } else {
                            platform::gitcode(check)
                        };
                        let Ok(mut state) = monitor.state.lock() else {
                            return;
                        };
                        if !check() {
                            return;
                        }
                        let mut next = state.clone();
                        let source = next.sources.entry(name.into()).or_default();
                        let mut notices = vec![];
                        match result {
                            Ok((login, pulls)) => {
                                let new = Source {
                                    login,
                                    pulls,
                                    at: chrono::Utc::now().timestamp_millis(),
                                    error: String::new(),
                                };
                                notices = changes(source, &new);
                                *source = new;
                            }
                            Err(e) => source.error = e,
                        }
                        if let Err(e) = monitor.save(&next) {
                            state.error = e
                        } else {
                            *state = next;
                            if !notices.is_empty() {
                                if let Err(e) = monitor.background.pr_notices(notices) {
                                    state.error = e
                                }
                            }
                        }
                        monitor.publish(&mut state);
                    });
                }
            });
            if let Ok(mut s) = host.state.lock() {
                if s.generation == generation {
                    s.busy = false;
                    host.publish(&mut s);
                }
            };
        });
        Ok(())
    }
}
#[tauri::command]
pub fn pr_link(
    state: tauri::State<'_, Arc<Monitor>>,
    url: String,
    session: String,
    link: bool,
) -> Result<()> {
    let mut s = state.state.lock().map_err(error)?;
    if !s.enabled
        || session.len() > 256
        || session.is_empty()
        || !s
            .sources
            .values()
            .any(|v| v.pulls.iter().any(|p| p.url == url))
    {
        return Err("PR 或会话无效".into());
    }
    let mut next = s.clone();
    let list = next.links.entry(url).or_default();
    list.retain(|id| id != &session);
    if link {
        list.push(session)
    }
    state.save(&next)?;
    *s = next;
    state.publish(&mut s);
    Ok(())
}
#[tauri::command]
pub async fn pr_files(
    state: tauri::State<'_, Arc<Monitor>>,
    url: String,
) -> Result<serde_json::Value> {
    let p = {
        let s = state.state.lock().map_err(error)?;
        if !s.enabled {
            return Err("已停用".into());
        }
        s.sources
            .values()
            .flat_map(|v| &v.pulls)
            .find(|p| p.url == url)
            .cloned()
            .ok_or("未找到 PR")?
    };
    tauri::async_runtime::spawn_blocking(move || platform::files(p))
        .await
        .map_err(error)?
}
#[tauri::command]
pub fn pr_monitor(
    state: tauri::State<'_, Arc<Monitor>>,
    enabled: Option<bool>,
    refresh: Option<bool>,
) -> Result<Snapshot> {
    let monitor = state.inner();
    if let Some(enabled) = enabled {
        let mut s = monitor.state.lock().map_err(error)?;
        if enabled != s.enabled {
            let mut next = s.clone();
            next.enabled = enabled;
            next.busy = false;
            next.error.clear();
            monitor.save(&next)?;
            next.generation = monitor.generation.fetch_add(1, Ordering::AcqRel) + 1;
            *s = next;
            monitor.publish(&mut s);
        }
    }
    if refresh == Some(true) || enabled == Some(true) {
        monitor.refresh()?
    }
    let s = monitor.state.lock().map_err(error)?.clone();
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn baseline_and_state_transitions() {
        let mut p = Pull {
            url: "url".into(),
            state: "open".into(),
            ci: "进行中".into(),
            ..Default::default()
        };
        let mut src = Source {
            login: "a".into(),
            at: 1,
            pulls: vec![p.clone()],
            ..Default::default()
        };
        assert!(changes(&Source::default(), &src).is_empty());
        assert!(changes(&src, &src).is_empty());
        let old = src.clone();
        p.ci = "失败".into();
        src.pulls[0] = p;
        assert_eq!(changes(&old, &src).len(), 1);
        src.pulls[0].state = "merged".into();
        assert!(changes(&old, &src)[0].1.contains("已合入"));
        src.login = "other".into();
        assert!(changes(&old, &src).is_empty());
    }
    #[test]
    #[ignore = "uses local read-only credentials and live APIs"]
    fn live() {
        for name in ["GitCode", "GitHub"] {
            let (_, pulls) = if name == "GitCode" {
                platform::gitcode(&|| true)
            } else {
                platform::github(&|| true)
            }
            .unwrap();
            let open: Vec<_> = pulls.iter().filter(|p| p.state == "open").collect();
            eprintln!(
                "{} total={} open={} checks={} warnings={:?}",
                name,
                pulls.len(),
                open.len(),
                open.iter().map(|p| p.total).sum::<u64>(),
                open.iter().flat_map(|p| &p.warning).collect::<Vec<_>>()
            );
            assert!(!open.is_empty());
            let detail = platform::files(open[0].clone()).unwrap();
            assert!(detail["files"]
                .as_array()
                .is_some_and(|items| !items.is_empty()));
            assert!(open
                .iter()
                .all(|p| !p.head.is_empty() && !p.repo.is_empty() && !p.progress.is_empty()));
        }
    }
}
