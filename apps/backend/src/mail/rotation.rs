//! Mail key rotation: the vault holding the new key is stored before Stalwart or the directory switch to it, so a failed step resumes from that vault.

use pgp::composed::Any;
use pgp::types::{KeyDetails, KeyVersion};
use solace_api_types::SuccessMessage;
use solace_api_types::mail::{MailAccountId, MailKeyRotationRequest, MailSignup};

use super::queries::{self, RotatedKey};
use super::{bridge, service};
use crate::auth::guard::RouteUser;
use crate::error::AppError;
use crate::http::zod::js_trim;
use crate::integrations::stalwart::admin::Admin;
use crate::state::AppState;

/// RFC 9980 ML-KEM-768+X25519; rpgp without its `pqc` feature still parses and fingerprints it.
const ML_KEM_768_X25519: u8 = 35;
/// RFC 9580 Ed25519, the signing-only primary of every mail key clients generate.
const ED25519: u8 = 27;
/// The directory's `key_algorithm` for a key that encrypts only with ML-KEM-768+X25519.
pub const POST_QUANTUM_KEY_ALGORITHM: &str = "openpgp-mlkem768-x25519";
/// The vault secret of a rotated vault is sealed under the version 2 account key.
const ROTATION_WRAP_ALGORITHM: &str = "e2ee-account-key-v2";

/// Exactly the shape clients generate: a v4 Ed25519 primary and one ML-KEM-768+X25519 subkey, so nothing else can encrypt.
pub fn is_post_quantum_key(armored: &str) -> bool {
    let Ok((Any::PublicKey(key), _)) = Any::from_string(armored) else {
        return false;
    };
    matches!(key.primary_key.version(), KeyVersion::V4)
        && u8::from(key.primary_key.algorithm()) == ED25519
        && matches!(
            key.public_subkeys.as_slice(),
            [subkey] if u8::from(subkey.key.algorithm()) == ML_KEM_768_X25519
        )
}

/// Replaces the mailbox key; the account key must already be version 2 so the new vault secret is never sealed under the old one.
pub async fn rotate_key(
    state: &AppState,
    user: &RouteUser,
    request: MailKeyRotationRequest,
) -> Result<MailSignup, AppError> {
    let _lock = queries::acquire_provisioning_lock(state, &user.id).await?;
    if crate::e2ee::service::account_key_version(&state.db, &user.id).await? < 2 {
        return Err(AppError::Conflict(
            "Upgrade your account encryption key before your mail key.".into(),
        ));
    }
    if js_trim(&request.wrap_algorithm) != ROTATION_WRAP_ALGORITHM {
        return Err(AppError::field(
            "The vault secret must be sealed to your upgraded account key.",
            "wrapAlgorithm",
        ));
    }
    let Some(wrapped_secret) = service::optional_text(Some(&request.wrapped_secret)) else {
        return Err(AppError::field(
            "A vault secret sealed to your account key is required.",
            "wrappedSecret",
        ));
    };
    let public_key_armored = js_trim(&request.public_key_armored).to_owned();
    let fingerprint = service::verified_key_fingerprint(
        &public_key_armored,
        &service::normalize_fingerprint(&request.fingerprint),
    )?;
    if !is_post_quantum_key(&public_key_armored) {
        return Err(AppError::field(
            "The new mailbox key must encrypt only with ML-KEM-768+X25519.",
            "publicKeyArmored",
        ));
    }
    let created_at = service::key_created_at(&request.created_at)?;
    let encrypted_vault_b64 = js_trim(&request.encrypted_vault_b64).to_owned();
    let vault = service::stored_vault(
        request.vault_version,
        encrypted_vault_b64.clone(),
        &request.kdf,
        &request.kdf_params,
        wrapped_secret,
        Some(ROTATION_WRAP_ALGORITHM.to_owned()),
    )?;
    let missing =
        || AppError::NotFound("No encrypted vault backup was found for this mailbox.".into());
    let email = service::normalize_email_or_throw(&user.email)?;
    let mailbox = service::find_or_attach(state, &user.id, &email)
        .await?
        .ok_or_else(missing)?;
    let current = queries::vault(&state.db, &mailbox.id)
        .await?
        .ok_or_else(missing)?;
    if current.encrypted_vault_b64 != js_trim(&request.expected_encrypted_vault_b64)
        && current.encrypted_vault_b64 != encrypted_vault_b64
    {
        return Err(service::vault_changed());
    }
    queries::upsert_vault(&state.db, &mailbox.id, vault).await?;

    let admin = Admin::new(state);
    let token = owner_access_token(state, &admin, &user.id, &mailbox.email).await?;
    let owner = admin.with_owner_token(&token);
    let account_id = &mailbox.stalwart_account_id;
    let key_id = owner
        .ensure_public_key(
            account_id,
            &public_key_armored,
            Some("Solace mailbox OpenPGP key"),
        )
        .await
        .map_err(service::upstream)?;
    owner
        .enable_encryption_at_rest(account_id, &key_id)
        .await
        .map_err(service::upstream)?;
    queries::rotate_entry_key(
        &state.db,
        &mailbox.id,
        RotatedKey {
            stalwart_public_key_id: &key_id,
            public_key_armored: &public_key_armored,
            fingerprint: &fingerprint,
            key_algorithm: POST_QUANTUM_KEY_ALGORITHM,
            key_created_at: created_at,
        },
    )
    .await?;
    if owner
        .destroy_other_public_keys(account_id, &key_id)
        .await
        .is_err()
    {
        tracing::warn!("Replaced mailbox keys stayed registered after rotation");
    }
    tracing::info!("Rotated mailbox key");
    Ok(MailSignup {
        email: mailbox.email,
        display_name: mailbox.display_name,
        stalwart_account_id: MailAccountId(mailbox.stalwart_account_id),
        stalwart_public_key_id: key_id,
        fingerprint,
        encryption_at_rest_enabled: true,
    })
}

