//! Web push, as `src/lib/push/*` and `/api/push/*` of the Next.js app.
//!
//! The VAPID keys are the Vercel ones, read under the same names:
//! `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
//! (default `mailto:hr@treelogy.com`). Devices subscribed through either app
//! therefore keep working with both.
//!
//! A message is encrypted per device (RFC 8291, `aes128gcm`) and signed for the
//! push service (RFC 8292, VAPID ES256), as the `web-push` package does. Each
//! send is retried on 429/5xx/network errors (300 ms, 900 ms), dead devices
//! (404/410) are forgotten and a `push_log` row is written.
//!
//! Bell notifications written by `hris.notify()` reach the phone through the
//! `push_outbox` queue (migration 0107z) that [`run_outbox`] drains.
//!
//! ```text
//! POST|DELETE /api/push/subscribe   save | forget this device
//! POST        /api/push/send        test push to the caller's own devices
//! ```

use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use aes_gcm::{Aes128Gcm, KeyInit, aead::Aead};
use axum::{
    Extension, Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::post,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use hkdf::Hkdf;
use p256::{
    PublicKey, SecretKey,
    ecdsa::{Signature, SigningKey, signature::Signer},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::task::JoinSet;

use crate::{
    compat::{error, fail, reply, run},
    routes::Caller,
    state::AppState,
};

use super::mail::env;

/// Default time to live of a push (one day), as `DEFAULT_TTL`.
pub(super) const DEFAULT_TTL: u32 = 86_400;

/// Time limit of one delivery attempt (`PUSH_TIMEOUT_MS`).
const PUSH_TIMEOUT: Duration = Duration::from_secs(8);

/// The VAPID identity of this server.
struct Vapid {
    /// The public key as configured (base64url), sent as `k=`.
    public: String,
    /// The signing key.
    signing: SigningKey,
    /// `sub` claim of the JWT.
    subject: String,
}

/// The VAPID identity, read once.
static VAPID: OnceLock<Option<Vapid>> = OnceLock::new();

/// The HTTP client for push services.
static HTTP: OnceLock<reqwest::Client> = OnceLock::new();

/// Decodes base64url (or base64) with or without padding, as browsers and `web-push` accept.
///
/// # Arguments
///
/// * `text` - The encoded value.
///
/// # Returns
///
/// The bytes, or `None` when it is not base64.
fn b64(text: &str) -> Option<Vec<u8>> {
    let clean: String = text.trim().trim_end_matches('=').replace('+', "-").replace('/', "_");
    URL_SAFE_NO_PAD.decode(clean).ok()
}

/// Reads the VAPID keys.
///
/// # Returns
///
/// The identity, or `None` when a key is missing or invalid.
fn load() -> Option<Vapid> {
    let public = env("NEXT_PUBLIC_VAPID_PUBLIC_KEY")?;
    let private = b64(&env("VAPID_PRIVATE_KEY")?)?;
    let Ok(signing) = SigningKey::from_slice(&private) else {
        tracing::error!("VAPID_PRIVATE_KEY is not a P-256 private key; push is off");
        return None;
    };
    let subject = env("VAPID_SUBJECT").unwrap_or_else(|| "mailto:hr@treelogy.com".to_owned());
    Some(Vapid {
        public,
        signing,
        subject,
    })
}

/// The VAPID identity, when configured.
///
/// # Returns
///
/// The identity, or `None`.
fn vapid() -> Option<&'static Vapid> {
    VAPID.get_or_init(load).as_ref()
}

/// Whether push can be sent (`isPushConfigured`).
///
/// # Returns
///
/// `true` when both VAPID keys are set and valid.
pub(super) fn configured() -> bool {
    vapid().is_some()
}

/// The HTTP client for push services.
///
/// # Returns
///
/// The shared client.
fn http() -> &'static reqwest::Client {
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .timeout(PUSH_TIMEOUT)
            .build()
            .unwrap_or_default()
    })
}

