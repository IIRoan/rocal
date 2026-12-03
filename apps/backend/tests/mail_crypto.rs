//! Regression coverage for the ML-DSA API adapter and CVE-2026-24850's noncanonical hints.

use pgp::crypto::hash::HashAlgorithm;
use pgp::crypto::{Signer, ml_dsa65_ed25519, ml_dsa87_ed448};
use pgp::types::{MlDsa65Ed25519PublicParams, MlDsa87Ed448PublicParams, SignatureBytes};

const DIGEST: &[u8] = &[42; 64];

#[test]
fn hybrid_signatures_require_both_components() {
    let key = ml_dsa65_ed25519::SecretKey::try_from_bytes([7; 32], [11; 32]).unwrap();
    let public = MlDsa65Ed25519PublicParams::from(&key);
    let SignatureBytes::Native(signature) = key.sign(HashAlgorithm::Sha512, DIGEST).unwrap() else {
        panic!("a hybrid signature uses native encoding");
    };
    let verify = |signature: &[u8]| {
        ml_dsa65_ed25519::verify(
            &public.ed25519,
            &public.ml_dsa,
            HashAlgorithm::Sha512,
            DIGEST,
            signature,
        )
    };
    assert!(verify(&signature).is_ok());
    for offset in [0, 64] {
        let mut tampered = signature.to_vec();
        tampered[offset] ^= 1;
        assert!(verify(&tampered).is_err());
    }
    assert!(verify(&signature[..64]).is_err());

    let noncanonical = repeat_hint(&signature, 55, 6);
    assert!(
        verify(&noncanonical).is_err(),
        "duplicate hint indices must be rejected"
    );
}

#[test]
fn ml_dsa87_adapter_preserves_signing_and_verification() {
    let key = ml_dsa87_ed448::SecretKey::try_from_bytes([7; 57], [11; 32]).unwrap();
    let public = MlDsa87Ed448PublicParams::from(&key);
    let SignatureBytes::Native(signature) = key.sign(HashAlgorithm::Sha512, DIGEST).unwrap() else {
        panic!("a hybrid signature uses native encoding");
    };
    let verify = |signature: &[u8]| {
        ml_dsa87_ed448::verify(
            &public.ed448,
            &public.ml_dsa,
            HashAlgorithm::Sha512,
            DIGEST,
            signature,
        )
    };
    assert!(verify(&signature).is_ok());
    for offset in [0, 114] {
        let mut tampered = signature.to_vec();
        tampered[offset] ^= 1;
        assert!(verify(&tampered).is_err());
    }
    assert!(verify(&repeat_hint(&signature, 75, 8)).is_err());
}

/// Adds a duplicate without changing the hint polynomial, while retaining every original hint and zero padding.
fn repeat_hint(signature: &[u8], slots: usize, polynomials: usize) -> Vec<u8> {
    let mut bytes = signature.to_vec();
    let counts = bytes.len() - polynomials;
    let hints = counts - slots;
    let used = usize::from(bytes[bytes.len() - 1]);
    assert!(
        used > 0 && used < slots,
        "the fixture must leave room for a duplicate"
    );
    let polynomial = bytes[counts..]
        .iter()
        .take_while(|&&count| count == 0)
        .count();
    let first = bytes[hints];
    bytes.copy_within(hints..hints + used, hints + 1);
    bytes[hints] = first;
    for count in &mut bytes[counts + polynomial..] {
        *count += 1;
    }
    bytes
}
