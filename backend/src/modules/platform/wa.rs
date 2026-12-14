//! The Blast `WhatsApp` queue worker, as `cron/wa-blast-worker` and
//! `src/lib/qontak/{store,engine,bulk,bulk-core,client}.ts` of the Next.js app.
//!
//! Every minute the scheduler runs [`run_drain`] for up to 50 seconds:
//!
//! 1. Bulk campaigns: one Qontak contact list (CSV) and ONE broadcast per round.
//! 2. Direct campaigns: one request per recipient, 55 per minute, spaced
//!    ~1.1 s apart with at most five in flight.
//! 3. Delivery reports of accepted messages, with what is left of the budget.
//!
//! All database work goes through `hris.wa_job` (migration 0106, system call);
//! one worker at a time is guaranteed by the database lease
//! (`acquire_wa_lease`). Unsure outcomes (network timeouts) become `unknown`
//! and are never re-sent automatically: a customer getting a message twice is
//! worse than a person pressing "Coba lagi".
//!
//! Credentials: `CLIENT_ID_QONTAK` / `CLIENT_SECRET_QONTAK` (Mekari HMAC app).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Map, Value, json};
use sha2::Sha256;
use tokio::task::JoinSet;

use crate::state::AppState;

use super::{
    jobs::{http_date, iso, now_ms, parse_iso, wita_short},
    mail::env,
    push::random,
};

/// Gateway of the Mekari API.
const BASE: &str = "https://api.mekari.com";
/// Path prefix of Qontak Chat.
const PREFIX: &str = "/qontak/chat/v1";
/// Requests per minute we allow ourselves (Qontak allows 60).
pub(super) const PER_MINUTE: i64 = 55;
/// Gap between two direct requests.
const SPACING_MS: i64 = (60_000 + PER_MINUTE - 1) / PER_MINUTE;
/// Direct requests in flight at once.
const MAX_INFLIGHT: usize = 5;
/// Recipients claimed per round.
const CLAIM_BATCH: i64 = 5;
/// Attempts before a recipient fails for good.
const MAX_ATTEMPTS: i64 = 3;
/// Waits before the 2nd, 3rd, … attempt.
const BACKOFF_MS: [i64; 3] = [15_000, 60_000, 180_000];
/// Poll interval while Qontak imports a contact list.
const POLL_MS: i64 = 2_000;
/// Qontak's bulk gap when a 429 does not say how long.
const BULK_GAP_MS: i64 = 5 * 60_000;
/// Waiting for the bulk slot longer than this moves the campaign to direct.
const MAX_BULK_WAIT_MS: i64 = 20 * 60_000;
/// Marker of a recipient waiting for the bulk slot.
const RATE_WAIT: &str = "rate_wait";
/// Delivery states that do not change any more.
const FINAL_DELIVERY: [&str; 3] = ["delivered", "read", "failed"];

// ---- Qontak client --------------------------------------------------------------

/// A failed Qontak call (`QontakError`).
#[derive(Debug, Clone)]
pub(super) struct QontakError {
    /// HTTP status (0 for network errors).
    status: u16,
    /// `scope_missing`, `unauthorized`, `rate_limited`, `invalid`, `upstream`, `network` or `not_configured`.
    code: &'static str,
    /// Message for people.
    message: String,
    /// For a 429: how long to wait.
    retry_after_ms: Option<i64>,
}

impl QontakError {
    /// A new error.
    ///
    /// # Arguments
    ///
    /// * `status` - HTTP status.
    /// * `code` - Machine code.
    /// * `message` - Message.
    ///
    /// # Returns
    ///
    /// The error.
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after_ms: None,
        }
    }

    /// Whether the credentials or their scope are gone (`lostAccess`).
    ///
    /// # Returns
    ///
    /// `true` for `scope_missing`, `unauthorized` and `not_configured`.
    fn lost_access(&self) -> bool {
        matches!(self.code, "scope_missing" | "unauthorized" | "not_configured")
    }
}

/// What a request carries.
enum Body {
    /// Nothing.
    None,
    /// JSON.
    Json(Value),
    /// A contact list upload: list name and CSV text.
    ContactList(String, String),
}

/// The HTTP client for Qontak.
static HTTP: OnceLock<reqwest::Client> = OnceLock::new();

/// The HTTP client for Qontak (15 s per request).
///
/// # Returns
///
/// The shared client.
fn http() -> &'static reqwest::Client {
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default()
    })
}

/// The Mekari HMAC `Authorization` header (`signRequest()`).
///
/// # Arguments
///
/// * `method` - HTTP method.
/// * `path_with_query` - Path and query exactly as sent.
/// * `client_id` - HMAC username.
/// * `secret` - HMAC secret.
/// * `date` - The `Date` header (RFC 7231).
///
/// # Returns
///
/// The header value.
fn sign(method: &str, path_with_query: &str, client_id: &str, secret: &str, date: &str) -> String {
    let line = format!("date: {date}\n{} {path_with_query} HTTP/1.1", method.to_uppercase());
    let signature = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map(|mut mac| {
            mac.update(line.as_bytes());
            STANDARD.encode(mac.finalize().into_bytes())
        })
        .unwrap_or_default();
    format!(
        r#"hmac username="{client_id}", algorithm="hmac-sha256", headers="date request-line", signature="{signature}""#
    )
}

