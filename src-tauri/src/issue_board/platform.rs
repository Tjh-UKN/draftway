use super::{issue, number, Issue, Relation, Snapshot};
use crate::{pr_monitor::credential, store::Result};
use reqwest::blocking::Client;
use serde_json::Value;
use std::{collections::HashSet, io::Read, time::Duration};
use url::Url;

use super::repository::{Platform, Repository};

mod account;
pub(super) use account::load_mine;

const PAGE_SIZE: usize = 100;
const MAX_ISSUE_PAGES: usize = 20;
const MAX_SEARCH_PAGES: usize = 10;
const MAX_RESPONSE_BYTES: usize = 16_000_000;

struct Api {
    client: Client,
    platform: Platform,
    token: Option<String>,
}

impl Api {
    fn new(platform: Platform) -> Result<Self> {
        let client = Client::builder()
            .user_agent("Draftway-Issue-Board")
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法启动 HTTPS 客户端")?;
        Ok(Self {
            client,
            platform,
            token: credential(platform == Platform::GitHub).ok(),
        })
    }

    fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let mut url = Url::parse(&format!("{}{path}", self.platform.api()))
            .map_err(|_| "平台接口地址无效")?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        let mut request = self.client.get(url).header("Accept", "application/json");
        if let Some(token) = &self.token {
            request = request.bearer_auth(token);
        }
        let response = request.send().map_err(|e| {
            if e.is_timeout() {
                "请求超时"
            } else {
                "网络连接失败，请检查网络与系统代理"
            }
        })?;
        let status = response.status();
        if !status.is_success() {
            let rate_limited = response
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|value| value == "0");
            return Err(match status.as_u16() {
                401 => "平台凭据无效，请检查登录状态".into(),
                403 if rate_limited => "平台请求达到频率限制，请稍后刷新".into(),
                403 => "平台拒绝访问，请检查凭据权限".into(),
                404 => "平台找不到此资源，请检查仓库地址与访问权限".into(),
                429 => "平台请求达到频率限制，请稍后刷新".into(),
                code => format!("平台接口返回 HTTP {code}"),
            });
        }
        let mut bytes = Vec::new();
        response
            .take(MAX_RESPONSE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "读取平台响应失败")?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err("平台单页数据超过 16 MB".into());
        }
        serde_json::from_slice(&bytes).map_err(|_| "平台未返回有效 JSON".into())
    }

    fn login(&self, warnings: &mut Vec<String>) -> Option<String> {
        if self.token.is_none() {
            warnings.push("当前没有平台登录凭据，只能查看公开 Issue".into());
            return None;
        }
        match self.get("/user", &[]) {
            Ok(value) => {
                let login = value["login"].as_str().filter(|value| !value.is_empty());
                if login.is_none() {
                    warnings.push("平台未返回当前账号，无法识别与我相关的 Issue".into());
                }
                login.map(str::to_owned)
            }
            Err(err) => {
                warnings.push(format!("无法识别当前账号 · {err}"));
                None
            }
        }
    }

    fn issues(
        &self,
        repo: &Repository,
        state: &str,
        login: Option<&str>,
        warnings: &mut Vec<String>,
    ) -> Result<Vec<Issue>> {
        let path = format!("/repos/{}/issues", repo.slug);
        let repo_url = repo.url();
        let wire_state = if self.platform == Platform::GitCode && state == "open" {
            "opened"
        } else {
            state
        };
        let mut issues = Vec::new();
        let mut seen = HashSet::new();
        let mut skipped = 0;
        for page in 1..=MAX_ISSUE_PAGES {
            let params = [
                ("state", wire_state),
                ("sort", "updated"),
                ("direction", "desc"),
                ("page", &page.to_string()),
                ("per_page", &PAGE_SIZE.to_string()),
            ];
            let result = self.get(&path, &params);
            let data = match result {
                Ok(data) => data,
                Err(err) if page == 1 => return Err(err),
                Err(err) => {
                    warnings.push(format!(
                        "第 {page} 页读取失败，当前只显示已获取的部分 Issue · {err}"
                    ));
                    break;
                }
            };
            let Some(rows) = data.as_array() else {
                if page == 1 {
                    return Err("平台 Issue 列表格式异常".into());
                }
                warnings.push(format!(
                    "第 {page} 页格式异常，当前只显示已获取的部分 Issue"
                ));
                break;
            };
            let seen_before = seen.len();
            for row in rows {
                let Some(number) = number(row) else {
                    skipped += 1;
                    continue;
                };
                if !seen.insert(number)
                    || row
                        .get("pull_request")
                        .is_some_and(|value| !value.is_null())
                {
                    continue;
                }
                if let Some(item) = issue(row, &repo_url, login) {
                    if state == "all" || state == item.state {
                        issues.push(item);
                    }
                } else {
                    skipped += 1;
                }
            }
            if rows.len() < PAGE_SIZE {
                break;
            }
            if seen.len() == seen_before {
                warnings.push(format!(
                    "第 {page} 页没有新增记录，当前只显示已获取的部分 Issue"
                ));
                break;
            }
            if page == MAX_ISSUE_PAGES {
                warnings.push(format!(
                    "已读取最近 {} 条仓库记录，较早的 Issue 可能未显示",
                    MAX_ISSUE_PAGES * PAGE_SIZE
                ));
            }
        }
        if skipped > 0 {
            warnings.push(format!("平台返回的 {skipped} 条 Issue 记录缺少必要信息"));
        }
        Ok(issues)
    }

    fn github_search(
        &self,
        repo: &Repository,
        state: &str,
        login: &str,
        qualifier: &str,
    ) -> (HashSet<String>, Option<String>) {
        let state_term = match state {
            "open" => " is:open",
            "closed" => " is:closed",
            _ => "",
        };
        let query = format!(
            "repo:{} is:issue {qualifier}:{login}{state_term}",
            repo.slug
        );
        let mut numbers = HashSet::new();
        let mut warning = None;
        for page in 1..=MAX_SEARCH_PAGES {
            let params = [
                ("q", query.as_str()),
                ("sort", "updated"),
                ("order", "desc"),
                ("page", &page.to_string()),
                ("per_page", &PAGE_SIZE.to_string()),
            ];
            let data = match self.get("/search/issues", &params) {
                Ok(data) => data,
                Err(err) => return (numbers, Some(err)),
            };
            let Some(rows) = data["items"].as_array() else {
                return (numbers, Some("平台搜索结果格式异常".into()));
            };
            let seen_before = numbers.len();
            numbers.extend(
                rows.iter()
                    .filter_map(number)
                    .map(|number| number.to_string()),
            );
            if data["incomplete_results"] == true {
                warning = Some("平台搜索结果不完整".into());
            }
            let total = data["total_count"].as_u64().unwrap_or_default();
            if rows.len() < PAGE_SIZE || (page * PAGE_SIZE) as u64 >= total {
                if ((page * PAGE_SIZE) as u64) < total {
                    warning = Some("平台搜索结果不完整".into());
                }
                break;
            }
            if numbers.len() == seen_before {
                warning = Some("平台搜索分页重复".into());
                break;
            }
            if page == MAX_SEARCH_PAGES {
                warning = Some("平台搜索只返回最近 1000 条相关记录".into());
            }
        }
        (numbers, warning)
    }
}

