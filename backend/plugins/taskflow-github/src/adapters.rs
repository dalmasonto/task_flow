//! Real adapters: GitHub REST via reqwest, tokens via umbral-oauth.
//!
//! This is the only module that names `reqwest` or `umbral-oauth`. Everything
//! else in the plugin is written against the `GithubApi` / `GithubTokenSource`
//! traits and tested with fakes.

use async_trait::async_trait;
use serde_json::json;

use crate::api::{GithubApi, GithubError, IssueRef, NewIssue, PrChecks};
use crate::tokens::GithubTokenSource;

/// GitHub REST v3 client. Auth via `Authorization: Bearer <token>`.
pub struct ReqwestGithubApi {
    client: reqwest::Client,
}
impl ReqwestGithubApi {
    pub fn new() -> Self {
        Self { client: reqwest::Client::new() }
    }
}
impl Default for ReqwestGithubApi {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl GithubApi for ReqwestGithubApi {
    async fn create_issue(
        &self,
        token: &str,
        repo: &str,
        issue: NewIssue,
    ) -> Result<IssueRef, GithubError> {
        let resp = self
            .client
            .post(format!("https://api.github.com/repos/{repo}/issues"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "taskflow")
            .json(&json!({ "title": issue.title, "body": issue.body }))
            .send()
            .await
            .map_err(|e| GithubError::Other(e.to_string()))?;
        match resp.status().as_u16() {
            201 => {
                let v: serde_json::Value =
                    resp.json().await.map_err(|e| GithubError::Other(e.to_string()))?;
                Ok(IssueRef {
                    number: v["number"]
                        .as_i64()
                        .ok_or_else(|| GithubError::Other("issue response had no number".into()))?,
                    url: v["html_url"].as_str().unwrap_or_default().to_string(),
                })
            }
            401 => Err(GithubError::Unauthorized),
            404 => Err(GithubError::NotFound),
            s => Err(GithubError::Other(format!("github {s}"))),
        }
    }

    async fn add_comment(
        &self,
        token: &str,
        repo: &str,
        issue_number: i64,
        body: &str,
    ) -> Result<(), GithubError> {
        let resp = self
            .client
            .post(format!(
                "https://api.github.com/repos/{repo}/issues/{issue_number}/comments"
            ))
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "taskflow")
            .json(&json!({ "body": body }))
            .send()
            .await
            .map_err(|e| GithubError::Other(e.to_string()))?;
        match resp.status().as_u16() {
            201 => Ok(()),
            401 => Err(GithubError::Unauthorized),
            404 => Err(GithubError::NotFound),
            s => Err(GithubError::Other(format!("github {s}"))),
        }
    }

    async fn current_login(&self, token: &str) -> Result<String, GithubError> {
        let resp = self
            .client
            .get("https://api.github.com/user")
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "taskflow")
            .send()
            .await
            .map_err(|_| GithubError::Other("github /user request failed".into()))?;
        match resp.status().as_u16() {
            200 => {
                let v: serde_json::Value = resp.json().await.map_err(|_| GithubError::Other("github /user body".into()))?;
                v["login"].as_str().map(str::to_string).ok_or_else(|| GithubError::Other("github /user had no login".into()))
            }
            401 => Err(GithubError::Unauthorized),
            s => Err(GithubError::Other(format!("github {s}"))),
        }
    }