/// `encodeURIComponent()`.
///
/// # Arguments
///
/// * `text` - A path segment.
///
/// # Returns
///
/// The encoded segment.
fn encode_component(text: &str) -> String {
    text.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// `URLSearchParams.toString()` of the given pairs (empty values left out, as `qontakRequest`).
///
/// # Arguments
///
/// * `pairs` - Name and value pairs.
///
/// # Returns
///
/// The query without `?`.
fn encode_query(pairs: &[(&str, String)]) -> String {
    let form = |s: &str| -> String {
        s.bytes()
            .map(|b| match b {
                b' ' => "+".to_owned(),
                b if b.is_ascii_alphanumeric() || b"*-._".contains(&b) => char::from(b).to_string(),
                b => format!("%{b:02X}"),
            })
            .collect()
    };
    pairs
        .iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| format!("{}={}", form(k), form(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// The readable part of a Qontak error body (`errorText()`).
///
/// # Arguments
///
/// * `body` - The parsed body (or a string).
///
/// # Returns
///
/// The message.
fn error_text(body: &Value) -> String {
    let short = |s: String| s.chars().take(300).collect::<String>();
    match body {
        Value::Null => String::new(),
        Value::String(s) => short(s.clone()),
        _ => {
            let e = ["error", "errors", "message", "code"]
                .iter()
                .find_map(|k| body.get(*k).filter(|v| !v.is_null()));
            match e {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|x| match x {
                        Value::String(s) => s.clone(),
                        other => other
                            .get("message")
                            .and_then(Value::as_str)
                            .map_or_else(|| other.to_string(), str::to_owned),
                    })
                    .collect::<Vec<_>>()
                    .join("; "),
                Some(Value::Object(fields)) => {
                    if let Some(Value::Array(messages)) = fields.get("messages") {
                        messages
                            .iter()
                            .map(|m| m.as_str().map_or_else(|| m.to_string(), str::to_owned))
                            .collect::<Vec<_>>()
                            .join("; ")
                    } else if let Some(Value::String(m)) = fields.get("message") {
                        m.clone()
                    } else {
                        short(Value::Object(fields.clone()).to_string())
                    }
                }
                Some(other) => other.to_string(),
                None => short(body.to_string()),
            }
        }
    }
}

/// One signed Qontak request (`qontakRequest()`).
///
/// # Arguments
///
/// * `method` - `GET` or `POST`.
/// * `path` - Path below `/qontak/chat/v1`.
/// * `query` - Query pairs.
/// * `body` - What to send.
///
/// # Returns
///
/// The parsed answer.
///
/// # Errors
///
/// [`QontakError`] classified as in Next.js.
async fn request(method: &str, path: &str, query: &[(&str, String)], body: Body) -> Result<Value, QontakError> {
    let (Some(id), Some(secret)) = (env("CLIENT_ID_QONTAK"), env("CLIENT_SECRET_QONTAK")) else {
        return Err(QontakError::new(503, "not_configured", "Qontak belum dikonfigurasi"));
    };
    let query = encode_query(query);
    let path_with_query = if query.is_empty() {
        format!("{PREFIX}{path}")
    } else {
        format!("{PREFIX}{path}?{query}")
    };
    let date = http_date(now_ms() / 1000);
    let verb = if method == "POST" {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    let mut builder = http()
        .request(verb, format!("{BASE}{path_with_query}"))
        .header("Accept", "application/json")
        .header("Date", &date)
        .header("Authorization", sign(method, &path_with_query, &id, &secret, &date));
    builder = match body {
        Body::None => builder,
        Body::Json(value) => builder.json(&value),
        Body::ContactList(name, csv) => {
            let file = reqwest::multipart::Part::bytes(csv.into_bytes())
                .file_name("contacts.csv")
                .mime_str("text/csv")
                .map_err(|e| QontakError::new(0, "upstream", e.to_string()))?;
            builder.multipart(
                reqwest::multipart::Form::new()
                    .text("name", name.chars().take(100).collect::<String>())
                    .text("source_type", "spreadsheet")
                    .part("file", file),
            )
        }
    };
    let response = builder
        .send()
        .await
        .map_err(|e| QontakError::new(0, "network", e.to_string()))?;
    let status = response.status().as_u16();
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|v| v.parse::<i64>().ok())
    };
    let retry_after = header("retry-after").map(|s| s * 1000).or_else(|| {
        header("x-ratelimit-reset").map(|n| {
            if n > 1_000_000_000 {
                (n * 1000 - now_ms()).max(0)
            } else {
                n * 1000
            }
        })
    });
    let text = response.text().await.unwrap_or_default();
    let parsed: Value = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if (200..300).contains(&status) {
        return Ok(parsed);
    }
    let message = Some(error_text(&parsed))
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| format!("HTTP {status}"));
    let error = if status == 429 {
        // Qontak puts the remaining gap in the BODY ("rate_limit_reset: 132").
        let in_body = message.find("rate_limit_reset:").and_then(|at| {
            let digits: String = message[at + 17..]
                .trim_start()
                .chars()
                .take_while(char::is_ascii_digit)
                .collect();
            digits.parse::<i64>().ok().map(|s| s * 1000)
        });
        QontakError {
            retry_after_ms: retry_after.or(in_body),
            ..QontakError::new(429, "rate_limited", message)
        }
    } else if message.contains("MAG-008") {
        QontakError::new(status, "scope_missing", message)
    } else if matches!(status, 401 | 403) {
        QontakError::new(status, "unauthorized", message)
    } else if matches!(status, 400 | 404 | 422) {
        QontakError::new(status, "invalid", message)
    } else {
        QontakError::new(status, "upstream", message)
    };
    Err(error)
}

/// `res.data.id` as text.
///
/// # Arguments
///
/// * `res` - A Qontak answer.
///
/// # Returns
///
/// The id, if any.
fn data_id(res: &Value) -> Option<String> {
    match res.get("data").and_then(|d| d.get("id")) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

/// Every page of a cursor endpoint (`pageAll()`).
///
/// # Arguments
///
/// * `path` - Endpoint path.
///
/// # Returns
///
/// All items.
///
/// # Errors
///
/// The first failing page.
async fn page_all(path: &str) -> Result<Vec<Value>, QontakError> {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..100 {
        let mut query = vec![("limit", "100".to_owned())];
        if let Some(c) = &cursor {
            query.push(("cursor", c.clone()));
            query.push(("cursor_direction", "after".to_owned()));
        }
        let res = request("GET", path, &query, Body::None).await?;
        let data = res.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
        let count = data.len();
        out.extend(data);
        let next = res.pointer("/meta/pagination/cursor/next").and_then(|n| match n {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
        match next {
            Some(next) if count >= 100 && cursor.as_deref() != Some(next.as_str()) => cursor = Some(next),
            _ => break,
        }
    }
    Ok(out)
}

/// Sends one template message (`sendDirect()`); a rejected label is retried without it.
///
/// # Arguments
///
/// * `row` - The recipient.
/// * `c` - The campaign.
///
/// # Returns
///
/// Qontak's reference, if any.
///
/// # Errors
///
/// The Qontak error.
async fn send_direct(row: &QueueRow, c: &Campaign) -> Result<Option<String>, QontakError> {
    let mut base = json!({
        "to_number": row.phone,
        "to_name": if row.name.is_empty() { &row.phone } else { &row.name },
        "message_template_id": c.template_id,
        "channel_integration_id": c.channel_integration_id,
        "language": { "code": c.language },
        "parameters": if row.params.is_null() { json!({}) } else { row.params.clone() },
    });
    if c.name.is_empty() {
        return request("POST", "/broadcasts/whatsapp/direct", &[], Body::Json(base))
            .await
            .map(|r| data_id(&r));
    }
    let mut labelled = base.clone();
    if let Some(fields) = labelled.as_object_mut() {
        fields.insert("name".to_owned(), Value::String(c.name.chars().take(100).collect()));
    }
    match request("POST", "/broadcasts/whatsapp/direct", &[], Body::Json(labelled)).await {
        Ok(res) => Ok(data_id(&res)),
        // Rejected (perhaps for the label) means not sent: retry without it.
        Err(e) if e.code == "invalid" && e.status != 404 => {
            if let Some(fields) = base.as_object_mut() {
                fields.remove("name");
            }
            request("POST", "/broadcasts/whatsapp/direct", &[], Body::Json(base))
                .await
                .map(|r| data_id(&r))
        }
        Err(e) => Err(e),
    }
}

/// A Qontak contact list (`QontakContactList`).
#[derive(Debug, Clone)]
struct ContactList {
    /// Its id.
    id: String,
    /// processing | success | failed (Qontak's words).
    progress: String,
    /// Contacts imported or not.
    count: i64,
    /// Contacts that failed.
    failed: i64,
    /// Qontak's error messages.
    errors: Value,
}

/// Reads a contact list answer (`toContactList()`).
///
/// # Arguments
///
/// * `res` - The answer.
///
/// # Returns
///
/// The list.
fn to_contact_list(res: &Value) -> ContactList {
    let d = res.get("data").cloned().unwrap_or_default();
    let text = |k: &str| match d.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let number = |k: &str| {
        d.get(k)
            .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or(0)
    };
    ContactList {
        id: text("id"),
        progress: text("progress"),
        count: number("contacts_count"),
        failed: number("contacts_count_failed"),
        errors: d.get("error_messages").cloned().unwrap_or(Value::Null),
    }
}

/// Contacts of a list that failed to import: digits of the number → reason (`failedContacts()`).
///
/// # Arguments
///
/// * `list` - The list id.
///
/// # Returns
///
/// The failures.
///
/// # Errors
///
/// The Qontak error.
async fn failed_contacts(list: &str) -> Result<HashMap<String, String>, QontakError> {
    let mut out = HashMap::new();
    for c in page_all(&format!("/contacts/contact_lists/contacts/{}", encode_component(list))).await? {
        let status = c.get("status").and_then(Value::as_str);
        if status == Some("success") && c.get("is_valid") != Some(&Value::Bool(false)) {
            continue;
        }
        let why = match c.get("error_messages") {
            Some(Value::Object(m)) if !m.is_empty() => Value::Object(m.clone()).to_string(),
            _ => format!("status {}", status.unwrap_or("?")),
        };
        out.insert(digits(&js_text(c.get("phone_number"))), why.chars().take(300).collect());
    }
    Ok(out)
}

/// One entry of a broadcast log (`LogEntry`).
#[derive(Debug, Clone)]
struct LogEntry {
    /// Digits of the number.
    phone: String,
    /// The `WhatsApp` status.
    status: Option<String>,
    /// The `WhatsApp` error.
    error: Option<String>,
}

/// The full log of a broadcast (`getBroadcastLog()`).
///
/// # Arguments
///
/// * `id` - Broadcast id.
///
/// # Returns
///
/// One entry per number.
///
/// # Errors
///
/// The Qontak error.
async fn broadcast_log(id: &str) -> Result<Vec<LogEntry>, QontakError> {
    Ok(page_all(&format!("/broadcasts/{}/whatsapp/log", encode_component(id)))
        .await?
        .iter()
        .map(|l| LogEntry {
            phone: digits(&js_text(l.get("contact_phone_number"))),
            status: l.get("status").and_then(Value::as_str).map(str::to_owned),
            error: l
                .get("whatsapp_error_message")
                .and_then(Value::as_str)
                .filter(|e| *e != "n/a")
                .map(str::to_owned),
        })
        .collect())
}

/// `String(x ?? "")`.
///
/// # Arguments
///
/// * `value` - A JSON value.
///
/// # Returns
///
/// Its text.
fn js_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// Only the digits of a text.
///
/// # Arguments
///
/// * `text` - A phone number.
///
/// # Returns
///
/// Its digits.
fn digits(text: &str) -> String {
    text.chars().filter(char::is_ascii_digit).collect()
}

// ---- Bulk helpers (bulk-core.ts) -------------------------------------------------

/// The `body` parameters of a recipient.
///
/// # Arguments
///
/// * `params` - The recipient's Qontak parameters.
///
/// # Returns
///
/// The body entries.
fn body_params(params: &Value) -> Vec<Value> {
    params
        .get("body")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// One phone number at most once per list (`pickRound()`).
///
/// # Arguments
///
/// * `rows` - Queued recipients.
///
/// # Returns
///
/// The first recipient of each number.
fn pick_round(rows: Vec<Member>) -> Vec<Member> {
    let mut seen = HashSet::new();
    rows.into_iter().filter(|r| seen.insert(r.phone.clone())).collect()
}

/// A CSV cell (`cell()`).
///
/// # Arguments
///
/// * `value` - The value.
///
/// # Returns
///
/// The cell, quoted when needed.
fn cell(value: &str) -> String {
    let flat: String = value
        .split(['\r', '\n'])
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let s = flat.trim();
    if s.contains('"') || s.contains(',') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_owned()
    }
}

/// The contact list CSV: `phone_number`, `full_name`, then one column per body variable (`buildCsv()`).
///
/// # Arguments
///
/// * `rows` - The recipients of the round.
///
/// # Returns
///
/// The CSV text.
fn build_csv(rows: &[Member]) -> String {
    let cols: Vec<String> = rows
        .first()
        .map(|r| body_params(&r.params))
        .unwrap_or_default()
        .iter()
        .map(|b| js_text(b.get("value")))
        .collect();
    let mut lines = vec![
        ["phone_number".to_owned(), "full_name".to_owned()]
            .into_iter()
            .chain(cols.iter().cloned())
            .collect::<Vec<_>>()
            .join(","),
    ];
    for r in rows {
        let by_col: HashMap<String, String> = body_params(&r.params)
            .iter()
            .map(|b| (js_text(b.get("value")), js_text(b.get("value_text"))))
            .collect();
        let name = if r.name.is_empty() { &r.phone } else { &r.name };
        let mut line = vec![r.phone.clone(), cell(name)];
        line.extend(cols.iter().map(|c| cell(by_col.get(c).map_or("", String::as_str))));
        lines.push(line.join(","));
    }
    lines.join("\n") + "\n"
}

/// The bulk broadcast `parameters`: variable → column name; the media header is shared (`bulkParameters()`).
///
/// # Arguments
///
/// * `rows` - The recipients.
///
/// # Returns
///
/// The parameters.
fn bulk_parameters(rows: &[Member]) -> Value {
    let first = rows.first().map(|r| r.params.clone()).unwrap_or_default();
    let body: Vec<Value> = body_params(&first)
        .iter()
        .map(|b| json!({ "key": b.get("key"), "value": b.get("value"), "value_text": b.get("value_text") }))
        .collect();
    let mut out = Map::new();
    out.insert("body".to_owned(), Value::Array(body));
    if let Some(header) = first.get("header").filter(|h| !h.is_null()) {
        out.insert("header".to_owned(), header.clone());
    }
    Value::Object(out)
}

// ---- Store (hris.wa_job) -----------------------------------------------------------

/// A claimed recipient (`QueueRow`).
#[derive(Debug, Clone)]
struct QueueRow {
    /// Recipient id.
    id: String,
    /// Campaign id.
    campaign_id: String,
    /// Number.
    phone: String,
    /// Name.
    name: String,
    /// Qontak parameters.
    params: Value,
    /// Attempts so far (this one included).
    attempts: i64,
}

/// A queued recipient of a bulk campaign.
#[derive(Debug, Clone)]
struct Member {
    /// Recipient id.
    id: String,
    /// Number.
    phone: String,
    /// Name.
    name: String,
    /// Qontak parameters.
    params: Value,
    /// Attempts so far.
    attempts: i64,
    /// Not before this time (ms), if set.
    next_attempt_at: Option<i64>,
    /// Last error.
    last_error: Option<String>,
}

/// A campaign as the worker needs it (`CampaignInfo`).
#[derive(Debug, Clone, Default)]
struct Campaign {
    /// Id.
    id: String,
    /// Name (label of the broadcasts).
    name: String,
    /// Qontak template.
    template_id: String,
    /// `WhatsApp` channel.
    channel_integration_id: String,
    /// Template language.
    language: String,
    /// Contact list in progress (bulk).
    bulk_list_id: Option<String>,
    /// direct | bulk.
    engine: String,
}

/// A text field of a row.
///
/// # Arguments
///
/// * `row` - JSON row.
/// * `key` - Field.
///
/// # Returns
///
/// The text ("" when missing).
fn field(row: &Value, key: &str) -> String {
    js_text(row.get(key))
}

/// Reads a campaign row.
///
/// # Arguments
///
/// * `row` - JSON row.
///
/// # Returns
///
/// The campaign.
fn campaign_of(row: &Value) -> Campaign {
    Campaign {
        id: field(row, "id"),
        name: field(row, "name"),
        template_id: field(row, "template_id"),
        channel_integration_id: field(row, "channel_integration_id"),
        language: field(row, "language"),
        bulk_list_id: Some(field(row, "bulk_list_id")).filter(|s| !s.is_empty()),
        engine: field(row, "engine"),
    }
}

/// One `hris.wa_job` call.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `args` - `{ action, … }`.
///
/// # Returns
///
/// The reply.
///
/// # Errors
///
/// The database error, as text.
async fn job(state: &AppState, args: Value) -> Result<Value, String> {
    let raw = state
        .db
        .system("select hris.wa_job($1)::text", &args)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&raw).map_err(|e| e.to_string())
}

/// Takes the lease (one worker at a time).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `holder` - This run's name.
/// * `seconds` - Lease length.
///
/// # Returns
///
/// `true` when taken.
///
/// # Errors
///
/// The database error.
async fn acquire(state: &AppState, holder: &str, seconds: i64) -> Result<bool, String> {
    let res = job(
        state,
        json!({ "action": "lease_acquire", "holder": holder, "seconds": seconds }),
    )
    .await?;
    Ok(res.get("ok").and_then(Value::as_bool).unwrap_or(false))
}

/// Gives the lease back.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `holder` - This run's name.
async fn release(state: &AppState, holder: &str) {
    if let Err(error) = job(state, json!({ "action": "lease_release", "holder": holder })).await {
        tracing::warn!(%error, "wa lease release failed");
    }
}

/// Requests left in the current minute.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// The budget.
///
/// # Errors
///
/// The database error.
async fn budget(state: &AppState) -> Result<i64, String> {
    let res = job(state, json!({ "action": "budget", "perMinute": PER_MINUTE })).await?;
    Ok(res.get("budget").and_then(Value::as_i64).unwrap_or(0))
}

/// Updates recipients in chunks of 200.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `ids` - Recipient ids.
/// * `patch` - Columns to set (`"now"` for a time column means now).
///
/// # Errors
///
/// The database error.
async fn update_ids(state: &AppState, ids: &[String], patch: &Value) -> Result<(), String> {
    for chunk in ids.chunks(200) {
        job(
            state,
            json!({ "action": "recipients_patch", "ids": chunk, "patch": patch }),
        )
        .await?;
    }
    Ok(())
}

/// Updates a campaign.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `id` - Campaign id.
/// * `patch` - Columns to set.
///
/// # Errors
///
/// The database error.
async fn campaign_patch(state: &AppState, id: &str, patch: Value) -> Result<(), String> {
    job(state, json!({ "action": "campaign_patch", "id": id, "patch": patch }))
        .await
        .map(|_| ())
}

/// Campaigns by id.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `ids` - Campaign ids.
///
/// # Returns
///
/// The campaigns.
///
/// # Errors
///
/// The database error.
async fn campaigns(state: &AppState, ids: &[String]) -> Result<Vec<Campaign>, String> {
    let res = job(state, json!({ "action": "campaigns", "ids": ids })).await?;
    Ok(res
        .get("campaigns")
        .and_then(Value::as_array)
        .map(|c| c.iter().map(campaign_of).collect())
        .unwrap_or_default())
}

/// Back to the queue (`requeue()`); `refund` does not count this attempt.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `id` - Recipient id.
/// * `next_at` - Not before this time (ms), if any.
/// * `error` - Last error; `None` means it was never sent (no rate-budget use).
/// * `refund` - Whether to give the attempt back.
///
/// # Errors
///
/// The database error.
async fn requeue(
    state: &AppState,
    id: &str,
    next_at: Option<i64>,
    error: Option<&str>,
    refund: bool,
) -> Result<(), String> {
    let mut patch = Map::new();
    patch.insert("status".to_owned(), json!("queued"));
    patch.insert(
        "next_attempt_at".to_owned(),
        next_at.map_or(Value::Null, |ms| Value::String(iso(ms))),
    );
    patch.insert(
        "last_error".to_owned(),
        error.map_or(Value::Null, |e| Value::String(e.to_owned())),
    );
    if refund {
        let res = job(state, json!({ "action": "attempts", "id": id })).await?;
        let attempts = res.get("attempts").and_then(Value::as_i64).unwrap_or(1);
        patch.insert("attempts".to_owned(), json!((attempts - 1).max(0)));
    }
    if error.is_none() {
        patch.insert("last_attempt_at".to_owned(), Value::Null);
    }
    update_ids(state, &[id.to_owned()], &Value::Object(patch)).await
}

// ---- Direct engine (engine.ts) -----------------------------------------------------

/// Counters of a direct run (`DrainResult`).
#[derive(Debug, Default, Clone, Copy)]
struct Counts {
    /// Accepted by Qontak.
    sent: u32,
    /// Failed or unsure.
    failed: u32,
    /// Put back with a delay.
    retried: u32,
}

/// State shared by the requests in flight.
#[derive(Debug, Default)]
struct Shared {
    /// Counters.
    counts: Counts,
    /// When the next request may leave (ms).
    next_at: i64,
    /// Credentials gone: stop the run.
    halt: bool,
    /// Campaigns stopped in this run.
    stopped: HashSet<String>,
}

/// Locks the shared state, surviving a panicked holder.
///
/// # Arguments
///
/// * `shared` - The state.
///
/// # Returns
///
/// The guard.
fn lock(shared: &Mutex<Shared>) -> std::sync::MutexGuard<'_, Shared> {
    shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Sends one recipient and files the outcome (`sendOne`).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `shared` - Run state.
/// * `row` - The recipient.
/// * `c` - Its campaign.
///
/// # Errors
///
/// A database error while filing the outcome.
async fn send_one(state: &AppState, shared: &Mutex<Shared>, row: &QueueRow, c: &Campaign) -> Result<(), String> {
    match send_direct(row, c).await {
        Ok(reference) => {
            let patch = json!({ "status": "sent", "sent_at": "now", "qontak_ref": reference, "last_error": null });
            update_ids(state, std::slice::from_ref(&row.id), &patch).await?;
            lock(shared).counts.sent += 1;
        }
        Err(err) if err.code == "rate_limited" => {
            // Out of quota sooner than counted (other requests on the account): back off as told.
            let wait = err.retry_after_ms.unwrap_or(60_000);
            let until = now_ms() + wait;
            {
                let mut s = lock(shared);
                s.next_at = s.next_at.max(until);
                s.counts.retried += 1;
            }
            requeue(state, &row.id, Some(until), Some("rate_limited"), true).await?;
        }
        Err(err) if err.lost_access() => {
            // Not this row's fault: the campaign stops, its rows stay queued.
            requeue(state, &row.id, None, None, true).await?;
            let first = {
                let mut s = lock(shared);
                s.halt = true;
                s.stopped.insert(row.campaign_id.clone())
            };
            if first {
                let reason: String = format!("{}: {}", err.code, err.message).chars().take(500).collect();
                campaign_patch(
                    state,
                    &row.campaign_id,
                    json!({ "status": "failed", "stop_reason": reason, "finished_at": "now" }),
                )
                .await?;
            }
        }
        Err(err) if err.code == "network" => {
            update_ids(
                state,
                std::slice::from_ref(&row.id),
                &json!({ "status": "unknown", "last_error": format!("network: {}", err.message) }),
            )
            .await?;
            lock(shared).counts.failed += 1;
        }
        Err(err) if err.code == "upstream" && row.attempts < MAX_ATTEMPTS => {
            let step = usize::try_from((row.attempts - 1).clamp(0, 2)).unwrap_or(0);
            let wait = BACKOFF_MS.get(step).copied().unwrap_or(180_000);
            requeue(
                state,
                &row.id,
                Some(now_ms() + wait),
                Some(&format!("{}: {}", err.status, err.message)),
                false,
            )
            .await?;
            lock(shared).counts.retried += 1;
        }
        Err(err) => {
            let message = if err.message.is_empty() {
                err.code.to_owned()
            } else {
                err.message.clone()
            };
            update_ids(
                state,
                std::slice::from_ref(&row.id),
                &json!({ "status": "failed", "last_error": message.chars().take(500).collect::<String>() }),
            )
            .await?;
            lock(shared).counts.failed += 1;
        }
    }
    Ok(())
}

/// Reads a claimed row.
///
/// # Arguments
///
/// * `row` - JSON row of `claim_wa_recipients`.
///
/// # Returns
///
/// The row.
fn queue_row(row: &Value) -> QueueRow {
    QueueRow {
        id: field(row, "id"),
        campaign_id: field(row, "campaign_id"),
        phone: field(row, "phone"),
        name: field(row, "name"),
        params: row.get("params").cloned().unwrap_or_default(),
        attempts: row.get("attempts").and_then(Value::as_i64).unwrap_or(1),
    }
}

/// A random suffix for lease holders.
///
/// # Returns
///
/// Six base-36 characters.
fn suffix() -> String {
    let mut bytes = [0_u8; 6];
    let _ = random(&mut bytes);
    bytes
        .iter()
        .map(|b| char::from(b"0123456789abcdefghijklmnopqrstuvwxyz"[usize::from(*b) % 36]))
        .collect()
}

/// Drains direct campaigns for up to `deadline_ms` (`drainDirect()`).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `deadline_ms` - Time budget.
///
/// # Returns
///
/// The counters, or `None` when another worker holds the lease.
///
/// # Errors
///
/// A database error.
async fn drain_direct(state: &AppState, deadline_ms: i64) -> Result<Option<Counts>, String> {
    let start = now_ms();
    let end_at = start + deadline_ms;
    let holder = format!("w-{start}-{}", suffix());
    if !acquire(state, &holder, (deadline_ms + 999) / 1000 + 20).await? {
        return Ok(None);
    }
    let shared = Arc::new(Mutex::new(Shared {
        next_at: now_ms(),
        ..Shared::default()
    }));
    let outcome = direct_loop(state, &shared, end_at).await;
    release(state, &holder).await;
    outcome?;
    let counts = lock(&shared).counts;
    Ok(Some(counts))
}

/// The body of [`drain_direct`] while the lease is held.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `shared` - Run state.
/// * `end_at` - Deadline (ms).
///
/// # Errors
///
/// A database error.
async fn direct_loop(state: &AppState, shared: &Arc<Mutex<Shared>>, end_at: i64) -> Result<(), String> {
    let mut inflight: JoinSet<Result<(), String>> = JoinSet::new();
    let mut cache: HashMap<String, Campaign> = HashMap::new();
    'outer: while !lock(shared).halt && now_ms() < end_at - SPACING_MS {
        let left = budget(state).await?;
        if left <= 0 {
            let pause = (end_at - now_ms()).clamp(0, 3_000);
            tokio::time::sleep(Duration::from_millis(u64::try_from(pause).unwrap_or(0))).await;
            continue;
        }
        let res = job(state, json!({ "action": "claim", "limit": left.min(CLAIM_BATCH) })).await?;
        let rows: Vec<QueueRow> = res
            .get("rows")
            .and_then(Value::as_array)
            .map(|r| r.iter().map(queue_row).collect())
            .unwrap_or_default();
        if rows.is_empty() {
            match inflight.join_next().await {
                None => break,
                Some(done) => {
                    done.map_err(|e| e.to_string())??;
                    continue;
                }
            }
        }
        let missing: Vec<String> = rows
            .iter()
            .map(|r| r.campaign_id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .filter(|id| !cache.contains_key(id))
            .collect();
        if !missing.is_empty() {
            for c in campaigns(state, &missing).await? {
                cache.insert(c.id.clone(), c);
            }
        }
        for (i, row) in rows.iter().enumerate() {
            let c = cache.get(&row.campaign_id).cloned();
            let (halt, late, stopped, next_at) = {
                let s = lock(shared);
                (
                    s.halt,
                    s.next_at.max(now_ms()) > end_at - SPACING_MS,
                    s.stopped.contains(&row.campaign_id),
                    s.next_at,
                )
            };
            // Out of time or stopped: claimed rows go back untouched for the next run.
            let Some(c) = c.filter(|_| !halt && !late && !stopped) else {
                for r in &rows[i..] {
                    requeue(state, &r.id, None, None, true).await?;
                }
                if late {
                    break 'outer;
                }
                break;
            };
            let wait = next_at - now_ms();
            if wait > 0 {
                tokio::time::sleep(Duration::from_millis(u64::try_from(wait).unwrap_or(0))).await;
            }
            {
                let mut s = lock(shared);
                s.next_at = s.next_at.max(now_ms()) + SPACING_MS;
            }
            let (state, shared, row) = (state.clone(), shared.clone(), row.clone());
            inflight.spawn(async move { send_one(&state, &shared, &row, &c).await });
            if inflight.len() >= MAX_INFLIGHT {
                if let Some(done) = inflight.join_next().await {
                    done.map_err(|e| e.to_string())??;
                }
            }
        }
    }
    while let Some(done) = inflight.join_next().await {
        done.map_err(|e| e.to_string())??;
    }
    job(state, json!({ "action": "finalize" })).await.map(|_| ())
}

// ---- Bulk engine (bulk.ts) --------------------------------------------------------

/// Queued recipients of a campaign: those on `list`, or (no list) those not on any list and due.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `campaign` - Campaign id.
/// * `list` - Contact list id.
///
/// # Returns
///
/// The recipients by sequence.
///
/// # Errors
///
/// The database error.
async fn queued_rows(state: &AppState, campaign: &str, list: Option<&str>) -> Result<Vec<Member>, String> {
    let res = job(
        state,
        json!({ "action": "queued_rows", "campaignId": campaign, "listId": list.unwrap_or("") }),
    )
    .await?;
    Ok(res
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|r| Member {
                    id: field(r, "id"),
                    phone: field(r, "phone"),
                    name: field(r, "name"),
                    params: r.get("params").cloned().unwrap_or_default(),
                    attempts: r.get("attempts").and_then(Value::as_i64).unwrap_or(0),
                    next_attempt_at: r.get("next_attempt_at").and_then(Value::as_str).and_then(parse_iso),
                    last_error: r.get("last_error").and_then(Value::as_str).map(str::to_owned),
                })
                .collect()
        })
        .unwrap_or_default())
}

