use super::{Check, Pull};
use crate::store::Result;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::{Read, Write},
    process::{Command, Stdio},
    time::Duration,
};

pub(crate) fn credential(github: bool) -> Result<String> {
    for key in if github {
        &["GH_TOKEN", "GITHUB_TOKEN"][..]
    } else {
        &["GITCODE_API_TOKEN", "GITCODE_TOKEN"][..]
    } {
        if let Ok(t) = std::env::var(key) {
            if !t.trim().is_empty() {
                return Ok(t.trim().into());
            }
        }
    }
    let host = if github { "github.com" } else { "gitcode.com" };
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let hint = if github {
        "请登录 GitHub 的 Git 凭据管理器，或设置 GH_TOKEN 后重启"
    } else {
        "请设置 GITCODE_API_TOKEN 后重启"
    };
    let mut child = cmd
        .args(["-c", "credential.interactive=false", "credential", "fill"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env_remove("GIT_ASKPASS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| hint)?;
    write!(
        child.stdin.take().ok_or(hint)?,
        "protocol=https\nhost={host}\n\n"
    )
    .map_err(|_| hint)?;
    let out = child.wait_with_output().map_err(|_| hint)?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix("password="))
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or(hint.into())
}

struct Api {
    client: Client,
    token: String,
}
impl Api {
    fn new(github: bool) -> Result<Self> {
        let token = credential(github)?;
        let client = Client::builder()
            .user_agent("Draftway-PR-Monitor")
            .timeout(Duration::from_secs(40))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法启动 HTTPS 客户端")?;
        Ok(Self { client, token })
    }
    fn request(&self, req: reqwest::blocking::RequestBuilder) -> Result<Value> {
        let r = req.bearer_auth(&self.token).send().map_err(|e| {
            if e.is_timeout() {
                "请求超时"
            } else {
                "网络连接失败，请检查网络与系统代理"
            }
        })?;
        if !r.status().is_success() {
            return Err(format!("接口返回 HTTP {}", r.status().as_u16()));
        }
        let mut bytes = vec![];
        r.take(16_000_001)
            .read_to_end(&mut bytes)
            .map_err(|_| "读取响应失败")?;
        if bytes.len() > 16_000_000 {
            return Err("单页内容超过 16 MB".into());
        }
        serde_json::from_slice(&bytes).map_err(|_| "平台未返回有效 JSON".into())
    }
    fn gc(&self, path: &str) -> Result<Value> {
        self.request(
            self.client
                .get(format!("https://api.gitcode.com/api/{path}")),
        )
    }
}
fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
fn required(v: &Value) -> Result<String> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or("平台响应缺少必要字段".into())
}
fn ci(status: &str) -> &'static str {
    match status {
        "SUCCESS" | "PASSED" | "SUCCEEDED" => "通过",
        "FAILURE" | "FAILED" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" => "失败",
        "CANCELLED" | "CANCELED" | "ABORTED" => "取消",
        "PENDING" | "EXPECTED" | "RUNNING" | "IN_PROGRESS" | "WAITING" | "QUEUED" | "CREATED"
        | "REQUESTED" => "进行中",
        "NEUTRAL" | "SKIPPED" => "跳过",
        _ => "未知",
    }
}
fn github_pull(v: &Value) -> Result<Pull> {
    let mut p = Pull {
        platform: "GitHub".into(),
        repo: required(&v["repository"]["nameWithOwner"])?,
        number: v["number"].as_u64().ok_or("缺少 PR 编号")?,
        url: required(&v["url"])?,
        title: s(&v["title"]),
        updated: s(&v["updatedAt"]),
        state: required(&v["state"])?.to_lowercase(),
        draft: v["isDraft"] == true,
        head: s(&v["headRefOid"]),
        branch: s(&v["headRefName"]),
        base: s(&v["baseRefName"]),
        additions: v["additions"].as_u64(),
        deletions: v["deletions"].as_u64(),
        files: v["changedFiles"].as_u64(),
        comments: v["comments"]["totalCount"].as_u64(),
        ..Default::default()
    };
    let commit = &v["commits"]["nodes"][0]["commit"];
    if !p.head.is_empty() && commit["oid"] == p.head {
        let roll = &commit["statusCheckRollup"];
        p.ci = ci(&s(&roll["state"])).into();
        p.total = roll["contexts"]["totalCount"].as_u64().unwrap_or_default();
        for item in roll["contexts"]["nodes"].as_array().into_iter().flatten() {
            let status = item["conclusion"]
                .as_str()
                .or(item["state"].as_str())
                .or(item["status"].as_str())
                .unwrap_or("");
            p.checks.push(Check {
                name: item["name"]
                    .as_str()
                    .unwrap_or_else(|| item["context"].as_str().unwrap_or("CI"))
                    .into(),
                status: ci(status).into(),
                url: item["detailsUrl"]
                    .as_str()
                    .or(item["targetUrl"].as_str())
                    .unwrap_or("")
                    .into(),
                verified: true,
            });
        }
    }
    p.progress = match s(&v["mergeStateStatus"]).as_str() {
        "DIRTY" => "有冲突",
        "BEHIND" => "需更新分支",
        "BLOCKED" => "合入受阻",
        "CLEAN" => "检查就绪",
        "UNSTABLE" => "检查异常",
        "HAS_HOOKS" => "有合入钩子",
        _ => "待确认",
    }
    .into();
    if v["mergeable"] == "CONFLICTING" {
        p.progress = "有冲突".into()
    }
    match s(&v["reviewDecision"]).as_str() {
        "CHANGES_REQUESTED" => p.gates.push("需要修改".into()),
        "APPROVED" => p.gates.push("已批准".into()),
        "REVIEW_REQUIRED" => p.gates.push("待审批".into()),
        _ => (),
    }
    Ok(p)
}
pub fn github(active: &impl Fn() -> bool) -> Result<(String, Vec<Pull>)> {
    let api = Api::new(true)?;
    let mut cursor = Value::Null;
    let mut pulls = vec![];
    loop {
        if !active() {
            return Err("已停用".into());
        }
        let data = api.request(api.client.post("https://api.github.com/graphql").json(
            &json!({"query":include_str!("github.graphql"),"variables":{"cursor":cursor}}),
        ))?;
        if data.get("errors").is_some() {
            return Err("GitHub 查询不完整，请检查仓库及 Checks 读取权限".into());
        }
        let viewer = &data["data"]["viewer"];
        let page = &viewer["pullRequests"];
        for v in page["nodes"].as_array().ok_or("无法读取 GitHub PR")? {
            pulls.push(github_pull(v)?)
        }
        if page["pageInfo"]["hasNextPage"] != true {
            return Ok((required(&viewer["login"])?, pulls));
        }
        let next = &page["pageInfo"]["endCursor"];
        if next.is_null() || next == &cursor {
            return Err("GitHub 分页异常".into());
        }
        cursor = next.clone();
    }
}
fn gitcode_pull(v: &Value) -> Result<Pull> {
    let repo = required(&v["base"]["repo"]["full_path"])?;
    if !repo.split('/').all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .chars()
                .all(|c| c.is_alphanumeric() || "._-".contains(c))
    }) {
        return Err("GitCode 仓库路径异常".into());
    }
    let number = v["number"].as_u64().ok_or("缺少 GitCode PR 编号")?;
    let mut p = Pull {
        platform: "GitCode".into(),
        url: format!("https://gitcode.com/{repo}/merge_requests/{number}"),
        repo,
        number,
        title: s(&v["title"]),
        state: required(&v["state"])?,
        updated: s(&v["updated_at"]),
        draft: v["draft"] == true,
        head: s(&v["diff_refs"]["head_sha"]),
        branch: s(&v["source_branch"]),
        base: s(&v["target_branch"]),
        additions: v["added_lines"].as_u64(),
        deletions: v["removed_lines"].as_u64(),
        comments: v["notes"].as_u64(),
        ..Default::default()
    };
    for label in v["labels"].as_array().into_iter().flatten() {
        let name = s(&label["name"]);
        if !name.is_empty() {
            p.labels.push(name)
        }
    }
    Ok(p)
}
fn gates(p: &mut Pull, d: &Value) {
    let m = &d["mergeable_state"];
    if p.head.is_empty() || d["head"]["sha"] != p.head {
        p.warning.push("版本已变化，等待刷新".into());
        return;
    }
    for (key, label) in [
        ("resolve_discussion_passed", "有未解决讨论"),
        ("approval_reviewers_required_passed", "待评审"),
        ("approval_approvers_required_passed", "待审批"),
        ("approval_testers_required_passed", "待测试"),
        ("branch_missing_passed", "分支缺失"),
        ("ci_state_passed", "CI 门禁未通过"),
        ("non_ff_passed", "需更新分支"),
    ] {
        if m[key] == false {
            p.gates.push(label.into())
        }
    }
    p.progress = if m["conflict_passed"] == false {
        "有冲突"
    } else if m["state"] == true {
        "允许合入"
    } else if m["status_without_user_auth"] == true {
        "待维护者合入"
    } else if m["state"] == false {
        "合入受阻"
    } else {
        "待确认"
    }
    .into();
}
fn actions(p: &mut Pull, data: &Value) {
    let Some(runs) = data["workflow_runs"].as_array() else {
        p.warning.push("无法读取流水线".into());
        return;
    };
    let mut sorted: Vec<_> = runs
        .iter()
        .filter(|r| {
            r["pull_request_id"] == p.number || r["pull_request_id"] == p.number.to_string()
        })
        .collect();
    sorted.sort_by_key(|r| std::cmp::Reverse(r["run_number"].as_u64().unwrap_or_default()));
    let mut seen = HashSet::new();
    for r in sorted {
        let name = s(&r["workflow_name"]);
        if !seen.insert(r["workflow_id"].as_str().unwrap_or(&name).to_owned()) {
            continue;
        }
        let id = s(&r["workflow_run_id"]);
        let status = if r["status"] == "COMPLETED" {
            "通过"
        } else {
            ci(&s(&r["status"]))
        };
        p.checks.push(Check {
            name: format!("{name} #{}", r["run_number"]),
            status: status.into(),
            url: format!("https://gitcode.com/{}/actions/runs/{id}", p.repo),
            verified: !p.head.is_empty() && r["head_sha"] == p.head,
        });
    }
    p.total = p.checks.len() as u64;
    if data["total_count"]
        .as_u64()
        .is_some_and(|n| n > runs.len() as u64)
    {
        p.warning.push("仅显示最近 100 次运行中的工作流".into())
    }
    p.ci = ["失败", "进行中", "取消", "未知", "通过"]
        .into_iter()
        .find(|status| p.checks.iter().any(|c| c.status == *status))
        .unwrap_or("未知")
        .into();
    if p.checks.iter().any(|c| !c.verified) {
        p.warning
            .push("流水线提交与 PR 头不一致，仅代表最近运行".into())
    }
}
pub fn gitcode(active: &(impl Fn() -> bool + Sync)) -> Result<(String, Vec<Pull>)> {
    let api = Api::new(false)?;
    let login = required(&api.gc("v5/user")?["login"])?;
    let mut pulls = vec![];
    let mut seen = HashSet::new();
    for page in 1.. {
        if !active() {
            return Err("已停用".into());
        }
        let data = api.gc(&format!(
            "v5/user/pulls?filter=created&state=all&per_page=100&page={page}"
        ))?;
        let list = data.as_array().ok_or("GitCode 列表异常")?;
        let before = seen.len();
        for row in list {
            if !seen.insert(row["id"].clone()) {
                continue;
            }
            if row["user"]["login"] == login {
                pulls.push(gitcode_pull(row)?)
            }
        }
        if list.len() < 100 {
            break;
        }
        if seen.len() == before {
            return Err("GitCode 分页重复".into());
        }
    }
    let mut open: Vec<_> = pulls.iter_mut().filter(|p| p.state == "open").collect();
    for chunk in open.chunks_mut(3) {
        if !active() {
            return Err("已停用".into());
        }
        std::thread::scope(|scope| {
            for p in chunk {
                let a = &api;
                scope.spawn(move || {
                    match a.gc(&format!("v5/repos/{}/pulls/{}?mode=1", p.repo, p.number)) {
                        Ok(d) => gates(p, &d),
                        Err(e) => p.warning.push(format!("合入条件 · {e}")),
                    }
                    if active() {
                        match a.gc(&format!(
                            "v8/repos/{}/actions/runs?pull_request_id={}&per_page=100",
                            p.repo, p.number
                        )) {
                            Ok(d) => actions(p, &d),
                            Err(e) => p.warning.push(format!("流水线 · {e}")),
                        }
                    }
                });
            }
        });
    }
    Ok((login, pulls))
}
pub fn files(mut p: Pull) -> Result<Value> {
    let github = p.platform == "GitHub";
    let api = Api::new(github)?;
    let base = if github {
        "https://api.github.com"
    } else {
        "https://api.gitcode.com/api/v5"
    };
    let path = format!("{base}/repos/{}/pulls/{}", p.repo, p.number);
    let items = api.request(api.client.get(format!("{path}/files?per_page=100")))?;
    let rows = items.as_array().ok_or("文件列表格式异常")?;
    let mut files = vec![];
    let mut remaining = 400_000;
    for row in rows.iter().take(100) {
        let body = row["patch"].as_str().unwrap_or_default();
        let patch: String = body.chars().take(remaining.min(50000)).collect();
        remaining -= patch.chars().count();
        files.push(json!({"name":row["filename"],"add":row["additions"],"del":row["deletions"],"partial":patch.len()<body.len(),"patch":patch}));
    }
    if !github && p.state != "open" {
        if let Ok(data) = api.gc(&format!(
            "v8/repos/{}/actions/runs?pull_request_id={}&per_page=100",
            p.repo, p.number
        )) {
            actions(&mut p, &data)
        }
    }
    let detail = api.request(api.client.get(path))?;
    if p.head.is_empty() || detail["head"]["sha"] != p.head {
        return Err("PR 版本已变化或无法核对，请刷新后重试".into());
    }
    Ok(json!({"files":files,"checks":p.checks,"head":p.head}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn actions_are_scoped_to_pr_and_latest_workflow_run() {
        let mut p = Pull {
            head: "new".into(),
            number: 7,
            ..Default::default()
        };
        actions(
            &mut p,
            &json!({"workflow_runs":[
                {"pull_request_id":"9","run_number":90,"status":"FAILED"},
                {"pull_request_id":"7","run_number":3,"head_sha":"new","status":"FAILED","workflow_id":"a"},
                {"pull_request_id":"7","run_number":4,"head_sha":"base","status":"COMPLETED","workflow_id":"a"}
            ]}),
        );
        assert_eq!(p.checks.len(), 1);
        assert!(!p.checks[0].verified);
        assert!(!p.warning.is_empty());
    }
    #[test]
    fn stale_checks_are_not_inherited() {
        let p=github_pull(&json!({"repository":{"nameWithOwner":"a/b"},"number":4,"url":"https://github.com/a/b/pull/4","state":"OPEN","headRefOid":"new","commits":{"nodes":[{"commit":{"oid":"old","statusCheckRollup":{"state":"SUCCESS"}}}]}})).unwrap();
        assert_ne!(p.ci, "通过");
    }
}
