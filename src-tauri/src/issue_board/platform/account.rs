use super::{Api, Platform, Repository, MAX_ISSUE_PAGES, MAX_SEARCH_PAGES, PAGE_SIZE};
use crate::issue_board::{issue, number, AccountIssue, AccountSnapshot, AccountSource, Relation};
use crate::store::Result;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::thread;

#[derive(Clone, Copy)]
struct Query {
    filter: &'static str,
    label: &'static str,
    relation: Relation,
}

const GITHUB_QUERIES: &[Query] = &[
    Query {
        filter: "author",
        label: "创建",
        relation: Relation::Author,
    },
    Query {
        filter: "assignee",
        label: "指派",
        relation: Relation::Assignee,
    },
    Query {
        filter: "commenter",
        label: "评论",
        relation: Relation::Commenter,
    },
    Query {
        filter: "mentions",
        label: "提及",
        relation: Relation::Mentioned,
    },
];
const GITCODE_QUERIES: &[Query] = &[
    Query {
        filter: "created",
        label: "创建",
        relation: Relation::Author,
    },
    Query {
        filter: "assigned",
        label: "指派",
        relation: Relation::Assignee,
    },
];

pub(in crate::issue_board) fn load_mine(state: &str) -> AccountSnapshot {
    thread::scope(|scope| {
        let github = scope.spawn(|| load_source(Platform::GitHub, state));
        let gitcode = load_source(Platform::GitCode, state);
        AccountSnapshot {
            sources: vec![
                github.join().unwrap_or_else(|_| {
                    let mut source = empty_source(Platform::GitHub);
                    source.error = Some("GitHub 查询未完成".into());
                    source
                }),
                gitcode,
            ],
        }
    })
}

fn empty_source(platform: Platform) -> AccountSource {
    AccountSource {
        platform,
        login: None,
        warnings: Vec::new(),
        error: None,
        issues: Vec::new(),
    }
}

fn load_source(platform: Platform, state: &str) -> AccountSource {
    let mut source = empty_source(platform);
    let api = match Api::new(platform) {
        Ok(api) => api,
        Err(err) => {
            source.error = Some(err);
            return source;
        }
    };
    let Some(login) = api.login(&mut source.warnings) else {
        source.error = Some(if api.token.is_none() {
            source.warnings.clear();
            "当前没有平台登录凭据，无法读取账号相关 Issue".into()
        } else {
            source
                .warnings
                .pop()
                .unwrap_or_else(|| "无法识别当前账号".into())
        });
        return source;
    };
    let queries = match platform {
        Platform::GitHub => GITHUB_QUERIES,
        Platform::GitCode => GITCODE_QUERIES,
    };
    let results = thread::scope(|scope| {
        let api = &api;
        let login = login.as_str();
        let handles: Vec<_> = queries
            .iter()
            .map(|query| {
                (
                    *query,
                    scope.spawn(move || fetch_query(api, *query, login, state)),
                )
            })
            .collect();
        handles
            .into_iter()
            .map(|(query, handle)| {
                (
                    query,
                    handle.join().unwrap_or_else(|_| Err("查询未完成".into())),
                )
            })
            .collect::<Vec<_>>()
    });
    let mut indexed = HashMap::new();
    let mut succeeded = false;
    for (query, result) in results {
        match result {
            Ok((issues, warnings)) => {
                succeeded = true;
                source.warnings.extend(
                    warnings
                        .into_iter()
                        .map(|warn| format!("{} · {warn}", query.label)),
                );
                for item in issues {
                    let key = item.issue.url.to_ascii_lowercase();
                    indexed
                        .entry(key)
                        .and_modify(|current| merge_issue(current, &item))
                        .or_insert(item);
                }
            }
            Err(err) => source.warnings.push(format!("{} · {err}", query.label)),
        }
    }
    if !succeeded {
        source.error = Some(source.warnings.join(" / "));
        source.warnings.clear();
    }
    source.issues = indexed.into_values().collect();
    source.issues.sort_by_cached_key(|item| {
        (
            std::cmp::Reverse(chrono::DateTime::parse_from_rfc3339(&item.issue.updated).ok()),
            item.issue.url.clone(),
        )
    });
    source.login = Some(login);
    source
}