/// Bulk credentials or scope gone: continue through direct without losing the queue.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `c` - The campaign.
/// * `list` - Its current contact list, if any.
/// * `reason` - Why.
///
/// # Errors
///
/// The database error.
async fn fallback_to_direct(state: &AppState, c: &Campaign, list: Option<&str>, reason: &str) -> Result<(), String> {
    if let Some(list) = list {
        let ids: Vec<String> = queued_rows(state, &c.id, Some(list))
            .await?
            .into_iter()
            .map(|m| m.id)
            .collect();
        update_ids(state, &ids, &json!({ "bulk_list_id": null })).await?;
    }
    campaign_patch(
        state,
        &c.id,
        json!({ "engine": "direct", "bulk_list_id": null, "stop_reason": null }),
    )
    .await?;
    tracing::warn!(campaign = %c.id, %reason, "[wa-bulk] → direct");
    Ok(())
}

/// Sleeps for a number of milliseconds (none when negative).
///
/// # Arguments
///
/// * `ms` - Duration.
async fn sleep_ms(ms: i64) {
    tokio::time::sleep(Duration::from_millis(u64::try_from(ms).unwrap_or(0))).await;
}

/// One step of one bulk campaign (`step()`).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `c` - The campaign.
/// * `end_at` - Deadline (ms).
///
/// # Returns
///
/// Recipients accepted by Qontak.
///
/// # Errors
///
/// A database error.
#[allow(clippy::too_many_lines, reason = "one step of the Next.js engine, kept in its order")]
async fn step(state: &AppState, c: &Campaign, end_at: i64) -> Result<usize, String> {
    let mut list_id = c.bulk_list_id.clone();

    // 1 — Upload this round's contact list (each number once).
    if list_id.is_none() {
        let round = pick_round(queued_rows(state, &c.id, None).await?);
        if round.is_empty() {
            return Ok(0);
        }
        let name = format!("{} · {}", c.name, wita_short(now_ms()));
        let created = request(
            "POST",
            "/contacts/contact_lists/async",
            &[],
            Body::ContactList(name, build_csv(&round)),
        )
        .await
        .map(|res| to_contact_list(&res));
        let id = match created {
            Ok(list) if !list.id.is_empty() => list.id,
            Ok(_) => return Ok(0),
            Err(e) => {
                if e.lost_access() {
                    fallback_to_direct(state, c, None, &e.message).await?;
                }
                // Anything else (network, 5xx, 429): nothing sent yet, try next tick.
                return Ok(0);
            }
        };
        let ids: Vec<String> = round.iter().map(|r| r.id.clone()).collect();
        update_ids(state, &ids, &json!({ "bulk_list_id": id })).await?;
        campaign_patch(state, &c.id, json!({ "bulk_list_id": id })).await?;
        list_id = Some(id);
    }
    let list_id = list_id.unwrap_or_default();

    // 2 — Wait for Qontak to import it.
    let list = loop {
        let list = match request(
            "GET",
            &format!("/contacts/contact_lists/{}", encode_component(&list_id)),
            &[],
            Body::None,
        )
        .await
        {
            Ok(res) => to_contact_list(&res),
            Err(e) => {
                if e.lost_access() {
                    fallback_to_direct(state, c, Some(&list_id), &e.message).await?;
                }
                return Ok(0);
            }
        };
        if !matches!(list.progress.as_str(), "processing" | "pending" | "") {
            break list;
        }
        if now_ms() + POLL_MS > end_at - 20_000 {
            return Ok(0);
        }
        sleep_ms(POLL_MS).await;
    };

    let mut members = queued_rows(state, &c.id, Some(&list_id)).await?;
    let close = json!({ "bulk_list_id": null });
    if members.is_empty() {
        campaign_patch(state, &c.id, close).await?;
        return Ok(0);
    }
    // Ready but still in a 429 gap: wait here when it ends within this run.
    let until = members.iter().filter_map(|m| m.next_attempt_at).max().unwrap_or(0);
    if until > now_ms() {
        if until > end_at - 20_000 {
            return Ok(0);
        }
        sleep_ms(until - now_ms()).await;
    }

    // 3 — Contacts Qontak refused at import fail, with the reason.
    if list.progress != "success" && list.count - list.failed <= 0 {
        let detail = if list.errors.is_null() {
            Value::String(list.progress.clone())
        } else {
            list.errors.clone()
        };
        let ids: Vec<String> = members.iter().map(|m| m.id.clone()).collect();
        let reason = format!(
            "Qontak menolak contact list: {}",
            detail.to_string().chars().take(300).collect::<String>()
        );
        update_ids(
            state,
            &ids,
            &json!({ "status": "failed", "bulk_list_id": null, "last_error": reason }),
        )
        .await?;
        campaign_patch(state, &c.id, close).await?;
        return Ok(0);
    }
    if list.failed > 0 {
        let bad = failed_contacts(&list_id).await.unwrap_or_default();
        for m in members.iter().filter(|m| bad.contains_key(&m.phone)) {
            let why = bad.get(&m.phone).cloned().unwrap_or_default();
            let patch = json!({ "status": "failed", "bulk_list_id": null, "last_error": format!("Ditolak Qontak saat impor kontak: {why}") });
            update_ids(state, std::slice::from_ref(&m.id), &patch).await?;
        }
        members.retain(|m| !bad.contains_key(&m.phone));
        if members.is_empty() {
            campaign_patch(state, &c.id, close).await?;
            return Ok(0);
        }
    }

    // 4 — ONE broadcast for the whole list.
    let ids: Vec<String> = members.iter().map(|m| m.id.clone()).collect();
    let attempts = members.iter().map(|m| m.attempts).max().unwrap_or(0) + 1;
    update_ids(
        state,
        &ids,
        &json!({ "status": "sending", "attempts": attempts, "last_attempt_at": "now" }),
    )
    .await?;
    let payload = json!({
        "name": c.name.chars().take(100).collect::<String>(),
        "message_template_id": c.template_id,
        "contact_list_id": list_id,
        "channel_integration_id": c.channel_integration_id,
        "language": { "code": c.language },
        "parameters": bulk_parameters(&members),
        "execute_type": "immediately",
    });
    let err = match request("POST", "/broadcasts/whatsapp", &[], Body::Json(payload)).await {
        Ok(res) => {
            let reference = data_id(&res);
            let patch = json!({ "status": "sent", "sent_at": "now", "qontak_ref": reference, "bulk_list_id": null, "last_error": null });
            update_ids(state, &ids, &patch).await?;
            campaign_patch(
                state,
                &c.id,
                json!({ "bulk_list_id": null, "qontak_broadcast_id": reference }),
            )
            .await?;
            return Ok(ids.len());
        }
        Err(err) => err,
    };
    if err.code == "network" {
        // The broadcast may exist: never re-sent automatically.
        let patch =
            json!({ "status": "unknown", "bulk_list_id": null, "last_error": format!("network: {}", err.message) });
        update_ids(state, &ids, &patch).await?;
        campaign_patch(state, &c.id, close).await?;
    } else if err.lost_access() {
        update_ids(
            state,
            &ids,
            &json!({ "status": "queued", "attempts": attempts - 1, "last_attempt_at": null }),
        )
        .await?;
        fallback_to_direct(state, c, Some(&list_id), &err.message).await?;
    } else if err.code == "rate_limited" {
        // The bulk slot (1 per 5 minutes) is taken: not sent, so not a failed attempt.
        let prefix = format!("{RATE_WAIT}:");
        let since = members
            .iter()
            .filter_map(|m| {
                m.last_error
                    .as_deref()
                    .and_then(|e| e.strip_prefix(&prefix))
                    .and_then(parse_iso)
            })
            .min()
            .unwrap_or_else(now_ms);
        if now_ms() - since > MAX_BULK_WAIT_MS {
            let patch = json!({ "status": "queued", "attempts": attempts - 1, "last_attempt_at": null, "next_attempt_at": null, "last_error": null });
            update_ids(state, &ids, &patch).await?;
            fallback_to_direct(
                state,
                c,
                Some(&list_id),
                &format!("antre jatah bulk > {} menit", MAX_BULK_WAIT_MS / 60_000),
            )
            .await?;
            return Ok(0);
        }
        let wait = err.retry_after_ms.unwrap_or(BULK_GAP_MS) + 3_000;
        let patch = json!({
            "status": "queued", "attempts": attempts - 1, "last_attempt_at": null,
            "next_attempt_at": iso(now_ms() + wait), "last_error": format!("{RATE_WAIT}:{}", iso(since)),
        });
        update_ids(state, &ids, &patch).await?;
    } else if err.code == "upstream" && attempts < MAX_ATTEMPTS {
        // Refused = not sent. The same list is used again next tick.
        let reason: String = format!("{}: {}", err.status, err.message).chars().take(500).collect();
        update_ids(
            state,
            &ids,
            &json!({ "status": "queued", "next_attempt_at": iso(now_ms() + 60_000), "last_error": reason }),
        )
        .await?;
    } else {
        let message = if err.message.is_empty() {
            err.code.to_owned()
        } else {
            err.message.clone()
        };
        let patch = json!({ "status": "failed", "bulk_list_id": null, "last_error": message.chars().take(500).collect::<String>() });
        update_ids(state, &ids, &patch).await?;
        campaign_patch(state, &c.id, close).await?;
    }
    Ok(0)
}

