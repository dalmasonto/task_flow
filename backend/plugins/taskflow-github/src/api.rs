//! The GitHub API boundary. Everything outbound goes through `GithubApi`, so
//! handlers are testable against `FakeGithubApi` with no network.

use std::sync::Mutex;

use async_trait::async_trait;

#[derive(Debug, Clone)]
pub struct NewIssue {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone)]
pub struct IssueRef {
    pub number: i64,
    pub url: String,
}

#[derive(Debug)]
pub enum GithubError {
    Unauthorized,
    NotFound,
    Other(String),
}

/// #1128: the summarised CI verdict for a PR (by number) or a branch ref.
#[derive(Debug, Clone, PartialEq)]
pub struct PrChecks {
    /// `passing` | `failing` | `pending`.
    pub state: String,
    /// PR/check URL to link to (may be empty when GitHub gives none).
    pub url: String,
    /// Names of failing checks/statuses.
    pub failing: Vec<String>,
    /// Names of checks still running/queued.
    pub pending: Vec<String>,
}

#[async_trait]
pub trait GithubApi: Send + Sync {
    async fn create_issue(
        &self,
        token: &str,
        repo: &str,
        issue: NewIssue,
    ) -> Result<IssueRef, GithubError>;

    async fn add_comment(
        &self,
        token: &str,
        repo: &str,
        issue_number: i64,
        body: &str,
    ) -> Result<(), GithubError>;

    /// #1135: the GitHub `login` this token belongs to (`GET /user`).
    async fn current_login(&self, token: &str) -> Result<String, GithubError>;

    /// #1135: revoke this token at GitHub (best effort; a no-op when the app
    /// credentials aren't configured).
    async fn revoke_token(&self, token: &str) -> Result<(), GithubError>;

    /// #1128: check runs (and legacy combined status) for a PR number (as a
    /// string) or a branch ref, summarised for caching on the task.
    async fn pr_checks(&self, token: &str, repo: &str, reference: &str) -> Result<PrChecks, GithubError>;
}

/// In-memory test double: records every call, returns a scripted issue ref.
pub struct FakeGithubApi {
    ref_number: i64,
    ref_url: String,
    created: Mutex<Vec<(String, String, NewIssue)>>,
    comments: Mutex<Vec<(String, String, i64, String)>>,
    /// #1135: `current_login` answers this (None: an error), and counts calls.
    pub login: Mutex<Option<String>>,
    pub login_calls: Mutex<usize>,
    pub revoked: Mutex<Vec<String>>,
    /// #1128: scripted `pr_checks` answer (None: a passing, check-free verdict).
    pub pr_checks_result: Mutex<Option<PrChecks>>,
    pub pr_checks_calls: Mutex<Vec<(String, String, String)>>,
}

impl FakeGithubApi {
    pub fn returning(number: i64, url: &str) -> Self {
        Self {
            ref_number: number,
            ref_url: url.to_string(),
            created: Mutex::new(Vec::new()),
            comments: Mutex::new(Vec::new()),
            login: Mutex::new(Some("octocat".into())),
            login_calls: Mutex::new(0),
            revoked: Mutex::new(Vec::new()),
            pr_checks_result: Mutex::new(None),
            pr_checks_calls: Mutex::new(Vec::new()),
        }
    }
    pub fn created_issues(&self) -> Vec<(String, String, NewIssue)> {
        self.created.lock().unwrap().clone()
    }
    pub fn comments(&self) -> Vec<(String, String, i64, String)> {
        self.comments.lock().unwrap().clone()
    }
}

#[async_trait]
impl GithubApi for FakeGithubApi {
    async fn create_issue(
        &self,
        token: &str,
        repo: &str,
        issue: NewIssue,
    ) -> Result<IssueRef, GithubError> {
        self.created
            .lock()
            .unwrap()
            .push((token.to_string(), repo.to_string(), issue));
        Ok(IssueRef { number: self.ref_number, url: self.ref_url.clone() })
    }

    async fn add_comment(
        &self,
        token: &str,
        repo: &str,
        issue_number: i64,
        body: &str,
    ) -> Result<(), GithubError> {
        self.comments.lock().unwrap().push((
            token.to_string(),
            repo.to_string(),
            issue_number,
            body.to_string(),
        ));
        Ok(())
    }

    async fn current_login(&self, _token: &str) -> Result<String, GithubError> {
        *self.login_calls.lock().unwrap() += 1;
        self.login.lock().unwrap().clone().ok_or_else(|| GithubError::Other("github 500".into()))
    }

    async fn revoke_token(&self, token: &str) -> Result<(), GithubError> {
        self.revoked.lock().unwrap().push(token.to_string());
        Ok(())
    }

    async fn pr_checks(&self, token: &str, repo: &str, reference: &str) -> Result<PrChecks, GithubError> {
        self.pr_checks_calls
            .lock()
            .unwrap()
            .push((token.to_string(), repo.to_string(), reference.to_string()));
        Ok(self.pr_checks_result.lock().unwrap().clone().unwrap_or(PrChecks {
            state: "passing".into(),
            url: String::new(),
            failing: Vec::new(),
            pending: Vec::new(),
        }))
    }
}