/// Fills a buffer from the operating system's random source.
///
/// # Arguments
///
/// * `buf` - The buffer.
///
/// # Errors
///
/// A message when the OS has no randomness to give.
pub(super) fn random(buf: &mut [u8]) -> Result<(), String> {
    getrandom::fill(buf).map_err(|e| e.to_string())
}

/// A fresh P-256 key pair for one message.
///
/// # Returns
///
/// The secret key.
///
/// # Errors
///
/// A message when no randomness is available.
fn ephemeral() -> Result<SecretKey, String> {
    loop {
        let mut bytes = [0_u8; 32];
        random(&mut bytes)?;
        // Out-of-range scalars (vanishingly rare) are drawn again.
        if let Ok(key) = SecretKey::from_slice(&bytes) {
            return Ok(key);
        }
    }
}

/// HKDF-SHA256 extract-and-expand.
///
/// # Arguments
///
/// * `salt` - Salt.
/// * `ikm` - Input keying material.
/// * `info` - Context.
/// * `out` - Output buffer, filled completely.
///
/// # Errors
///
/// A message when the output is too long (never for the sizes used here).
fn hkdf(salt: &[u8], ikm: &[u8], info: &[u8], out: &mut [u8]) -> Result<(), String> {
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(info, out)
        .map_err(|e| e.to_string())
}

/// Encrypts a payload for one subscription (RFC 8291 with a given key and salt).
///
/// # Arguments
///
/// * `server` - The message's ephemeral key.
/// * `salt` - 16 random bytes.
/// * `p256dh` - The subscription's public key (65 bytes, uncompressed).
/// * `auth` - The subscription's 16-byte auth secret.
/// * `plaintext` - The payload.
///
/// # Returns
///
/// The `aes128gcm` body: header (salt, record size, key) and one record.
///
/// # Errors
///
/// A message when the subscription's key is invalid.
fn encrypt_with(
    server: &SecretKey,
    salt: &[u8; 16],
    p256dh: &[u8],
    auth: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let client = PublicKey::from_sec1_bytes(p256dh).map_err(|_| "invalid p256dh".to_owned())?;
    let server_public = server.public_key().to_sec1_bytes();
    let shared = p256::elliptic_curve::ecdh::diffie_hellman(server.to_nonzero_scalar(), client.as_affine());

    let mut info = b"WebPush: info\0".to_vec();
    info.extend_from_slice(p256dh);
    info.extend_from_slice(&server_public);
    let mut ikm = [0_u8; 32];
    hkdf(auth, shared.raw_secret_bytes().as_slice(), &info, &mut ikm)?;

    let mut cek = [0_u8; 16];
    hkdf(salt, &ikm, b"Content-Encoding: aes128gcm\0", &mut cek)?;
    let mut nonce = [0_u8; 12];
    hkdf(salt, &ikm, b"Content-Encoding: nonce\0", &mut nonce)?;

    // One record: the payload followed by the last-record delimiter.
    let mut record = plaintext.to_vec();
    record.push(2);
    let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|e| e.to_string())?;
    let sealed = cipher
        .encrypt(&nonce.into(), record.as_slice())
        .map_err(|e| e.to_string())?;

    let key_len = u8::try_from(server_public.len()).map_err(|e| e.to_string())?;
    let mut body = Vec::with_capacity(16 + 4 + 1 + server_public.len() + sealed.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&4096_u32.to_be_bytes());
    body.push(key_len);
    body.extend_from_slice(&server_public);
    body.extend_from_slice(&sealed);
    Ok(body)
}