fn gitcode_all_issues(
    api: &Api,
    repo: &Repository,
    login: Option<&str>,
    warnings: &mut Vec<String>,
) -> Result<Vec<Issue>> {
    let (open, closed) = std::thread::scope(|scope| {
        let open = scope.spawn(|| {
            let mut warnings = Vec::new();
            (api.issues(repo, "open", login, &mut warnings), warnings)
        });
        let mut warnings = Vec::new();
        let closed = (api.issues(repo, "closed", login, &mut warnings), warnings);
        let open = open
            .join()
            .unwrap_or_else(|_| (Err("加载进行中的 Issue 失败".into()), Vec::new()));
        (open, closed)
    });
    let mut issues = match (open.0, closed.0) {
        (Ok(mut open), Ok(closed)) => {
            open.extend(closed);
            open
        }
        (Ok(open), Err(err)) => {
            warnings.push(format!("已关闭的 Issue 读取失败 · {err}"));
            open
        }
        (Err(err), Ok(closed)) => {
            warnings.push(format!("进行中的 Issue 读取失败 · {err}"));
            closed
        }
        (Err(open), Err(closed)) => {
            return Err(format!(
                "进行中的 Issue · {open} / 已关闭的 Issue · {closed}"
            ));
        }
    };
    warnings.extend(open.1);
    warnings.extend(closed.1);
    issues.sort_by_cached_key(|issue| {
        std::cmp::Reverse(chrono::DateTime::parse_from_rfc3339(&issue.updated).ok())
    });
    let mut seen = HashSet::new();
    issues.retain(|issue| seen.insert(issue.number.clone()));
    Ok(issues)
}

pub(super) fn load(repo: Repository, state: &str) -> Result<Snapshot> {
    let api = Api::new(repo.platform)?;
    let mut warnings = Vec::new();
    let login = api.login(&mut warnings);
    let mut issues = if repo.platform == Platform::GitCode && state == "all" {
        gitcode_all_issues(&api, &repo, login.as_deref(), &mut warnings)?
    } else {
        api.issues(&repo, state, login.as_deref(), &mut warnings)?
    };
    if let Some(login) = login
        .as_deref()
        .filter(|_| repo.platform == Platform::GitHub)
    {
        if !issues.is_empty() {
            std::thread::scope(|scope| {
                let mentions = scope.spawn(|| api.github_search(&repo, state, login, "mentions"));
                let comments = api.github_search(&repo, state, login, "commenter");
                let mentions = mentions
                    .join()
                    .unwrap_or_else(|_| (HashSet::new(), Some("平台搜索未完成".into())));
                for ((numbers, warning), label, relation) in [
                    (mentions, "提及", Relation::Mentioned),
                    (comments, "评论", Relation::Commenter),
                ] {
                    if let Some(warning) = warning {
                        warnings.push(format!("{label}关系 · {warning}"));
                    }
                    for issue in &mut issues {
                        if numbers.contains(&issue.number) {
                            issue.relations.push(relation);
                        }
                    }
                }
            });
        }
    }
    Ok(Snapshot {
        url: repo.url(),
        platform: repo.platform,
        repo: repo.slug,
        login,
        warnings,
        issues,
    })
}
