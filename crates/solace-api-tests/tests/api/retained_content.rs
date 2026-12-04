//! Historical names/settings use owner-scoped ciphertext CAS, with no row or metadata replacement.

use reqwest::Method;
use serde_json::{Value, json};
use solace_api_tests::seed::fake_envelope;
use solace_api_types::e2ee::{RetainedContentInventory, RetainedContentKind};

use crate::calendars::create_calendar;
use crate::helpers::{TestApp, TestUser, expect_unauthorized, hex, ok};

const PATH: &str = "/api/e2ee/retained-content";
const HEADERS: [(&str, &str); 2] = [
    ("x-solace-encryption-version", "2"),
    ("x-solace-account-key-version", "2"),
];

async fn inventory(user: &mut TestUser) -> RetainedContentInventory {
    ok(user
        .agent
        .send(Method::GET, PATH, None, &HEADERS)
        .await
        .and_then(|r| r.expect_status(200))
        .and_then(|r| r.dto()))
}

fn current() -> String {
    let mut envelope: Value = serde_json::from_str(&fake_envelope()).expect("synthetic ciphertext");
    envelope["version"] = json!(2);
    envelope.to_string()
}

async fn migrate(app: &TestApp, user: &TestUser) {
    sqlx::query("INSERT INTO user_encryption_password (id, user_id, kdf_salt, wrapped_account_key, wrapped_search_key, key_version, updated_at) VALUES ($1, $2, 'salt', 'wrapped', 'wrapped', 2, now())")
        .bind(hex(12)).bind(&user.id).execute(&app.db).await.expect("migrated metadata");
}

fn body(row: &solace_api_types::e2ee::RetainedContent) -> Value {
    json!({"kind": row.kind, "id": row.id, "encryptionKeyVersion": row.encryption_key_version, "expectedEncryptedContent": row.encrypted_content, "encryptedContent": current()})
}

#[tokio::test]
async fn anonymous_calls_are_refused_before_validation() {
    let app = TestApp::spawn().await;
    let mut anon = app.anonymous();
    expect_unauthorized(&ok(anon.get(PATH).await));
    expect_unauthorized(&ok(anon.put(PATH, json!({})).await));
}

#[tokio::test]
async fn all_five_kinds_reseal_without_changing_identity_aad_format_or_metadata() {
    let app = TestApp::spawn().await;
    let mut user = app.user().await;
    create_calendar(&mut user, "blue").await;
    ok(user
        .post(
            "/api/categories",
            json!({"encryptedName": fake_envelope(), "color": "blue"}),
        )
        .await
        .expect_status(200));
    ok(user.get("/api/settings").await.expect_status(200));
    sqlx::query("UPDATE user_settings SET encrypted_preferences = $2 WHERE user_id = $1")
        .bind(&user.id)
        .bind(fake_envelope())
        .execute(&app.db)
        .await
        .expect("settings");
    for path in ["/api/mail-settings", "/api/recent-contacts"] {
        ok(user
            .put(path, json!({"encryptedContent": fake_envelope()}))
            .await
            .expect_status(200));
    }
    let before = inventory(&mut user).await;
    assert!(
        before.batch.is_empty(),
        "activation is separate from historical work"
    );
    migrate(&app, &user).await;
    let report = inventory(&mut user).await;
    assert_eq!(report.batch.len(), 5);
    for row in &report.batch {
        let (table, column) = match row.kind {
            RetainedContentKind::CalendarName => ("calendar", "encrypted_name"),
            RetainedContentKind::CategoryName => ("event_category", "encrypted_name"),
            RetainedContentKind::AppSettings => ("user_settings", "encrypted_preferences"),
            RetainedContentKind::MailSettings => ("user_mail_settings", "encrypted_content"),
            RetainedContentKind::RecentContacts => ("user_recent_contacts", "encrypted_content"),
        };
        let query = format!("SELECT to_jsonb(t) - '{column}' FROM {table} t WHERE id = $1");
        let metadata: Value = sqlx::query_scalar(&query)
            .bind(&row.id)
            .fetch_one(&app.db)
            .await
            .expect("metadata");
        ok(user
            .agent
            .send(Method::PUT, PATH, Some(body(row)), &HEADERS)
            .await
            .and_then(|r| r.expect_status(200)));
        let after: Value = sqlx::query_scalar(&query)
            .bind(&row.id)
            .fetch_one(&app.db)
            .await
            .expect("metadata");
        assert_eq!(metadata, after, "only ciphertext may change");
        ok(user
            .agent
            .send(Method::PUT, PATH, Some(body(row)), &HEADERS)
            .await
            .and_then(|r| r.expect_status(409)));
    }
    let report = inventory(&mut user).await;
    assert!(report.batch.is_empty());
    assert!(report.unmeasured.contains(&"mailMessages".into()));
    assert!(report.unmeasured.contains(&"infrastructureBackups".into()));
}