/// Encrypts a payload for one subscription with a fresh key and salt.
///
/// # Arguments
///
/// * `p256dh` - The subscription's public key, base64url.
/// * `auth` - The subscription's auth secret, base64url.
/// * `plaintext` - The payload.
///
/// # Returns
///
/// The request body.
///
/// # Errors
///
/// A message when the keys are invalid or no randomness is available.
fn encrypt(p256dh: &str, auth: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let p256dh = b64(p256dh).ok_or_else(|| "invalid p256dh".to_owned())?;
    let auth = b64(auth).ok_or_else(|| "invalid auth".to_owned())?;
    let mut salt = [0_u8; 16];
    random(&mut salt)?;
    encrypt_with(&ephemeral()?, &salt, &p256dh, &auth, plaintext)
}

/// The VAPID `Authorization` header for an endpoint.
///
/// # Arguments
///
/// * `vapid` - This server's identity.
/// * `endpoint` - The push endpoint.
///
/// # Returns
///
/// `vapid t=<jwt>, k=<public key>`, or `None` for an endpoint without an origin.
fn authorization(vapid: &Vapid, endpoint: &str) -> Option<String> {
    let url = reqwest::Url::parse(endpoint).ok()?;
    let audience = url.origin().ascii_serialization();
    let expires = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() + 12 * 3600;
    let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = URL_SAFE_NO_PAD.encode(json!({ "aud": audience, "exp": expires, "sub": vapid.subject }).to_string());
    let signing_input = format!("{header}.{claims}");
    let signature: Signature = vapid.signing.sign(signing_input.as_bytes());
    let jwt = format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()));
    Some(format!("vapid t={jwt}, k={}", vapid.public))
}

/// One device of an employee.
#[derive(Debug, Clone, Deserialize)]
pub(super) struct Sub {
    /// Push endpoint.
    pub(super) endpoint: String,
    /// Device public key.
    pub(super) p256dh: String,
    /// Device auth secret.
    pub(super) auth: String,
}

/// What to show, as `PushPayload`.
#[derive(Debug, Clone)]
pub(super) struct Payload {
    /// Title.
    pub(super) title: String,
    /// Body text, if any.
    pub(super) body: Option<String>,
    /// Page opened on tap (default `/dashboard`).
    pub(super) url: Option<String>,
    /// Tag: a newer push with the same tag replaces the older one (default `treelogy-hr`).
    pub(super) tag: Option<String>,
    /// Seconds the push service may keep trying.
    pub(super) ttl: u32,
}

impl Payload {
    /// The JSON the service worker reads.
    ///
    /// # Returns
    ///
    /// The serialized payload.
    fn json(&self) -> String {
        let mut value = json!({
            "title": self.title,
            "url": self.url.as_deref().filter(|u| !u.is_empty()).unwrap_or("/dashboard"),
            "tag": self.tag.as_deref().filter(|t| !t.is_empty()).unwrap_or("treelogy-hr"),
            "icon": "/icons/icon-192.png",
            "badge": "/icons/favicon-48.png",
        });
        if let (Some(body), Some(fields)) = (&self.body, value.as_object_mut()) {
            fields.insert("body".to_owned(), Value::String(body.clone()));
        }
        value.to_string()
    }
}

/// Delivers one push with retries for passing failures (`sendWithRetry`).
///
/// # Arguments
///
/// * `vapid` - This server's identity.
/// * `sub` - The device.
/// * `body` - The JSON payload.
/// * `ttl` - Time to live in seconds.
///
/// # Returns
///
/// `Ok` when delivered, else the last HTTP status (`None` for network errors).
async fn deliver(vapid: &Vapid, sub: &Sub, body: &str, ttl: u32) -> Result<(), Option<u16>> {
    const ATTEMPTS: u32 = 3;
    for attempt in 0..ATTEMPTS {
        let status = match (
            encrypt(&sub.p256dh, &sub.auth, body.as_bytes()),
            authorization(vapid, &sub.endpoint),
        ) {
            (Ok(encrypted), Some(auth)) => {
                let sent = http()
                    .post(&sub.endpoint)
                    .header("TTL", ttl.to_string())
                    .header("Urgency", "high")
                    .header(header::CONTENT_ENCODING, "aes128gcm")
                    .header(header::CONTENT_TYPE, "application/octet-stream")
                    .header(header::AUTHORIZATION, auth)
                    .body(encrypted)
                    .send()
                    .await;
                match sent {
                    Ok(response) if response.status().is_success() => return Ok(()),
                    Ok(response) => Some(response.status().as_u16()),
                    Err(_) => None,
                }
            }
            // A device with broken keys will never work: not worth retrying.
            _ => return Err(Some(400)),
        };
        if matches!(status, Some(404 | 410)) {
            return Err(status);
        }
        let transient = status.is_none_or(|code| matches!(code, 429 | 500 | 502 | 503 | 504));
        if !transient || attempt == ATTEMPTS - 1 {
            return Err(status);
        }
        tokio::time::sleep(Duration::from_millis(300 * 3_u64.pow(attempt))).await;
    }
    Err(None)
}