/// Runs every sending bulk campaign until the deadline (`drainBulk()`).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `deadline_ms` - Time budget.
///
/// # Returns
///
/// Recipients accepted by Qontak.
///
/// # Errors
///
/// A database error.
async fn drain_bulk(state: &AppState, deadline_ms: i64) -> Result<usize, String> {
    let end_at = now_ms() + deadline_ms;
    let holder = format!("b-{}-{}", now_ms(), suffix());
    if !acquire(state, &holder, (deadline_ms + 999) / 1000 + 20).await? {
        return Ok(0);
    }
    let outcome = async {
        let mut sent = 0;
        let res = job(state, json!({ "action": "bulk_campaigns" })).await?;
        let list: Vec<Campaign> = res
            .get("campaigns")
            .and_then(Value::as_array)
            .map(|c| c.iter().map(campaign_of).collect())
            .unwrap_or_default();
        for mut c in list {
            // The next round (same number, another parcel) follows right away.
            for _ in 0..5 {
                if now_ms() >= end_at - 25_000 {
                    break;
                }
                let n = step(state, &c, end_at).await?;
                let fresh = campaigns(state, std::slice::from_ref(&c.id))
                    .await?
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                sent += n;
                if fresh.engine != "bulk" || fresh.bulk_list_id.is_some() {
                    break;
                }
                c.bulk_list_id = None;
                if n == 0 {
                    break;
                }
            }
        }
        job(state, json!({ "action": "finalize" })).await?;
        Ok::<usize, String>(sent)
    }
    .await;
    release(state, &holder).await;
    outcome
}