#[tokio::test]
async fn competing_devices_use_cas_and_foreign_accounts_never_replace_content() {
    let app = TestApp::spawn().await;
    let mut owner = app.user().await;
    let mut other = app.user().await;
    create_calendar(&mut owner, "blue").await;
    migrate(&app, &owner).await;
    migrate(&app, &other).await;
    let row = inventory(&mut owner).await.batch.remove(0);
    assert!(inventory(&mut other).await.batch.is_empty());
    ok(other
        .agent
        .send(Method::PUT, PATH, Some(body(&row)), &HEADERS)
        .await
        .and_then(|r| r.expect_status(409)));
    let mut first = owner.agent.clone();
    let mut second = owner.agent.clone();
    let request = body(&row);
    let (a, b) = tokio::join!(
        first.send(Method::PUT, PATH, Some(request.clone()), &HEADERS),
        second.send(Method::PUT, PATH, Some(request), &HEADERS)
    );
    let mut statuses = [ok(a).status.as_u16(), ok(b).status.as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    assert!(inventory(&mut owner).await.batch.is_empty());
}

#[tokio::test]
async fn bounded_batches_resume_and_invalid_envelopes_remain_visible() {
    let app = TestApp::spawn().await;
    let mut owner = app.user().await;
    for _ in 0..34 {
        create_calendar(&mut owner, "blue").await;
    }
    sqlx::query("UPDATE calendar SET encrypted_name = 'broken' WHERE id = (SELECT id FROM calendar WHERE user_id = $1 ORDER BY id LIMIT 1)").bind(&owner.id).execute(&app.db).await.expect("malformed");
    migrate(&app, &owner).await;
    let first = inventory(&mut owner).await;
    assert_eq!(first.batch.len(), 32);
    let count = &first.counts[0];
    assert_eq!(
        (count.total, count.generation_one, count.unclassified),
        (34, 33, 1)
    );
    for row in first.batch {
        ok(owner
            .agent
            .send(Method::PUT, PATH, Some(body(&row)), &HEADERS)
            .await
            .and_then(|r| r.expect_status(200)));
    }
    assert_eq!(inventory(&mut owner).await.batch.len(), 1);
    let mut request = body(&inventory(&mut owner).await.batch[0]);
    request["encryptedContent"] = json!(fake_envelope());
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(request), &HEADERS)
        .await
        .and_then(|r| r.expect_status(400)));
}

#[tokio::test]
async fn trashed_ciphertext_and_all_stored_reminders_remain_retirement_dependencies() {
    use crate::event_fixtures::{FUTURE_END, FUTURE_START, create_event, encrypted_event};
    let app = TestApp::spawn().await;
    let mut owner = app.user().await;
    let calendar = create_calendar(&mut owner, "blue").await.id.0;
    let event = create_event(
        &mut owner,
        &encrypted_event(&calendar, FUTURE_START, FUTURE_END),
    )
    .await
    .id;
    ok(owner.put(&format!("/api/notifications/event/{event}"), json!({"notifications": [{"notificationType": "browser", "minutesBefore": 15, "isEnabled": true}]})).await.expect_status(200));
    let report = inventory(&mut owner).await;
    let pending = report
        .counts
        .iter()
        .find(|c| c.kind == "pendingReminders")
        .expect("reminder count");
    assert_eq!(
        (pending.total, pending.generation_one, pending.unclassified),
        (1, 0, 1)
    );
    sqlx::query("UPDATE event_notification SET is_sent = true WHERE event_id = $1")
        .bind(&event.0)
        .execute(&app.db)
        .await
        .expect("sent");
    let report = inventory(&mut owner).await;
    assert_eq!(
        report
            .counts
            .iter()
            .find(|c| c.kind == "pendingReminders")
            .expect("pending")
            .total,
        0
    );
    assert_eq!(
        report
            .counts
            .iter()
            .find(|c| c.kind == "storedReminders")
            .expect("stored")
            .unclassified,
        1
    );
    ok(owner
        .delete(&format!("/api/events/{event}"))
        .await
        .expect_status(200));
    let report = inventory(&mut owner).await;
    let trash = report
        .counts
        .iter()
        .find(|c| c.kind == "trashEvents")
        .expect("trash");
    assert_eq!((trash.total, trash.generation_one), (1, 1));
    assert!(
        inventory(&mut app.user().await)
            .await
            .counts
            .iter()
            .all(|c| c.total == 0)
    );
}