/// Sends a push to devices and records the outcome (`sendPushToEmployees`).
///
/// Dead devices (404/410) are forgotten and a `push_log` row is written, via
/// `hris.push_report` (system call).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `employee` - The single recipient, for the log (`None` for several).
/// * `subs` - Their devices.
/// * `payload` - What to show.
///
/// # Returns
///
/// How many deliveries succeeded and failed.
pub(super) async fn send(state: &AppState, employee: Option<&str>, subs: Vec<Sub>, payload: &Payload) -> (u32, u32) {
    let Some(vapid) = vapid() else { return (0, 0) };
    if subs.is_empty() {
        return (0, 0);
    }
    let body = payload.json();
    let mut tasks = JoinSet::new();
    for sub in subs {
        let body = body.clone();
        let ttl = payload.ttl;
        tasks.spawn(async move {
            let outcome = deliver(vapid, &sub, &body, ttl).await;
            (sub.endpoint, outcome)
        });
    }
    let (mut sent, mut failed) = (0_u32, 0_u32);
    let mut last_code: Option<u16> = None;
    let mut dead = Vec::new();
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok((_, Ok(()))) => sent += 1,
            Ok((endpoint, Err(code))) => {
                failed += 1;
                last_code = code.or(last_code);
                if matches!(code, Some(404 | 410)) {
                    dead.push(endpoint);
                }
            }
            Err(_) => failed += 1,
        }
    }
    if failed > 0 {
        tracing::warn!(
            tag = payload.tag.as_deref().unwrap_or("-"),
            sent,
            failed,
            code = last_code.map_or_else(|| "-".to_owned(), |c| c.to_string()),
            "push"
        );
    }
    let report = json!({
        "dead": dead,
        "logs": [{
            "employeeId": employee,
            "tag": payload.tag,
            "title": payload.title,
            "sent": sent,
            "failed": failed,
            "error": last_code.map(|c| c.to_string()),
        }],
    });
    if let Err(error) = state.db.system("select hris.push_report($1)::text", &report).await {
        // Logging must never get in the way of sending.
        tracing::warn!(%error, "push_report failed");
    }
    (sent, failed)
}

/// Whether a database error means a function or table of an unapplied migration is missing.
///
/// # Arguments
///
/// * `error` - The error.
///
/// # Returns
///
/// `true` for SQLSTATE 42883 (undefined function) or 42P01 (undefined table).
pub(super) fn missing_schema(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if matches!(db.code().as_deref(), Some("42883" | "42P01")))
}

