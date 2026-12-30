//! #TSK1806: Account-level & Public Verified Skills.
//!
//! Skills are scoped to `owner_user` (independent of projects and orgs) so any
//! agent linked by that user can access them across projects.
//!
//! Security rules enforced strictly server-side:
//! - Private skills are readable only by their owner user, moderators/admins,
//!   and agents whose `linked_by` matches `owner_user` (403 otherwise).
//! - Unverified/pending/rejected public skills are NEVER returned in the public
//!   directory or cross-account `search_skills` results.
//! - Content updates on a verified public skill reset `verification_status` to
//!   `unverified` and clear `verified_by` / `verified_at`.
//! - Secrets are scanned on every create/update and refused with 400.

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use taskflow_agents::models::{TaskflowAgent, taskflow_agent};
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::{AuthUser, RequireAuth, auth_user};

use crate::models::{
    AccountSkill, SkillVerificationStatus, SkillVisibility, account_skill,
};
use crate::redact;

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_TITLE_LEN: usize = 200;
const MAX_DESC_LEN: usize = 600;
const MAX_BODY_LEN: usize = 200_000;
const MAX_REASON_LEN: usize = 500;
const MAX_LIMIT: usize = 100;
const DEFAULT_LIMIT: usize = 50;

fn err(status: StatusCode, code: &str) -> ApiError {
    (status, Json(json!({ "error": code })))
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    err(StatusCode::INTERNAL_SERVER_ERROR, &format!("db_error: {e}"))
}

fn parse_tags(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

fn serialize_tags(tags: &[String]) -> Option<String> {
    let cleaned: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty() && t.len() <= 60)
        .take(20)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        serde_json::to_string(&cleaned).ok()
    }
}

fn check_secrets(title: &str, description: &str, body: &str) -> Result<(), ApiError> {
    let mut findings = Vec::new();
    for (field, text) in [
        ("title", title),
        ("description", description),
        ("body", body),
    ] {
        for f in redact::scan_secrets(text) {
            findings.push(json!({
                "field": field,
                "rule": f.rule,
                "line": f.line,
            }));
        }
    }
    if findings.is_empty() {
        Ok(())
    } else {
        Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "secret_detected",
                "findings": findings,
            })),
        ))
    }
}

async fn is_moderator(user_id: i64) -> bool {
    AuthUser::objects()
        .filter(auth_user::ID.eq(user_id))
        .first()
        .await
        .ok()
        .flatten()
        .is_some_and(|u| u.is_superuser || u.is_staff)
}

async fn agent_owner_user_id(agent_id: i64) -> Result<Option<i64>, ApiError> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(internal)?;
    Ok(agent.and_then(|a| a.linked_by.as_ref().map(|fk| fk.id())))
}

fn visibility_str(v: SkillVisibility) -> &'static str {
    match v {
        SkillVisibility::Private => "private",
        SkillVisibility::Public => "public",
    }
}

fn status_str(s: SkillVerificationStatus) -> &'static str {
    match s {
        SkillVerificationStatus::Unverified => "unverified",
        SkillVerificationStatus::PendingReview => "pending_review",
        SkillVerificationStatus::Verified => "verified",
        SkillVerificationStatus::Rejected => "rejected",
    }
}

fn parse_visibility(raw: &str) -> Result<SkillVisibility, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "private" => Ok(SkillVisibility::Private),
        "public" => Ok(SkillVisibility::Public),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_visibility")),
    }
}

fn parse_verification_status(raw: &str) -> Result<SkillVerificationStatus, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "unverified" => Ok(SkillVerificationStatus::Unverified),
        "pending_review" => Ok(SkillVerificationStatus::PendingReview),
        "verified" => Ok(SkillVerificationStatus::Verified),
        "rejected" => Ok(SkillVerificationStatus::Rejected),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_verification_status")),
    }
}