#[tokio::test]
async fn obsolete_writers_and_ciphertext_or_aad_mismatches_cannot_replace_content() {
    let app = TestApp::spawn().await;
    let mut owner = app.user().await;
    create_calendar(&mut owner, "blue").await;
    migrate(&app, &owner).await;
    let row = inventory(&mut owner).await.batch.remove(0);
    let legacy_headers = [
        ("x-solace-encryption-version", "1"),
        ("x-solace-account-key-version", "1"),
    ];
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(body(&row)), &legacy_headers)
        .await
        .and_then(|r| r.expect_status(409)));
    let stale_headers = [
        ("x-solace-encryption-version", "2"),
        ("x-solace-account-key-version", "1"),
    ];
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(body(&row)), &stale_headers)
        .await
        .and_then(|r| r.expect_status(409)));
    let mut request = body(&row);
    request["encryptionKeyVersion"] = json!(2);
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(request), &HEADERS)
        .await
        .and_then(|r| r.expect_status(409)));
    let mut request = body(&row);
    request["expectedEncryptedContent"] = json!(format!(" {}", row.encrypted_content));
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(request), &HEADERS)
        .await
        .and_then(|r| r.expect_status(409)));
    assert_eq!(inventory(&mut owner).await.batch, vec![row]);
}

#[tokio::test]
async fn malformed_unknown_or_oversized_envelopes_never_change_stored_ciphertext() {
    let app = TestApp::spawn().await;
    let mut owner = app.user().await;
    create_calendar(&mut owner, "blue").await;
    migrate(&app, &owner).await;
    let row = inventory(&mut owner).await.batch.remove(0);
    let original = body(&row);
    let envelope: Value = serde_json::from_str(&current()).expect("current envelope");
    let mut extra = envelope.clone();
    extra["unexpected"] = json!({"nested": ["field"]});
    let mut nested = envelope.clone();
    nested["ciphertext"] = json!(["unexpected"]);
    let mut oversized_utf8 = envelope.clone();
    oversized_utf8["ciphertext"] = json!("é".repeat(40_000));
    for value in [
        "{".into(),
        extra.to_string(),
        nested.to_string(),
        oversized_utf8.to_string(),
    ] {
        let mut request = original.clone();
        request["encryptedContent"] = json!(value);
        let response = ok(owner
            .agent
            .send(Method::PUT, PATH, Some(request), &HEADERS)
            .await);
        ok(response.expect_error(
            400,
            "Validation Error",
            "Expected historical and current ciphertext envelopes.",
        ));
        assert_eq!(inventory(&mut owner).await.batch, vec![row.clone()]);
    }
    let mut original_envelope: Value =
        serde_json::from_str(&row.encrypted_content).expect("historical envelope");
    original_envelope["unexpected"] = json!(true);
    let unknown = original_envelope.to_string();
    sqlx::query("UPDATE calendar SET encrypted_name = $2 WHERE id = $1")
        .bind(&row.id)
        .bind(&unknown)
        .execute(&app.db)
        .await
        .expect("retained unknown envelope");
    let mut request = original.clone();
    request["expectedEncryptedContent"] = json!(unknown);
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(request), &HEADERS)
        .await
        .and_then(|r| r.expect_status(400)));
    assert_eq!(
        inventory(&mut owner).await.batch[0].encrypted_content,
        unknown
    );
    sqlx::query("UPDATE calendar SET encrypted_name = $2 WHERE id = $1")
        .bind(&row.id)
        .bind(&row.encrypted_content)
        .execute(&app.db)
        .await
        .expect("restore synthetic fixture");
    let overhead =
        envelope.to_string().len() - envelope["ciphertext"].as_str().expect("ciphertext").len();
    let mut at_limit = envelope;
    at_limit["ciphertext"] = json!("a".repeat(65_536 - overhead));
    let at_limit = at_limit.to_string();
    assert_eq!(at_limit.len(), 65_536);
    let mut request = original;
    request["encryptedContent"] = json!(at_limit);
    ok(owner
        .agent
        .send(Method::PUT, PATH, Some(request), &HEADERS)
        .await
        .and_then(|r| r.expect_status(200)));
    let stored: String = sqlx::query_scalar("SELECT encrypted_name FROM calendar WHERE id = $1")
        .bind(&row.id)
        .fetch_one(&app.db)
        .await
        .expect("resealed envelope");
    assert_eq!(stored, at_limit);
}
