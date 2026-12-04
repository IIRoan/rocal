//! Owner-scoped historical ciphertext inventory and identity-preserving compare-and-replace.

use sea_orm::{AccessMode, ConnectionTrait, IsolationLevel, Statement, TransactionTrait};
use serde_json::Value;
use solace_api_types::SuccessMessage;
use solace_api_types::e2ee::{
    ResealRetainedContentRequest, RetainedContent, RetainedContentCount, RetainedContentInventory,
    RetainedContentKind,
};

use crate::auth::guard::RouteUser;
use crate::error::AppError;
use crate::state::AppState;

const KINDS: [RetainedContentKind; 5] = [
    RetainedContentKind::CalendarName,
    RetainedContentKind::CategoryName,
    RetainedContentKind::AppSettings,
    RetainedContentKind::MailSettings,
    RetainedContentKind::RecentContacts,
];

fn target(kind: RetainedContentKind) -> (&'static str, &'static str, &'static str, &'static str) {
    match kind {
        RetainedContentKind::CalendarName => (
            "calendarName",
            "calendar",
            "encrypted_name",
            "encryption_key_version",
        ),
        RetainedContentKind::CategoryName => (
            "categoryName",
            "event_category",
            "encrypted_name",
            "encryption_key_version",
        ),
        RetainedContentKind::AppSettings => {
            ("appSettings", "user_settings", "encrypted_preferences", "1")
        }
        RetainedContentKind::MailSettings => (
            "mailSettings",
            "user_mail_settings",
            "encrypted_content",
            "encryption_key_version",
        ),
        RetainedContentKind::RecentContacts => (
            "recentContacts",
            "user_recent_contacts",
            "encrypted_content",
            "encryption_key_version",
        ),
    }
}

/// Invalid JSON remains unclassified instead of turning a malformed blob into an empty backlog.
fn generation(column: &str) -> String {
    format!(
        "CASE WHEN {column} IS JSON OBJECT THEN CASE WHEN {column}::jsonb ->> 'algorithm' = 'AES-GCM' AND jsonb_typeof({column}::jsonb -> 'iv') = 'string' AND {column}::jsonb ->> 'iv' <> '' AND jsonb_typeof({column}::jsonb -> 'ciphertext') = 'string' AND {column}::jsonb ->> 'ciphertext' <> '' THEN {column}::jsonb -> 'version' ELSE NULL END ELSE NULL END"
    )
}

async fn count<C: ConnectionTrait>(
    db: &C,
    owner: &str,
    kind: &str,
    source: &str,
) -> Result<RetainedContentCount, AppError> {
    let row = db.query_one_raw(Statement::from_sql_and_values(
        db.get_database_backend(),
        format!("SELECT count(*) AS total, count(*) FILTER (WHERE generation = '1'::jsonb) AS generation_one, count(*) FILTER (WHERE generation IS NULL OR generation NOT IN ('1'::jsonb, '2'::jsonb)) AS unclassified FROM ({source}) ciphertext"),
        [owner.into()],
    )).await?.ok_or_else(|| AppError::internal("retained count missing"))?;
    Ok(RetainedContentCount {
        kind: kind.into(),
        total: row.try_get("", "total")?,
        generation_one: row.try_get("", "generation_one")?,
        unclassified: row.try_get("", "unclassified")?,
    })
}