// ---- Delivery reports (store.ts syncDelivery) ---------------------------------------

/// Asks Qontak how accepted messages fared, with what is left of the rate budget.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `limit` - Broadcasts to ask about at most.
///
/// # Returns
///
/// Recipients whose delivery became final.
///
/// # Errors
///
/// A database error.
async fn sync_delivery(state: &AppState, limit: i64) -> Result<usize, String> {
    let n = limit.min(budget(state).await? - 5);
    if n <= 0 {
        return Ok(0);
    }
    let recheck = now_ms() - 30_000;
    let due = job(state, json!({ "action": "delivery_due", "limit": n * 20 })).await?;
    let mut refs: Vec<String> = Vec::new();
    for r in due.get("rows").and_then(Value::as_array).cloned().unwrap_or_default() {
        if r.get("delivery_checked_at")
            .and_then(Value::as_str)
            .and_then(parse_iso)
            .is_some_and(|at| at >= recheck)
        {
            continue;
        }
        let reference = field(&r, "qontak_ref");
        if !refs.contains(&reference) {
            refs.push(reference);
        }
        if i64::try_from(refs.len()).unwrap_or(i64::MAX) >= n {
            break;
        }
    }
    let mut done = 0;
    for reference in refs {
        let found = job(state, json!({ "action": "delivery_members", "ref": reference })).await?;
        let members: Vec<(String, String)> = found
            .get("rows")
            .and_then(Value::as_array)
            .map(|rows| rows.iter().map(|m| (field(m, "id"), field(m, "phone"))).collect())
            .unwrap_or_default();
        if members.is_empty() {
            continue;
        }
        match broadcast_log(&reference).await {
            Ok(log) => {
                // One update per outcome, not one per recipient.
                let mut groups: HashMap<(String, Option<String>), Vec<String>> = HashMap::new();
                for (id, phone) in &members {
                    let entry = log.iter().find(|l| &l.phone == phone).or_else(|| {
                        if log.len() == 1 && members.len() == 1 {
                            log.first()
                        } else {
                            None
                        }
                    });
                    let status = entry
                        .and_then(|e| e.status.clone())
                        .unwrap_or_else(|| "pending".to_owned());
                    let error = entry.and_then(|e| e.error.clone());
                    if FINAL_DELIVERY.contains(&status.as_str()) {
                        done += 1;
                    }
                    groups.entry((status, error)).or_default().push(id.clone());
                }
                for ((status, error), ids) in groups {
                    let patch =
                        json!({ "delivery_status": status, "delivery_error": error, "delivery_checked_at": "now" });
                    update_ids(state, &ids, &patch).await?;
                }
            }
            Err(e) if e.code == "rate_limited" => break,
            Err(_) => {
                let ids: Vec<String> = members.into_iter().map(|(id, _)| id).collect();
                update_ids(state, &ids, &json!({ "delivery_checked_at": "now" })).await?;
            }
        }
    }
    Ok(done)
}

