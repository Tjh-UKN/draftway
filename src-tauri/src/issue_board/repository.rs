use crate::store::Result;
use serde::Serialize;
use std::process::Command;
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) enum Platform {
    GitHub,
    GitCode,
}

impl Platform {
    pub(super) fn host(self) -> &'static str {
        match self {
            Self::GitHub => "github.com",
            Self::GitCode => "gitcode.com",
        }
    }

    pub(super) fn api(self) -> &'static str {
        match self {
            Self::GitHub => "https://api.github.com",
            Self::GitCode => "https://api.gitcode.com/api/v5",
        }
    }
}

pub(super) struct Repository {
    pub(super) platform: Platform,
    pub(super) slug: String,
}

impl Repository {
    pub(super) fn url(&self) -> String {
        format!("https://{}/{}", self.platform.host(), self.slug)
    }

    pub(super) fn resolve(root: &str, input: Option<&str>) -> Result<Self> {
        if let Some(input) = input.map(str::trim).filter(|value| !value.is_empty()) {
            return Self::parse(input).ok_or_else(|| {
                "请输入 GitHub 或 GitCode 仓库地址，例如 github.com/owner/repo".into()
            });
        }
        if root.trim().is_empty() {
            return Err("当前工作区没有仓库路径，请输入仓库地址".into());
        }
        let remotes = git(root, &["remote"]).unwrap_or_default();
        let candidates = ["origin", "upstream"]
            .into_iter()
            .filter(|name| remotes.lines().any(|remote| remote == *name))
            .chain(
                remotes
                    .lines()
                    .filter(|name| !["origin", "upstream"].contains(name)),
            );
        for name in candidates {
            let remote = git(root, &["remote", "get-url", "--", name]);
            if let Some(repo) = remote.as_deref().and_then(|url| Self::parse(url.trim())) {
                return Ok(repo);
            }
        }
        Err("当前工作区没有 GitHub 或 GitCode 远端，请输入仓库地址".into())
    }

    pub(super) fn parse(input: &str) -> Option<Self> {
        let url = if input.contains("://") {
            Url::parse(input).ok()?
        } else if let Some((host, path)) = input.split_once(':') {
            Url::parse(&format!("ssh://{host}/{}", path.trim_start_matches('/'))).ok()?
        } else {
            Url::parse(&format!("https://{input}")).ok()?
        };
        if !matches!(url.scheme(), "http" | "https" | "ssh" | "git")
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let platform = match url.host_str()? {
            "github.com" | "ssh.github.com" => Platform::GitHub,
            "gitcode.com" => Platform::GitCode,
            _ => return None,
        };
        let path = url.path().trim_matches('/');
        let (owner, repo) = path.split_once('/')?;
        let repo = repo.strip_suffix(".git").unwrap_or(repo);
        if [owner, repo].iter().any(|part| {
            part.is_empty()
                || [".", ".."].contains(part)
                || !part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        }) {
            return None;
        }
        Some(Self {
            platform,
            slug: format!("{owner}/{repo}"),
        })
    }
}

fn git(root: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.arg("-C").arg(root).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

#[cfg(test)]
mod tests {
    use super::Repository;

    #[test]
    fn resolves_common_remote_formats() {
        for input in [
            "github.com/team/repo",
            "https://github.com/team/repo.git",
            "git@github.com:team/repo.git",
            "ssh://git@ssh.github.com:443/team/repo.git",
        ] {
            assert_eq!(
                Repository::parse(input).unwrap().url(),
                "https://github.com/team/repo"
            );
        }
        for input in [
            "https://gitcode.com/team/repo/",
            "git@gitcode.com:team/repo.git",
        ] {
            assert_eq!(
                Repository::parse(input).unwrap().url(),
                "https://gitcode.com/team/repo"
            );
        }
    }

    #[test]
    fn rejects_unrelated_hosts_and_non_repository_addresses() {
        for input in [
            "https://github.com.invalid/team/repo",
            "https://github.com@invalid.example/team/repo",
            "https://github.com/team/repo/issues/10",
            "https://github.com/team/repo?another=thing",
            "git@github.com:team/repo%2Fother",
        ] {
            assert!(Repository::parse(input).is_none());
        }
    }
}