/// Summary representation for listings (never includes `body`).
fn skill_summary_json(s: &AccountSkill) -> Value {
    json!({
        "id": s.id,
        "owner_user_id": s.owner_user.id(),
        "title": s.title,
        "description": s.description,
        "visibility": visibility_str(s.visibility),
        "verification_status": status_str(s.verification_status),
        "verified_by": s.verified_by.as_ref().map(|fk| fk.id()),
        "verified_at": s.verified_at,
        "rejection_reason": s.rejection_reason,
        "tags": parse_tags(s.tags_json.as_deref()),
        "version": s.version,
        "created_at": s.created_at,
        "updated_at": s.updated_at,
    })
}

/// Full representation including markdown `body`.
fn skill_full_json(s: &AccountSkill) -> Value {
    let mut v = skill_summary_json(s);
    if let Some(obj) = v.as_object_mut() {
        obj.insert("body".to_string(), json!(s.body));
    }
    v
}

fn sort_newest_first(rows: &mut [AccountSkill]) {
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.id.cmp(&a.id))
    });
}

fn matches_query(s: &AccountSkill, q: Option<&str>, tag: Option<&str>) -> bool {
    if let Some(t) = tag.map(str::trim).filter(|t| !t.is_empty()) {
        let needle = t.to_ascii_lowercase();
        let tags = parse_tags(s.tags_json.as_deref());
        if !tags.iter().any(|item| item.to_ascii_lowercase() == needle) {
            return false;
        }
    }
    if let Some(q) = q.map(str::trim).filter(|q| !q.is_empty()) {
        let needle = q.to_ascii_lowercase();
        let haystack_title = s.title.to_ascii_lowercase();
        let haystack_desc = s.description.to_ascii_lowercase();
        let haystack_body = s.body.to_ascii_lowercase();
        let tags_match = parse_tags(s.tags_json.as_deref())
            .iter()
            .any(|t| t.to_ascii_lowercase().contains(&needle));
        if !haystack_title.contains(&needle)
            && !haystack_desc.contains(&needle)
            && !haystack_body.contains(&needle)
            && !tags_match
        {
            return false;
        }
    }
    true
}

fn clamp_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

// ---------------------------------------------------------------------------
// Human handlers
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ListSkillsQuery {
    pub visibility: Option<String>,
    pub verification_status: Option<String>,
    pub q: Option<String>,
    pub tag: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// GET /api/taskflow/skills — list skills owned by the authenticated user.
pub async fn list_my_skills(
    RequireAuth(user_id): RequireAuth<i64>,
    Query(query): Query<ListSkillsQuery>,
) -> ApiResult {
    let vis_filter = query
        .visibility
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_visibility)
        .transpose()?;
    let status_filter = query
        .verification_status
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_verification_status)
        .transpose()?;

    let mut rows = AccountSkill::objects()
        .filter(account_skill::OWNER_USER.eq(user_id))
        .fetch()
        .await
        .map_err(internal)?;
    sort_newest_first(&mut rows);

    let offset = query.offset.unwrap_or(0);
    let limit = clamp_limit(query.limit);
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|s| vis_filter.is_none_or(|v| s.visibility == v))
        .filter(|s| status_filter.is_none_or(|st| s.verification_status == st))
        .filter(|s| matches_query(s, query.q.as_deref(), query.tag.as_deref()))
        .skip(offset)
        .take(limit)
        .map(|s| skill_summary_json(&s))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "skills": filtered }))))
}

#[derive(Debug, Deserialize)]
pub struct CreateSkillPayload {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub body: String,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub submit_for_review: bool,
}

/// POST /api/taskflow/skills — create a new account-level skill.
pub async fn create_skill(
    RequireAuth(user_id): RequireAuth<i64>,
    Json(payload): Json<CreateSkillPayload>,
) -> ApiResult {
    let title = payload.title.trim();
    let description = payload.description.trim();
    let body = payload.body.as_str();

    if title.is_empty() || title.len() > MAX_TITLE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
    }
    if description.len() > MAX_DESC_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "description_too_long"));
    }
    if body.trim().is_empty() || body.len() > MAX_BODY_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_body"));
    }
    check_secrets(title, description, body)?;

    let visibility = match payload.visibility.as_deref() {
        Some(v) if !v.trim().is_empty() => parse_visibility(v)?,
        _ => SkillVisibility::Private,
    };
    let verification_status = if visibility == SkillVisibility::Public && payload.submit_for_review
    {
        SkillVerificationStatus::PendingReview
    } else {
        SkillVerificationStatus::Unverified
    };

    let now = Utc::now();
    let row = AccountSkill {
        id: 0,
        owner_user: ForeignKey::new(user_id),
        title: title.to_string(),
        description: description.to_string(),
        body: body.to_string(),
        visibility,
        verification_status,
        verified_by: None,
        verified_at: None,
        rejection_reason: None,
        tags_json: serialize_tags(&payload.tags),
        version: 1,
        created_at: Some(now),
        updated_at: Some(now),
    };
    let created = AccountSkill::objects().create(row).await.map_err(internal)?;
    Ok((StatusCode::CREATED, Json(skill_full_json(&created))))
}