fn merge_issue(current: &mut AccountIssue, item: &AccountIssue) {
    for relation in &item.issue.relations {
        if !current.issue.relations.contains(relation) {
            current.issue.relations.push(*relation);
        }
    }
    for assignee in &item.issue.assignees {
        if !current
            .issue
            .assignees
            .iter()
            .any(|name| name.eq_ignore_ascii_case(assignee))
        {
            current.issue.assignees.push(assignee.clone());
        }
    }
}

fn fetch_query(
    api: &Api,
    query: Query,
    login: &str,
    state: &str,
) -> Result<(Vec<AccountIssue>, Vec<String>)> {
    let github = api.platform == Platform::GitHub;
    let max_pages = if github {
        MAX_SEARCH_PAGES
    } else {
        MAX_ISSUE_PAGES
    };
    let state_term = match state {
        "open" => " is:open",
        "closed" => " is:closed",
        _ => "",
    };
    let github_query = format!("is:issue {}:{login}{state_term}", query.filter);
    let gitcode_state = if state == "open" { "opened" } else { state };
    let mut warnings = Vec::new();
    let mut seen = HashSet::new();
    let mut issues = Vec::new();
    let mut skipped = 0;
    let mut incomplete = false;
    for page in 1..=max_pages {
        let page_number = page.to_string();
        let page_size = PAGE_SIZE.to_string();
        let pagination = [
            ("page", page_number.as_str()),
            ("per_page", page_size.as_str()),
        ];
        let response = if github {
            api.get(
                "/search/issues",
                &[
                    ("q", &github_query),
                    ("sort", "updated"),
                    ("order", "desc"),
                    pagination[0],
                    pagination[1],
                ],
            )
        } else {
            api.get(
                "/user/issues",
                &[
                    ("filter", query.filter),
                    ("state", gitcode_state),
                    ("sort", "updated_at"),
                    ("direction", "desc"),
                    pagination[0],
                    pagination[1],
                ],
            )
        };
        let data = match response {
            Ok(value) => value,
            Err(err) if page == 1 => return Err(err),
            Err(err) => {
                warnings.push(format!(
                    "第 {page} 页读取失败，当前只显示已获取的 Issue · {err}"
                ));
                break;
            }
        };
        let rows = if github {
            data["items"].as_array()
        } else {
            data.as_array()
        };
        let Some(rows) = rows else {
            if page == 1 {
                return Err("平台 Issue 列表格式异常".into());
            }
            warnings.push(format!("第 {page} 页格式异常，当前只显示已获取的 Issue"));
            break;
        };
        let before = seen.len();
        for row in rows {
            let Some(item) = account_issue(row, api.platform, login, query.relation) else {
                skipped += 1;
                continue;
            };
            if seen.insert(item.issue.url.to_ascii_lowercase())
                && (state == "all" || state == item.issue.state)
            {
                issues.push(item);
            }
        }
        incomplete |= data["incomplete_results"] == true;
        if rows.len() < PAGE_SIZE
            || data["total_count"]
                .as_u64()
                .is_some_and(|total| (page * PAGE_SIZE) as u64 >= total)
        {
            break;
        }
        if seen.len() == before {
            warnings.push(format!(
                "第 {page} 页没有新增记录，当前只显示已获取的 Issue"
            ));
            break;
        }
        if page == max_pages {
            warnings.push(format!(
                "已读取最近 {} 条记录，较早的 Issue 可能未显示",
                max_pages * PAGE_SIZE
            ));
        }
    }
    if incomplete {
        warnings.push("平台搜索结果不完整".into());
    }
    if skipped > 0 {
        warnings.push(format!("平台返回的 {skipped} 条 Issue 记录缺少必要信息"));
    }
    Ok((issues, warnings))
}

fn account_issue(
    row: &Value,
    platform: Platform,
    login: &str,
    relation: Relation,
) -> Option<AccountIssue> {
    let (repo_url, issue_number) = row["html_url"].as_str()?.rsplit_once("/issues/")?;
    if issue_number.parse::<u64>().ok()? != number(row)? {
        return None;
    }
    let repository = Repository::parse(repo_url)?;
    if repository.platform != platform {
        return None;
    }
    let mut issue = issue(row, &repository.url(), Some(login))?;
    if !issue.relations.contains(&relation) {
        issue.relations.push(relation);
    }
    Some(AccountIssue {
        repo: repository.slug,
        issue,
    })
}
