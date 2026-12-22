mod platform;
mod repository;

use crate::store::{error, Result};
use repository::{Platform, Repository};
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Relation {
    Author,
    Assignee,
    Mentioned,
    Commenter,
}

#[derive(Serialize)]
struct Issue {
    number: String,
    url: String,
    title: String,
    state: &'static str,
    updated: String,
    author: String,
    assignees: Vec<String>,
    labels: Vec<String>,
    comments: u64,
    relations: Vec<Relation>,
}

#[derive(Serialize)]
pub struct Snapshot {
    platform: Platform,
    repo: String,
    url: String,
    login: Option<String>,
    warnings: Vec<String>,
    issues: Vec<Issue>,
}

#[derive(Serialize)]
struct AccountIssue {
    repo: String,
    #[serde(flatten)]
    issue: Issue,
}

#[derive(Serialize)]
struct AccountSource {
    platform: Platform,
    login: Option<String>,
    warnings: Vec<String>,
    error: Option<String>,
    issues: Vec<AccountIssue>,
}

#[derive(Serialize)]
pub struct AccountSnapshot {
    sources: Vec<AccountSource>,
}

fn number(row: &Value) -> Option<u64> {
    let value = &row["number"];
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn issue(row: &Value, repo_url: &str, login: Option<&str>) -> Option<Issue> {
    if row
        .get("pull_request")
        .is_some_and(|value| !value.is_null())
    {
        return None;
    }
    let number = number(row)?.to_string();
    let title = row["title"].as_str()?.to_owned();
    let state = match row["state"].as_str()? {
        "open" | "opened" | "progressing" => "open",
        "closed" | "rejected" => "closed",
        _ => return None,
    };
    let author = row["user"]["login"].as_str().unwrap_or_default().to_owned();
    let assignees: Vec<String> = row["assignees"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(std::iter::once(&row["assignee"]))
        .filter_map(|value| value["login"].as_str())
        .fold(Vec::new(), |mut names, name| {
            if !names
                .iter()
                .any(|other: &String| other.eq_ignore_ascii_case(name))
            {
                names.push(name.to_owned());
            }
            names
        });
    let mut relations = Vec::new();
    if let Some(login) = login {
        if author.eq_ignore_ascii_case(login) {
            relations.push(Relation::Author);
        }
        if assignees
            .iter()
            .any(|name| name.eq_ignore_ascii_case(login))
        {
            relations.push(Relation::Assignee);
        }
    }
    Some(Issue {
        url: format!("{repo_url}/issues/{number}"),
        number,
        title,
        state,
        updated: row["updated_at"].as_str().unwrap_or_default().into(),
        author,
        assignees,
        labels: row["labels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|label| label.as_str().or_else(|| label["name"].as_str()))
            .map(str::to_owned)
            .collect(),
        comments: row["comments"].as_u64().unwrap_or_default(),
        relations,
    })
}

#[tauri::command]
pub async fn issue_board_load(
    root: String,
    repo: Option<String>,
    state: Option<String>,
) -> Result<Snapshot> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = state.as_deref().unwrap_or("open");
        if !matches!(state, "open" | "closed" | "all") {
            return Err("Issue 状态筛选无效".into());
        }
        let repo = Repository::resolve(&root, repo.as_deref())?;
        platform::load(repo, state)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
pub async fn issue_board_load_mine(state: Option<String>) -> Result<AccountSnapshot> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = state.as_deref().unwrap_or("open");
        if !matches!(state, "open" | "closed" | "all") {
            return Err("Issue 状态筛选无效".into());
        }
        Ok(platform::load_mine(state))
    })
    .await
    .map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn issue_translation_accepts_string_numbers_and_distinguishes_account_relations() {
        let row = json!({
            "number": "31", "state": "rejected", "title": "An issue",
            "user": {"login": "me"}, "assignees": [{"login": "teammate"}, {"login": "Me"}],
            "assignee": {"login": "me"}, "labels": [{"name": "bug"}, "triage"], "comments": 5
        });
        let url = "https://gitcode.com/team/repo";
        let item = issue(&row, url, Some("ME")).unwrap();
        assert_eq!(item.url, format!("{url}/issues/31"));
        assert_eq!(item.state, "closed");
        assert_eq!(item.assignees, ["teammate", "Me"]);
        assert_eq!(item.labels, ["bug", "triage"]);
        assert_eq!(item.comments, 5);
        assert_eq!(item.relations, [Relation::Author, Relation::Assignee]);
        assert!(issue(&row, url, Some("another"))
            .unwrap()
            .relations
            .is_empty());
        assert!(issue(&row, url, None).unwrap().relations.is_empty());
    }

    #[test]
    fn github_pr_rows_are_not_issues() {
        let row = json!({"number": 7, "state": "open", "title": "A PR", "pull_request": {}});
        assert!(issue(&row, "https://github.com/team/repo", None).is_none());
    }
}