/// GET /api/taskflow/skills/public — browse/search verified public skills.
/// Never returns private or unverified/pending/rejected public skills.
pub async fn list_public_skills(Query(query): Query<ListSkillsQuery>) -> ApiResult {
    let mut rows = AccountSkill::objects()
        .filter(
            account_skill::VISIBILITY.eq("public")
                & account_skill::VERIFICATION_STATUS.eq("verified"),
        )
        .fetch()
        .await
        .map_err(internal)?;
    sort_newest_first(&mut rows);

    let offset = query.offset.unwrap_or(0);
    let limit = clamp_limit(query.limit);
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|s| matches_query(s, query.q.as_deref(), query.tag.as_deref()))
        .skip(offset)
        .take(limit)
        .map(|s| skill_summary_json(&s))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "skills": filtered }))))
}

/// GET /api/taskflow/skills/{skill_id} — read full skill (ACL enforced).
pub async fn get_skill(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(skill_id): Path<i64>,
) -> ApiResult {
    let skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    let is_owner = skill.owner_user.id() == user_id;
    let is_public_verified = skill.visibility == SkillVisibility::Public
        && skill.verification_status == SkillVerificationStatus::Verified;

    if !is_owner && !is_public_verified && !is_moderator(user_id).await {
        return Err(err(StatusCode::FORBIDDEN, "forbidden"));
    }

    Ok((StatusCode::OK, Json(skill_full_json(&skill))))
}

#[derive(Debug, Deserialize)]
pub struct UpdateSkillPayload {
    pub title: Option<String>,
    pub description: Option<String>,
    pub body: Option<String>,
    pub visibility: Option<String>,
    pub tags: Option<Vec<String>>,
}

/// PATCH /api/taskflow/skills/{skill_id} — update skill (owner only).
/// Editing content of a verified public skill resets verification status to
/// `unverified` so unreviewed changes cannot remain publicly verified.
pub async fn update_skill(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(skill_id): Path<i64>,
    Json(payload): Json<UpdateSkillPayload>,
) -> ApiResult {
    let mut skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    if skill.owner_user.id() != user_id {
        return Err(err(StatusCode::FORBIDDEN, "forbidden"));
    }

    let mut content_changed = false;
    if let Some(title) = payload.title {
        let t = title.trim();
        if t.is_empty() || t.len() > MAX_TITLE_LEN {
            return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
        }
        if t != skill.title {
            skill.title = t.to_string();
            content_changed = true;
        }
    }
    if let Some(description) = payload.description {
        let d = description.trim();
        if d.len() > MAX_DESC_LEN {
            return Err(err(StatusCode::BAD_REQUEST, "description_too_long"));
        }
        if d != skill.description {
            skill.description = d.to_string();
            content_changed = true;
        }
    }
    if let Some(body) = payload.body {
        if body.trim().is_empty() || body.len() > MAX_BODY_LEN {
            return Err(err(StatusCode::BAD_REQUEST, "invalid_body"));
        }
        if body != skill.body {
            skill.body = body;
            content_changed = true;
        }
    }
    if let Some(tags) = payload.tags {
        skill.tags_json = serialize_tags(&tags);
        content_changed = true;
    }
    if let Some(vis) = payload.visibility {
        let new_vis = parse_visibility(&vis)?;
        if new_vis != skill.visibility {
            skill.visibility = new_vis;
            if new_vis == SkillVisibility::Private {
                skill.verification_status = SkillVerificationStatus::Unverified;
                skill.verified_by = None;
                skill.verified_at = None;
                skill.rejection_reason = None;
            }
        }
    }

    check_secrets(&skill.title, &skill.description, &skill.body)?;

    if content_changed {
        skill.version += 1;
        if skill.verification_status == SkillVerificationStatus::Verified
            || skill.verification_status == SkillVerificationStatus::PendingReview
        {
            skill.verification_status = SkillVerificationStatus::Unverified;
            skill.verified_by = None;
            skill.verified_at = None;
            skill.rejection_reason = None;
        }
    }
    skill.updated_at = Some(Utc::now());

    let saved = AccountSkill::objects().save(skill).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(skill_full_json(&saved))))
}

