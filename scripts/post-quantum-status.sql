-- TODO(release-engineering): Retire with migration callers after the gates in docs/post-quantum-migration.md are satisfied.
WITH states AS (
    SELECT coalesce(envelope.key_version, 1) >= 2 AS account_ready,
        directory.id IS NULL OR (
            coalesce(vault.vault_version, 0) >= 2
            AND coalesce(vault.wrap_algorithm, '') = 'e2ee-account-key-v2'
            AND (
                directory.key_algorithm = 'openpgp-mlkem768-x25519'
                OR (directory.key_algorithm = 'openpgp-mldsa65-ed25519-mlkem768-x25519'
                    AND vault.vault_version >= 3)
            )
        ) AS mail_ready,
        directory.id IS NOT NULL AS mail_required,
        coalesce(vault.vault_version, 0) >= 3
            AND coalesce(vault.wrap_algorithm, '') = 'e2ee-account-key-v2'
            AND coalesce(directory.key_algorithm, '') = 'openpgp-mldsa65-ed25519-mlkem768-x25519'
            AS mail_signatures_ready
    FROM "user" owner
    LEFT JOIN user_encryption_password envelope ON envelope.user_id = owner.id
    LEFT JOIN LATERAL (
        SELECT candidate.id, candidate.key_algorithm
        FROM mail_directory_entry candidate
        WHERE candidate.user_id = owner.id OR (
            candidate.user_id IS NULL
            AND candidate.email = lower(trim(owner.email))
        )
        ORDER BY candidate.user_id ASC NULLS LAST
        LIMIT 1
    ) directory ON true
    LEFT JOIN mail_vault_backup vault ON vault.directory_entry_id = directory.id
)
SELECT count(*) AS total_accounts,
    count(*) FILTER (WHERE account_ready AND mail_ready) AS migrated_accounts,
    count(*) FILTER (WHERE NOT account_ready) AS pending_account_keys,
    count(*) FILTER (WHERE NOT mail_ready) AS pending_mail_keys,
    count(*) FILTER (WHERE NOT (account_ready AND mail_ready)) AS pending_accounts,
    count(*) FILTER (WHERE mail_required AND mail_signatures_ready) AS pq_signed_mail_accounts,
    count(*) FILTER (WHERE mail_required AND NOT mail_signatures_ready) AS pending_mail_signatures
FROM states;