    async fn revoke_token(&self, token: &str) -> Result<(), GithubError> {
        // The app credentials umbral-oauth's GitHubProvider::from_env reads.
        let (Ok(id), Ok(secret)) = (std::env::var("UMBRAL_OAUTH_GITHUB_CLIENT_ID"), std::env::var("UMBRAL_OAUTH_GITHUB_CLIENT_SECRET")) else {
            return Ok(());
        };
        let resp = self
            .client
            .delete(format!("https://api.github.com/applications/{id}/token"))
            .basic_auth(id, Some(secret))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "taskflow")
            .json(&json!({ "access_token": token }))
            .send()
            .await
            .map_err(|_| GithubError::Other("github revoke request failed".into()))?;
        match resp.status().as_u16() {
            204 | 404 => Ok(()),
            s => Err(GithubError::Other(format!("github {s}"))),
        }
    }

    /// #1128: PR → head sha → check-runs; a branch ref goes straight to its
    /// check-runs. Legacy combined status fills in when a commit has no
    /// check runs at all (older CI integrations).
    async fn pr_checks(&self, token: &str, repo: &str, reference: &str) -> Result<PrChecks, GithubError> {
        async fn get_json(
            client: &reqwest::Client,
            token: &str,
            url: String,
        ) -> Result<serde_json::Value, GithubError> {
            let resp = client
                .get(&url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "taskflow")
                .send()
                .await
                .map_err(|e| GithubError::Other(e.to_string()))?;
            match resp.status().as_u16() {
                200 => resp.json().await.map_err(|e| GithubError::Other(e.to_string())),
                401 => Err(GithubError::Unauthorized),
                404 => Err(GithubError::NotFound),
                s => Err(GithubError::Other(format!("github {s}"))),
            }
        }
        // Percent-encode one path segment (branch names carry slashes).
        let seg = |s: &str| -> String {
            let mut out = String::new();
            for b in s.bytes() {
                match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(b as char),
                    _ => out.push_str(&format!("%{b:02X}")),
                }
            }
            out
        };

        let (mut url, sha) = match reference.parse::<i64>() {
            Ok(n) => {
                let pr = get_json(&self.client, token, format!("https://api.github.com/repos/{repo}/pulls/{n}")).await?;
                let sha = pr["head"]["sha"].as_str().unwrap_or_default().to_string();
                (pr["html_url"].as_str().unwrap_or_default().to_string(), sha)
            }
            Err(_) => (String::new(), reference.to_string()),
        };
        let ref_for_runs = if sha.is_empty() { reference.to_string() } else { sha.clone() };
        let runs = get_json(
            &self.client,
            token,
            format!("https://api.github.com/repos/{repo}/commits/{}/check-runs?per_page=100", seg(&ref_for_runs)),
        )
        .await?;
        let (mut failing, mut pending) = (Vec::new(), Vec::new());
        if url.is_empty() {
            url = runs["check_runs"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|r| r["html_url"].as_str())
                .unwrap_or_default()
                .to_string();
        }
        for run in runs["check_runs"].as_array().cloned().unwrap_or_default() {
            let name = run["name"].as_str().unwrap_or("check").to_string();
            if run["status"].as_str() != Some("completed") {
                pending.push(name);
            } else if !matches!(
                run["conclusion"].as_str(),
                Some("success" | "neutral" | "skipped")
            ) {
                failing.push(name);
            }
        }
        if runs["check_runs"].as_array().is_none_or(|a| a.is_empty()) {
            let combined = get_json(
                &self.client,
                token,
                format!("https://api.github.com/repos/{repo}/commits/{}/status", seg(&ref_for_runs)),
            )
            .await?;
            for st in combined["statuses"].as_array().cloned().unwrap_or_default() {
                let name = st["context"].as_str().unwrap_or("status").to_string();
                match st["state"].as_str() {
                    Some("pending") => pending.push(name),
                    Some("success") => {}
                    _ => failing.push(name),
                }
            }
            if url.is_empty() {
                url = combined["html_url"].as_str().unwrap_or_default().to_string();
            }
        }
        let state = if !failing.is_empty() {
            "failing"
        } else if !pending.is_empty() {
            "pending"
        } else {
            "passing"
        }
        .to_string();
        Ok(PrChecks { state, url, failing, pending })
    }
}

/// Reads a user's linked GitHub token from their `SocialAccount`. An expired
/// token is treated as "not linked" so the UI routes the user back through
/// connect instead of hitting a 401.
pub struct OauthTokenSource;

#[async_trait]
impl GithubTokenSource for OauthTokenSource {
    async fn token_for_user(&self, user_id: i64) -> Option<String> {
        use umbral_oauth::models::{SocialAccount, social_account};
        let account = SocialAccount::objects()
            .filter(social_account::USER.eq(user_id) & social_account::PROVIDER.eq("github"))
            .first()
            .await
            .ok()??;
        if let Some(expires_at) = account.expires_at {
            if expires_at < chrono::Utc::now() {
                return None;
            }
        }
        account.access_token.reveal().ok()
    }

    async fn account_for_user(&self, user_id: i64) -> Option<crate::tokens::AccountInfo> {
        use umbral_oauth::models::{SocialAccount, social_account};
        let account = SocialAccount::objects()
            .filter(social_account::USER.eq(user_id) & social_account::PROVIDER.eq("github"))
            .first()
            .await
            .ok()??;
        Some(crate::tokens::AccountInfo { connected_at: Some(account.created_at), scopes: account.scopes, account_id: account.provider_uid })
    }

    async fn disconnect(&self, user_id: i64) -> Option<String> {
        use umbral_oauth::models::{SocialAccount, social_account};
        let filter = social_account::USER.eq(user_id) & social_account::PROVIDER.eq("github");
        let account = SocialAccount::objects().filter(filter.clone()).first().await.ok()??;
        let token = account.access_token.reveal().ok();
        SocialAccount::objects().filter(filter).delete().await.ok()?;
        token.or(Some(String::new()))
    }
}