/// DELETE /api/taskflow/skills/{skill_id} — delete a skill (owner or moderator).
pub async fn delete_skill(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(skill_id): Path<i64>,
) -> ApiResult {
    let skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    if skill.owner_user.id() != user_id && !is_moderator(user_id).await {
        return Err(err(StatusCode::FORBIDDEN, "forbidden"));
    }

    AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .delete()
        .await
        .map_err(internal)?;

    Ok((StatusCode::OK, Json(json!({ "deleted": skill_id }))))
}

/// POST /api/taskflow/skills/{skill_id}/submit — submit a public skill for review.
pub async fn submit_for_verification(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(skill_id): Path<i64>,
) -> ApiResult {
    let mut skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    if skill.owner_user.id() != user_id {
        return Err(err(StatusCode::FORBIDDEN, "forbidden"));
    }
    if skill.visibility != SkillVisibility::Public {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "skill_must_be_public_to_submit",
        ));
    }

    skill.verification_status = SkillVerificationStatus::PendingReview;
    skill.rejection_reason = None;
    skill.updated_at = Some(Utc::now());

    let saved = AccountSkill::objects().save(skill).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(skill_summary_json(&saved))))
}

// ---------------------------------------------------------------------------
// Admin / Moderator verification queue
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ModerationQueueQuery {
    pub status: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// GET /api/taskflow/skills/moderation/queue — pending public skills (moderators only).
pub async fn moderation_queue(
    RequireAuth(user_id): RequireAuth<i64>,
    Query(query): Query<ModerationQueueQuery>,
) -> ApiResult {
    if !is_moderator(user_id).await {
        return Err(err(StatusCode::FORBIDDEN, "moderator_required"));
    }

    let status_val = match query.status.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(s) => status_str(parse_verification_status(s)?),
        None => "pending_review",
    };

    let mut rows = AccountSkill::objects()
        .filter(
            account_skill::VISIBILITY.eq("public")
                & account_skill::VERIFICATION_STATUS.eq(status_val),
        )
        .fetch()
        .await
        .map_err(internal)?;
    sort_newest_first(&mut rows);

    let offset = query.offset.unwrap_or(0);
    let limit = clamp_limit(query.limit);
    let out: Vec<Value> = rows
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|s| skill_full_json(&s))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "skills": out }))))
}

#[derive(Debug, Deserialize)]
pub struct VerifySkillPayload {
    /// "verified" or "rejected"
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// POST /api/taskflow/skills/{skill_id}/verify — approve or reject a public skill.
/// Records `verified_by` and `verified_at` for auditability.
pub async fn verify_skill(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(skill_id): Path<i64>,
    Json(payload): Json<VerifySkillPayload>,
) -> ApiResult {
    if !is_moderator(user_id).await {
        return Err(err(StatusCode::FORBIDDEN, "moderator_required"));
    }

    let mut skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    if skill.visibility != SkillVisibility::Public {
        return Err(err(StatusCode::BAD_REQUEST, "skill_is_private"));
    }

    let new_status = match payload.decision.trim().to_ascii_lowercase().as_str() {
        "verified" | "approve" | "approved" => SkillVerificationStatus::Verified,
        "rejected" | "reject" => SkillVerificationStatus::Rejected,
        _ => return Err(err(StatusCode::BAD_REQUEST, "invalid_decision")),
    };

    let reason = payload
        .reason
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty());
    if reason.as_ref().is_some_and(|r| r.len() > MAX_REASON_LEN) {
        return Err(err(StatusCode::BAD_REQUEST, "reason_too_long"));
    }

