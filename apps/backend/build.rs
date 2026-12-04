use std::{env, error::Error, fs, io, path::PathBuf};

fn main() -> Result<(), Box<dyn Error>> {
    let policy_path = "../../packages/calendar-core/src/crypto-policy.json";
    println!("cargo:rerun-if-changed={policy_path}");
    let policy: serde_json::Value = serde_json::from_slice(&fs::read(policy_path)?)?;
    let fields = [
        (
            "PASSWORD_PBKDF2_MIN",
            "/passwordEnvelope/pbkdf2MinIterations",
            "i32",
        ),
        (
            "PASSWORD_PBKDF2_MAX",
            "/passwordEnvelope/pbkdf2MaxIterations",
            "usize",
        ),
        (
            "PASSWORD_MEMORY_MIN",
            "/passwordEnvelope/argon2id/minMemoryKiB",
            "usize",
        ),
        (
            "PASSWORD_MEMORY_MAX",
            "/passwordEnvelope/argon2id/maxMemoryKiB",
            "usize",
        ),
        (
            "PASSWORD_PASSES_MIN",
            "/passwordEnvelope/argon2id/minPasses",
            "i32",
        ),
        (
            "PASSWORD_PASSES_MAX",
            "/passwordEnvelope/argon2id/maxPasses",
            "i32",
        ),
        (
            "PASSWORD_LANES_MIN",
            "/passwordEnvelope/argon2id/minParallelism",
            "usize",
        ),
        (
            "PASSWORD_LANES_MAX",
            "/passwordEnvelope/argon2id/maxParallelism",
            "usize",
        ),
        ("MAIL_MEMORY_MIN", "/mailVault/minStoredMemoryKiB", "usize"),
        ("MAIL_MEMORY_MAX", "/mailVault/maxMemoryKiB", "usize"),
        ("MAIL_PASSES_MIN", "/mailVault/minPasses", "usize"),
        ("MAIL_PASSES_MAX", "/mailVault/maxPasses", "usize"),
        ("MAIL_LANES_MIN", "/mailVault/minParallelism", "usize"),
        ("MAIL_LANES_MAX", "/mailVault/maxParallelism", "usize"),
        (
            "PUBLIC_KEY_MAX_CHARS",
            "/openPgp/maxPublicKeyChars",
            "usize",
        ),
        ("ML_KEM_768_X25519", "/openPgp/mlKem768X25519", "u8"),
        ("ML_DSA_65_ED25519", "/openPgp/mlDsa65Ed25519", "u8"),
        ("ED25519", "/openPgp/ed25519", "u8"),
    ];
    let mut source = String::new();
    for (name, pointer, rust_type) in fields {
        let value = policy
            .pointer(pointer)
            .and_then(serde_json::Value::as_u64)
            .filter(|value| *value > 0)
            .ok_or_else(|| {
                io::Error::other(format!("Missing positive crypto policy integer: {pointer}"))
            })?;
        source.push_str(&format!("pub const {name}: {rust_type} = {value};\n"));
    }
    let prefix = policy
        .pointer("/recovery/authKeyPrefix")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| io::Error::other("Missing recovery auth-key prefix"))?;
    source.push_str(&format!(
        "pub const RECOVERY_AUTH_KEY_PREFIX: &str = {};\n",
        serde_json::to_string(prefix)?
    ));
    fs::write(
        PathBuf::from(env::var("OUT_DIR")?).join("crypto_policy.rs"),
        source,
    )?;
    Ok(())
}
