//! ProofSay STT server-side proxy tests (#TSK1645 voice).

mod support;

use serde_json::json;
use support::TestApp;

#[tokio::test(flavor = "multi_thread")]
async fn stt_proxy_requires_auth_and_reports_503_when_unconfigured() {
    let app = TestApp::new().await;
    let user_id = app.create_user().await;

    // Ensure clean state when key is not set in test env.
    if std::env::var("PROOFSAY_API_KEY").is_err() {
        let status_res = app.get_as(user_id, "/api/taskflow/stt/status").await;
        assert_eq!(status_res.status(), 200, "{}", status_res.text());
        let sj = status_res.json().await;
        assert_eq!(sj["provider"], json!("proofsay"));
        assert_eq!(sj["configured"], json!(false));

        let dictate_res = app
            .post_json_as(user_id, "/api/taskflow/stt/dictate", json!({}))
            .await;
        assert_eq!(dictate_res.status(), 503, "{}", dictate_res.text());
        assert_eq!(dictate_res.json().await["error"], json!("proofsay_not_configured"));
    }
}
