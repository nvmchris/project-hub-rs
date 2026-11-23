// Password hashing and signed session cookies: scrypt for the password,
// HMAC-SHA256 for tamper-proof session cookies. The formats match the earlier
// Node.js version, so existing hub.config.json files and sessions keep working.
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::Sha256;

pub const COOKIE_NAME: &str = "hub_session";
const SESSION_TTL_MS: u64 = 1000 * 60 * 60 * 24 * 14; // 14 days
const SCRYPT_KEYLEN: usize = 64;

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).expect("system random source");
    hex::encode(buf)
}

// Node's scrypt defaults (N=16384, r=8, p=1); the hex salt string itself is the salt.
fn scrypt_hash(password: &str, salt: &str) -> [u8; SCRYPT_KEYLEN] {
    let params = scrypt::Params::new(14, 8, 1, SCRYPT_KEYLEN).expect("valid scrypt params");
    let mut out = [0u8; SCRYPT_KEYLEN];
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out)
        .expect("valid output length");
    out
}

/// A salted scrypt hash, stored as "salt:hash" (both hex).
pub fn hash_password(password: &str) -> String {
    let salt = random_hex(16);
    format!("{salt}:{}", hex::encode(scrypt_hash(password, &salt)))
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    let Some((salt, hash)) = stored.split_once(':') else {
        return false;
    };
    let Ok(expected) = hex::decode(hash) else {
        return false;
    };
    !salt.is_empty() && constant_eq(&expected, &scrypt_hash(password, salt))
}

pub fn new_session_secret() -> String {
    random_hex(32)
}

fn now_ms() -> u64 {
    let since_epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    u64::try_from(since_epoch.as_millis()).unwrap_or(u64::MAX)
}

fn sign(value: &str, secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(value.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// A session token is "expiry.signature". The signature covers the expiry so
/// the client cannot extend its own session.
pub fn create_session_token(secret: &str) -> String {
    let expiry = (now_ms() + SESSION_TTL_MS).to_string();
    let sig = sign(&expiry, secret);
    format!("{expiry}.{sig}")
}

pub fn verify_session_token(token: &str, secret: &str) -> bool {
    let Some((expiry, sig)) = token.rsplit_once('.') else {
        return false;
    };
    constant_eq(sig.as_bytes(), sign(expiry, secret).as_bytes())
        && expiry.parse::<u64>().is_ok_and(|e| e > now_ms())
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn parse_cookies(header: &str) -> HashMap<String, String> {
    header
        .split(';')
        .filter_map(|part| part.split_once('='))
        .map(|(k, v)| {
            let value = percent_encoding::percent_decode_str(v.trim()).decode_utf8_lossy();
            (k.trim().to_string(), value.into_owned())
        })
        .collect()
}

// HttpOnly so page scripts can't read it; SameSite=Lax is fine for a
// single-origin launcher; no Secure flag because traffic rides the encrypted
// tailnet (WireGuard) rather than TLS.
pub fn session_cookie(token: &str) -> String {
    let max_age = SESSION_TTL_MS / 1000;
    format!("{COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}")
}

pub fn clear_cookie() -> String {
    format!("{COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_verifies_the_right_password_only() {
        let hash = hash_password("correct horse");
        assert!(verify_password("correct horse", &hash));
        assert!(!verify_password("wrong", &hash));
        assert!(!verify_password("", &hash));
        assert!(!verify_password("correct horse", "garbage"));
    }

    #[test]
    fn reads_hashes_and_signatures_made_by_the_node_version() {
        // Both made with Node's crypto (scryptSync with keylen 64, createHmac).
        let stored = "00112233445566778899aabbccddeeff:19b7aea834fce4b503f56d7bc42ed2a9\
                      d65597be255cf39c55f01387caf94741f28da14d1e783f37327cd4db272fa8a4\
                      3b2629c70e535a5b77ecd9641ada6989";
        assert!(verify_password("secret1", stored));
        assert_eq!(
            sign("123", "abc"),
            "6baa52ced5397ad26ab035a27718a076fbb7855b66b71858867254de7ee73766"
        );
    }

    #[test]
    fn session_token_is_valid_with_its_own_secret_only() {
        let secret = new_session_secret();
        let token = create_session_token(&secret);
        assert!(verify_session_token(&token, &secret));
        assert!(!verify_session_token(&token, &new_session_secret()));
        assert!(!verify_session_token("garbage", &secret));
        assert!(!verify_session_token("", &secret));
    }

    #[test]
    fn expired_session_token_is_rejected() {
        let secret = new_session_secret();
        // A correctly signed but already expired token is still rejected.
        let past = (now_ms() - 1000).to_string();
        let token = format!("{past}.{}", sign(&past, &secret));
        assert!(!verify_session_token(&token, &secret));
    }

    #[test]
    fn parse_cookies_splits_a_cookie_header() {
        let cookies = parse_cookies("a=1; hub_session=xyz; b=two");
        assert_eq!(cookies["hub_session"], "xyz");
        assert_eq!(cookies["a"], "1");
        assert_eq!(cookies["b"], "two");
    }
}