    let now = Utc::now();
    skill.verification_status = new_status;
    skill.verified_by = Some(ForeignKey::new(user_id));
    skill.verified_at = Some(now);
    skill.rejection_reason = if new_status == SkillVerificationStatus::Rejected {
        reason
    } else {
        None
    };
    skill.updated_at = Some(now);

    let saved = AccountSkill::objects().save(skill).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(skill_summary_json(&saved))))
}

// ---------------------------------------------------------------------------
// Agent handlers (MCP tools: list_skills, search_skills, read_skill)
// ---------------------------------------------------------------------------

/// GET /api/taskflow/agents/skills — `list_skills` for the agent's owner account.
/// Returns metadata only (no `body`).
pub async fn agent_list_skills(RequireAgent(agent): RequireAgent) -> ApiResult {
    let Some(owner_id) = agent_owner_user_id(agent.agent_id).await? else {
        return Ok((StatusCode::OK, Json(json!({ "skills": [] }))));
    };

    let mut rows = AccountSkill::objects()
        .filter(account_skill::OWNER_USER.eq(owner_id))
        .fetch()
        .await
        .map_err(internal)?;
    sort_newest_first(&mut rows);

    let out: Vec<Value> = rows.iter().map(skill_summary_json).collect();
    Ok((StatusCode::OK, Json(json!({ "skills": out }))))
}

#[derive(Debug, Deserialize)]
pub struct AgentSearchQuery {
    pub q: Option<String>,
    pub tag: Option<String>,
    pub limit: Option<usize>,
}

/// GET /api/taskflow/agents/skills/search — `search_skills` across the agent's
/// owner account skills AND public **verified** skills.
/// NEVER returns unverified public skills from other users or other users' private skills.
pub async fn agent_search_skills(
    RequireAgent(agent): RequireAgent,
    Query(query): Query<AgentSearchQuery>,
) -> ApiResult {
    let owner_id = agent_owner_user_id(agent.agent_id).await?;
    let limit = clamp_limit(query.limit);

    let mut combined: Vec<AccountSkill> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(uid) = owner_id {
        let mut own = AccountSkill::objects()
            .filter(account_skill::OWNER_USER.eq(uid))
            .fetch()
            .await
            .map_err(internal)?;
        sort_newest_first(&mut own);
        for s in own {
            if seen.insert(s.id) {
                combined.push(s);
            }
        }
    }

    let mut public_verified = AccountSkill::objects()
        .filter(
            account_skill::VISIBILITY.eq("public")
                & account_skill::VERIFICATION_STATUS.eq("verified"),
        )
        .fetch()
        .await
        .map_err(internal)?;
    sort_newest_first(&mut public_verified);
    for s in public_verified {
        if seen.insert(s.id) {
            combined.push(s);
        }
    }

    let filtered: Vec<Value> = combined
        .into_iter()
        .filter(|s| matches_query(s, query.q.as_deref(), query.tag.as_deref()))
        .take(limit)
        .map(|s| skill_summary_json(&s))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "skills": filtered }))))
}

/// GET /api/taskflow/agents/skills/{skill_id} — `read_skill` with strict ACL.
pub async fn agent_read_skill(
    RequireAgent(agent): RequireAgent,
    Path(skill_id): Path<i64>,
) -> ApiResult {
    let skill = AccountSkill::objects()
        .filter(account_skill::ID.eq(skill_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "skill_not_found"))?;

    let owner_id = agent_owner_user_id(agent.agent_id).await?;
    let is_owner = owner_id.is_some_and(|uid| uid == skill.owner_user.id());
    let is_public_verified = skill.visibility == SkillVisibility::Public
        && skill.verification_status == SkillVerificationStatus::Verified;

    if !is_owner && !is_public_verified {
        return Err(err(StatusCode::FORBIDDEN, "forbidden"));
    }

    Ok((StatusCode::OK, Json(skill_full_json(&skill))))
}