/// Drains the push outbox forever: bell notifications reach the phone (`pushNotifications`).
///
/// Every few seconds it takes queued pushes (`hris.push_claim`, migration
/// 0107z) and sends them. Until 0107z is applied the function is missing: the
/// loop says so once and checks again every five minutes.
///
/// # Arguments
///
/// * `state` - Shared application state.
pub(super) async fn run_outbox(state: AppState) {
    const BATCH: usize = 50;
    let mut warned = false;
    loop {
        let raw = match state
            .db
            .system("select hris.push_claim($1)::text", &json!({ "limit": BATCH }))
            .await
        {
            Ok(raw) => raw,
            Err(error) if missing_schema(&error) => {
                if !warned {
                    tracing::warn!(
                        "push outbox not installed yet (migration 0107z); bell notifications are not pushed"
                    );
                    warned = true;
                }
                tokio::time::sleep(Duration::from_secs(300)).await;
                continue;
            }
            Err(error) => {
                tracing::warn!(%error, "push outbox claim failed");
                tokio::time::sleep(Duration::from_secs(15)).await;
                continue;
            }
        };
        let rows: Vec<Value> = serde_json::from_slice(&raw).unwrap_or_default();
        let full = rows.len() >= BATCH;
        let mut tasks = JoinSet::new();
        for row in rows {
            let state = state.clone();
            tasks.spawn(async move {
                let subs: Vec<Sub> =
                    serde_json::from_value(row.get("subs").cloned().unwrap_or_default()).unwrap_or_default();
                let text = |k: &str| row.get(k).and_then(Value::as_str).map(str::to_owned);
                let payload = Payload {
                    title: text("title").unwrap_or_default(),
                    body: text("body"),
                    url: text("url"),
                    tag: text("tag"),
                    ttl: row
                        .get("ttl")
                        .and_then(Value::as_u64)
                        .and_then(|t| u32::try_from(t).ok())
                        .unwrap_or(DEFAULT_TTL),
                };
                if !subs.is_empty() {
                    send(&state, text("employeeId").as_deref(), subs, &payload).await;
                }
            });
        }
        while tasks.join_next().await.is_some() {}
        if !full {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    }
}

/// The push routes; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/push/subscribe", post(subscribe).delete(unsubscribe))
        .route("/api/push/send", post(test_send))
}

/// `POST /api/push/subscribe`: saves this device for the signed-in user.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `headers` - Request headers (the user agent is stored).
/// * `body` - `{ subscription: { endpoint, keys: { p256dh, auth } } }`.
///
/// # Returns
///
/// 201 `{ ok: true }`, or the Next.js error codes.
async fn subscribe(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !configured() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "push_not_configured");
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let sub = body.get("subscription");
    let field = |path: &[&str]| {
        path.iter()
            .try_fold(sub?, |v, k| v.get(*k))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let (Some(endpoint), Some(p256dh), Some(auth)) = (
        field(&["endpoint"]),
        field(&["keys", "p256dh"]),
        field(&["keys", "auth"]),
    ) else {
        return error(StatusCode::BAD_REQUEST, "missing_subscription");
    };
    let agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let args = json!({ "endpoint": endpoint, "p256dh": p256dh, "auth": auth, "userAgent": agent });
    match run(&state, &caller, "platform.push_subscribe", &args).await {
        Ok((status, body)) => reply(status, body),
        Err(failure) => fail(failure),
    }
}

/// `DELETE /api/push/subscribe`: forgets a device by its endpoint (no sign-in needed, as in Next.js).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ endpoint }`.
///
/// # Returns
///
/// `{ ok: true }`, or `invalid_json` / `missing_endpoint`.
async fn unsubscribe(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let endpoint = body.get("endpoint").and_then(Value::as_str).unwrap_or_default();
    if endpoint.is_empty() {
        return error(StatusCode::BAD_REQUEST, "missing_endpoint");
    }
    let args = json!({ "endpoint": endpoint });
    if caller.0.is_some() {
        if let Err(failure) = run(&state, &caller, "platform.push_unsubscribe", &args).await {
            tracing::warn!(%failure, "push unsubscribe failed");
        }
    } else if let Err(error) = state.db.system("select hris.push_unsubscribe($1)::text", &args).await {
        // Signed out (e.g. right after logout): Next.js used the service role here.
        tracing::warn!(%error, "push unsubscribe failed");
    }
    reply(StatusCode::OK, json!({ "ok": true }))
}

