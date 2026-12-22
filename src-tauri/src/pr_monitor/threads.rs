//! Local, user-initiated lookup. Only explicit PR URLs in messages count.
//! Do not index tool output, copy message text or follow directory links.
use super::Monitor;
use crate::store::{error, Result};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{read_dir, File},
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

fn files(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    let Ok(items) = read_dir(dir) else { return };
    for entry in items.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir()
            && depth < 3
            && entry
                .file_name()
                .to_string_lossy()
                .chars()
                .all(|c| c.is_ascii_digit())
        {
            files(&path, depth + 1, out);
        } else if kind.is_file()
            && entry.file_name().to_string_lossy().starts_with("rollout-")
            && path.extension().is_some_and(|e| e == "jsonl")
        {
            out.push(path);
        }
    }
}
fn match_urls(message: &str, urls: &HashMap<String, String>, matched: &mut HashSet<String>) {
    for tail in message.to_ascii_lowercase().split("https://").skip(1) {
        let Some((path, number)) = tail
            .split_once("/merge_requests/")
            .or_else(|| tail.split_once("/pull/"))
        else {
            continue;
        };
        if !path.starts_with("github.com/") && !path.starts_with("gitcode.com/") {
            continue;
        }
        let n = number.bytes().take_while(|b| b.is_ascii_digit()).count();
        if n == 0
            || number
                .as_bytes()
                .get(n)
                .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        {
            continue;
        }
        if let Some(url) = urls.get(&format!("{path}/pull/{}", &number[..n])) {
            matched.insert(url.clone());
        }
    }
}
fn scan(urls: HashMap<String, String>) -> Result<Value> {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".codex")))
        .ok_or("找不到本机 Codex 目录")?;
    let mut titles = HashMap::new();
    if let Ok(index) = File::open(home.join("session_index.jsonl")) {
        for line in BufReader::new(index)
            .lines()
            .map_while(std::result::Result::ok)
        {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if let (Some(id), Some(title)) = (v["id"].as_str(), v["thread_name"].as_str()) {
                    titles.insert(id.to_owned(), title.chars().take(100).collect::<String>());
                }
            }
        }
    }
    let mut paths = vec![];
    files(&home.join("sessions"), 0, &mut paths);
    if paths.is_empty() {
        return Err("未找到本机 Codex 会话记录".into());
    }
    paths.sort_unstable();
    let mut result: HashMap<String, Vec<Value>> = HashMap::new();
    for path in paths.iter().rev() {
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(id) = stem.get(stem.len().saturating_sub(36)..) else {
            continue;
        };
        if Uuid::parse_str(id).is_err() {
            continue;
        }
        let Ok(file) = File::open(path) else { continue };
        let mut matched = HashSet::new();
        let mut reader = BufReader::new(file);
        let mut line = String::new();
        loop {
            line.clear();
            if !matches!(reader.read_line(&mut line),Ok(n) if n>0) {
                break;
            }
            if !line.contains("message")
                || (!line.contains("/pull/") && !line.contains("/merge_requests/"))
            {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let payload = &v["payload"];
            if v["type"] == "response_item"
                && payload["type"] == "message"
                && matches!(payload["role"].as_str(), Some("user" | "assistant"))
            {
                for block in payload["content"].as_array().into_iter().flatten() {
                    if let Some(text) = block["text"].as_str() {
                        match_urls(text, &urls, &mut matched);
                    }
                }
            } else if v["type"] == "event_msg"
                && matches!(
                    payload["type"].as_str(),
                    Some("agent_message" | "user_message")
                )
            {
                if let Some(message) = payload["message"].as_str() {
                    match_urls(message, &urls, &mut matched)
                }
            }
        }
        for url in matched {
            result
                .entry(url)
                .or_default()
                .push(json!({"id":id,"title":titles.get(id),"date":stem.get(8..18)}));
        }
    }
    Ok(json!(result))
}
#[tauri::command]
pub async fn pr_find_threads(state: tauri::State<'_, Arc<Monitor>>) -> Result<Value> {
    let urls = {
        let s = state.state.lock().map_err(error)?;
        if !s.enabled {
            return Err("已停用".into());
        }
        s.sources
            .values()
            .flat_map(|source| &source.pulls)
            .map(|p| {
                (
                    p.url
                        .trim_start_matches("https://")
                        .to_ascii_lowercase()
                        .replace("/merge_requests/", "/pull/"),
                    p.url.clone(),
                )
            })
            .collect()
    };
    tauri::async_runtime::spawn_blocking(move || scan(urls))
        .await
        .map_err(error)?
}
#[tauri::command]
pub fn pr_open_thread(state: tauri::State<'_, Arc<Monitor>>, id: String) -> Result<()> {
    if !state.state.lock().map_err(error)?.enabled {
        return Err("已停用".into());
    }
    let uuid = Uuid::parse_str(&id).map_err(|_| "无效的会话编号")?;
    open::that(format!("codex://threads/{uuid}")).map_err(error)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_references_only() {
        let urls = HashMap::from([
            ("gitcode.com/a/b/pull/12".into(), "a".into()),
            ("github.com/a/b/pull/1".into(), "b".into()),
        ]);
        let mut found = HashSet::new();
        match_urls(
            "https://gitcode.com/a/b/pull/123 https://github.com/a/b/pull/12",
            &urls,
            &mut found,
        );
        assert!(found.is_empty());
        match_urls(
            "[PR](https://gitcode.com/A/b/merge_requests/12) https://github.com/a/b/pull/1/files",
            &urls,
            &mut found,
        );
        assert_eq!(found.len(), 2);
    }
}