/// Turns off Stalwart's encrypt-on-append under the rotation lock, so a stale read can never write back a key a rotation replaced.
pub async fn disable_append_encryption(
    state: &AppState,
    user: &RouteUser,
) -> Result<SuccessMessage, AppError> {
    let _lock = queries::acquire_provisioning_lock(state, &user.id).await?;
    let mailbox = queries::entry_by_user(&state.db, &user.id)
        .await?
        .ok_or_else(|| AppError::NotFound("No mailbox is linked to this account.".into()))?;
    let admin = Admin::new(state);
    let token = owner_access_token(state, &admin, &user.id, &mailbox.email).await?;
    admin
        .with_owner_token(&token)
        .disable_append_encryption(&mailbox.stalwart_account_id)
        .await
        .map_err(service::upstream)?;
    Ok(SuccessMessage {
        success: true,
        message: "Encrypt-on-append is off.".into(),
    })
}

/// A Stalwart bearer for the caller's own mailbox, minted with its bridge secret.
async fn owner_access_token(
    state: &AppState,
    admin: &Admin<'_>,
    user_id: &str,
    email: &str,
) -> Result<String, AppError> {
    let secret = bridge::secret(state.config.mail_bridge_hmac_key.as_deref(), user_id, email)
        .map_err(AppError::internal)?;
    Ok(service::owner_token(state, admin, email, &secret)
        .await
        .map_err(service::upstream)?
        .access_token)
}

#[cfg(test)]
mod tests {
    use super::is_post_quantum_key;

    macro_rules! fixture {
        ($name:literal) => {
            include_str!(concat!(
                "../../../../crates/solace-api-tests/fixtures/pgp/",
                $name
            ))
        };
    }

    #[test]
    fn only_the_generated_ed25519_and_ml_kem_shape_is_post_quantum() {
        assert!(is_post_quantum_key(fixture!("pq1.asc")));
        assert!(is_post_quantum_key(fixture!("pq2.asc")));
        assert!(
            !is_post_quantum_key(fixture!("pq-mixed.asc")),
            "a classical subkey beside ML-KEM"
        );
        assert!(!is_post_quantum_key(fixture!("test1.asc")));
        assert!(!is_post_quantum_key("not a key"));
    }
}