/// `POST /api/push/send`: a test push to the caller's own devices.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - Optional `{ title, body, url, tag }`.
///
/// # Returns
///
/// `{ sent, failed }`, or `{ sent: 0, failed: 0, message: "no_subscriptions" }` without an employee.
async fn test_send(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if !configured() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "push_not_configured");
    }
    let none = || {
        reply(
            StatusCode::OK,
            json!({ "sent": 0, "failed": 0, "message": "no_subscriptions" }),
        )
    };
    if caller.0.is_none() {
        return none();
    }
    let own = match run(&state, &caller, "platform.push_targets", &json!({})).await {
        Ok((_, own)) => own,
        Err(failure) => return fail(failure),
    };
    let Some(employee) = own.get("employeeId").and_then(Value::as_str).map(str::to_owned) else {
        return none();
    };
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let text = |k: &str, default: &str| {
        body.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(default)
            .to_owned()
    };
    let payload = Payload {
        title: text("title", "Treelogy Workspace"),
        body: Some(text("body", "Anda punya notifikasi baru.")),
        url: Some(text("url", "/dashboard")),
        tag: Some(text("tag", "treelogy-hr")),
        ttl: DEFAULT_TTL,
    };
    let subs: Vec<Sub> = serde_json::from_value(own.get("subs").cloned().unwrap_or_default()).unwrap_or_default();
    let (sent, failed) = if subs.is_empty() {
        (0, 0)
    } else {
        send(&state, Some(&employee), subs, &payload).await
    };
    reply(StatusCode::OK, json!({ "sent": sent, "failed": failed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The example of RFC 8291 section 5, byte for byte.
    #[test]
    fn rfc8291_example() {
        let server = SecretKey::from_slice(&b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap()).unwrap();
        let p256dh =
            b64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4").unwrap();
        let auth = b64("BTBZMqHH6r4Tts7J_aSIgg").unwrap();
        let salt: [u8; 16] = b64("DGv6ra1nlYgDCS1FRnbzlw").unwrap().try_into().unwrap();
        let body = encrypt_with(
            &server,
            &salt,
            &p256dh,
            &auth,
            b"When I grow up, I want to be a watermelon",
        )
        .unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(body),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    /// The JWT verifies against the public key and names the endpoint's origin.
    #[test]
    fn vapid_header() {
        use p256::ecdsa::{VerifyingKey, signature::Verifier};
        let signing = SigningKey::from_slice(&[7_u8; 32]).unwrap();
        let public = URL_SAFE_NO_PAD.encode(signing.verifying_key().to_sec1_bytes());
        let vapid = Vapid {
            public: public.clone(),
            signing,
            subject: "mailto:hr@treelogy.com".to_owned(),
        };
        let header = authorization(&vapid, "https://fcm.googleapis.com/fcm/send/abc").unwrap();
        let (jwt, key) = header.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        assert_eq!(key, public);
        let (input, signature) = jwt.rsplit_once('.').unwrap();
        let claims: Value = serde_json::from_slice(&b64(input.split('.').nth(1).unwrap()).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        let signature = Signature::from_slice(&b64(signature).unwrap()).unwrap();
        let verifying = VerifyingKey::from_sec1_bytes(&b64(&public).unwrap()).unwrap();
        assert!(verifying.verify(input.as_bytes(), &signature).is_ok());
    }

    /// The payload keeps the Next.js defaults and leaves out a missing body.
    #[test]
    fn payload_defaults() {
        let payload = Payload {
            title: "Hai".to_owned(),
            body: None,
            url: None,
            tag: None,
            ttl: DEFAULT_TTL,
        };
        let value: Value = serde_json::from_str(&payload.json()).unwrap();
        assert_eq!(value["url"], "/dashboard");
        assert_eq!(value["tag"], "treelogy-hr");
        assert!(value.get("body").is_none());
        assert_eq!(b64("QQ=="), Some(b"A".to_vec()));
    }
}