pub async fn inventory(
    state: &AppState,
    user: &RouteUser,
) -> Result<RetainedContentInventory, AppError> {
    let db = state
        .db
        .begin_with_config(
            Some(IsolationLevel::RepeatableRead),
            Some(AccessMode::ReadOnly),
        )
        .await?;
    let account_key_version = super::service::account_key_version(&db, &user.id).await?;
    let mut counts = Vec::new();
    let mut batch = Vec::new();
    let mut bytes = 0;
    for kind in KINDS {
        let (label, table, column, version) = target(kind);
        let generation = generation(column);
        counts.push(count(&db, &user.id, label, &format!("SELECT {generation} AS generation FROM {table} WHERE user_id = $1 AND {column} IS NOT NULL")).await?);
        if account_key_version < 2 {
            continue;
        }
        let rows = db.query_all_raw(Statement::from_sql_and_values(db.get_database_backend(), format!("SELECT id, {column} AS content, {version} AS version FROM {table} WHERE user_id = $1 AND {generation} = '1'::jsonb ORDER BY id LIMIT 32"), [user.id.as_str().into()])).await?;
        for row in rows {
            let encrypted_content: String = row.try_get("", "content")?;
            bytes += encrypted_content.len();
            if bytes > 524_288 {
                break;
            }
            batch.push(RetainedContent {
                kind,
                id: row.try_get("", "id")?,
                encrypted_content,
                encryption_key_version: row.try_get("", "version")?,
            });
        }
    }
    for (kind, source) in [
        ("liveEvents", format!("SELECT {} AS generation FROM calendar_event WHERE user_id = $1 AND subscription_id IS NULL AND encryption_state = 'encrypted'", generation("encrypted_content"))),
        ("trashEvents", format!("SELECT {} AS generation FROM event_trash t CROSS JOIN LATERAL jsonb_array_elements(t.rows -> 'events') e WHERE t.user_id = $1 AND e ->> 'subscription_id' IS NULL AND e ->> 'encryption_state' = 'encrypted'", generation("(e ->> 'encrypted_content')"))),
        ("subscriptionUrls", format!("SELECT {} AS generation FROM calendar_subscription WHERE user_id = $1 AND encrypted_url IS NOT NULL", generation("encrypted_url"))),
        ("pendingReminders", "SELECT NULL::jsonb AS generation FROM event_notification n JOIN calendar_event e ON e.id = n.event_id WHERE e.user_id = $1 AND NOT n.is_sent AND n.is_enabled AND n.notification_time > (now() AT TIME ZONE 'UTC')".into()),
        ("storedReminders", "SELECT NULL::jsonb AS generation FROM event_notification n JOIN calendar_event e ON e.id = n.event_id WHERE e.user_id = $1".into()),
        ("trashedReminders", "SELECT NULL::jsonb AS generation FROM event_trash t CROSS JOIN LATERAL jsonb_array_elements(t.rows -> 'reminders') n WHERE t.user_id = $1".into()),
    ] {
        counts.push(count(&db, &user.id, kind, &source).await?);
    }
    db.commit().await?;
    Ok(RetainedContentInventory {
        account_key_version,
        counts,
        batch,
        unmeasured: [
            "mailMessages",
            "mailDrafts",
            "mailSent",
            "mailAttachments",
            "mailboxNames",
            "mailVaultHistory",
            "deviceRecoveryCopies",
            "infrastructureBackups",
        ]
        .map(str::to_owned)
        .to_vec(),
    })
}

fn is_generation(content: &str, expected: i64) -> bool {
    serde_json::from_str::<Value>(content)
        .ok()
        .is_some_and(|value| {
            value.get("version").and_then(Value::as_i64) == Some(expected)
                && value.get("algorithm").and_then(Value::as_str) == Some("AES-GCM")
                && value
                    .get("iv")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                && value
                    .get("ciphertext")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
        })
}

pub async fn reseal(
    state: &AppState,
    user: &RouteUser,
    request: ResealRetainedContentRequest,
) -> Result<SuccessMessage, AppError> {
    if super::service::account_key_version(&state.db, &user.id).await? < 2 {
        return Err(AppError::Conflict(
            "Migrate the account key before resealing content.".into(),
        ));
    }
    if !is_generation(&request.expected_encrypted_content, 1)
        || !is_generation(&request.encrypted_content, 2)
    {
        return Err(AppError::validation(
            "Expected historical and current ciphertext envelopes.",
        ));
    }
    let (_, table, column, version) = target(request.kind);
    // Table and column names come only from the closed enum; every caller value is a bound parameter.
    let changed = state.db.execute_raw(Statement::from_sql_and_values(state.db.get_database_backend(), format!("UPDATE {table} SET {column} = $1 WHERE id = $2 AND user_id = $3 AND {column} = $4 AND {version} = $5"), [request.encrypted_content.into(), request.id.into(), user.id.as_str().into(), request.expected_encrypted_content.into(), request.encryption_key_version.into()])).await?.rows_affected();
    if changed == 0 {
        return Err(AppError::Conflict(
            "Content changed or is no longer available.".into(),
        ));
    }
    Ok(SuccessMessage {
        success: true,
        message: "Content resealed".into(),
    })
}