/// Drains the queue for up to `deadline_ms` (`runDrain()`): bulk, direct, then delivery reports.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `deadline_ms` - Time budget.
///
/// # Returns
///
/// `{ sent, failed, retried }` or `{ busy, sent }`, as the Next.js worker answered.
pub(super) async fn run_drain(state: &AppState, deadline_ms: i64) -> Value {
    let started = now_ms();
    // Bulk campaigns first: a few requests each, done quickly.
    let bulk = drain_bulk(state, deadline_ms).await.unwrap_or_else(|error| {
        tracing::error!(%error, "[wa-bulk]");
        0
    });
    let left = (deadline_ms - (now_ms() - started)).max(5_000);
    match drain_direct(state, left).await {
        Ok(Some(counts)) => {
            if let Err(error) = sync_delivery(state, 10).await {
                tracing::warn!(%error, "[wa-delivery]");
            }
            json!({ "sent": counts.sent as usize + bulk, "failed": counts.failed, "retried": counts.retried })
        }
        Ok(None) => json!({ "busy": true, "sent": bulk, "failed": 0, "retried": 0 }),
        Err(error) => {
            tracing::error!(%error, "[wa-direct]");
            json!({ "error": "worker_failed", "sent": bulk })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The signature of the Mekari documentation example.
    #[test]
    fn signature() {
        let header = sign(
            "GET",
            "/qontak/chat/v1/templates/whatsapp?limit=100",
            "id",
            "secret",
            "Thu, 01 Jan 1970 00:00:00 GMT",
        );
        assert!(
            header.starts_with(
                r#"hmac username="id", algorithm="hmac-sha256", headers="date request-line", signature=""#
            )
        );
        // node: crypto.createHmac("sha256","secret").update("date: Thu, 01 Jan 1970 00:00:00 GMT\nGET /qontak/chat/v1/templates/whatsapp?limit=100 HTTP/1.1").digest("base64")
        assert!(header.ends_with(&format!("signature=\"{}\"", EXPECTED_SIGNATURE)));
    }

    /// Expected HMAC of [`signature`], computed with Node.js.
    const EXPECTED_SIGNATURE: &str = "lVDC3WQb9T/gD1VsYF/bg+YijDvW3ToXwBIXh5jR4aA=";

    /// CSV and parameters as `bulk-core.ts` builds them.
    #[test]
    fn bulk_core() {
        let params = json!({ "body": [{ "key": "1", "value": "resi", "value_text": "JX1, \"A\"" }] });
        let member = |id: &str, phone: &str, name: &str| Member {
            id: id.to_owned(),
            phone: phone.to_owned(),
            name: name.to_owned(),
            params: params.clone(),
            attempts: 0,
            next_attempt_at: None,
            last_error: None,
        };
        let round = pick_round(vec![
            member("1", "62811", "Ani\nB"),
            member("2", "62811", "Ani"),
            member("3", "62812", ""),
        ]);
        assert_eq!(round.len(), 2);
        assert_eq!(
            build_csv(&round),
            "phone_number,full_name,resi\n62811,Ani B,\"JX1, \"\"A\"\"\"\n62812,62812,\"JX1, \"\"A\"\"\"\n"
        );
        assert_eq!(bulk_parameters(&round)["body"][0]["value"], "resi");
        assert!(bulk_parameters(&round).get("header").is_none());
        assert_eq!(
            encode_query(&[
                ("limit", "100".to_owned()),
                ("cursor", "a b=".to_owned()),
                ("x", String::new())
            ]),
            "limit=100&cursor=a+b%3D"
        );
        assert_eq!(encode_component("a/b c"), "a%2Fb%20c");
    }

    /// Qontak error bodies read as `errorText()` reads them.
    #[test]
    fn error_texts() {
        assert_eq!(error_text(&json!({ "error": { "messages": ["a", "b"] } })), "a; b");
        assert_eq!(
            error_text(&json!({ "message": "rate_limit_reset: 132" })),
            "rate_limit_reset: 132"
        );
        assert_eq!(error_text(&json!({ "errors": [{ "message": "x" }, "y"] })), "x; y");
        assert_eq!(error_text(&Value::Null), "");
    }
}
