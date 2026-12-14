//! Blast `WhatsApp`: campaigns of Qontak template messages, created from the
//! Receipt Sales labels or an uploaded sheet.
//!
//! A port of the `/api/wa-blast/*` route handlers of the Next.js app and the
//! server parts of `src/lib/qontak/` they use: the HMAC-signed Mekari gateway
//! client, the template model (slots and their guessed meaning), `WhatsApp`
//! phone normalisation and campaign creation. The database half (campaign
//! rows, counts, the 14-day anti double blast guard, cancel, start, retry)
//! lives in the `hris.wa_*` functions of migration 0106.
//!
//! Sending itself is NOT done here: the queue worker (`cron/wa-blast-worker`,
//! owned by the scheduled-jobs module) drains queued recipients through
//! `hris.wa_job`; send and retry start it at once. Access follows the Receipt Sales menu (`receipt.view`), as
//! decided for the Next.js app.

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    sync::Mutex,
    time::Duration,
};

use axum::{
    Extension, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use base64::Engine as _;
use bytes::Bytes;
use serde::Serialize;
use serde_json::{Map, Value, json};

use super::{
    common::{Who, env, guard, http, http_date, iso_date, now_ms},
    receipt::{courier_of, omni_configured, push_manual_tracking},
    sha256::hmac_sha256,
};
use crate::{
    compat::{error, fail, reply, run},
    routes::Caller,
    state::AppState,
};

// ───────────────────────────── constants ─────────────────────────────

/// Mekari API gateway.
const QONTAK_BASE: &str = "https://api.mekari.com";

/// Path prefix of Qontak Chat behind the gateway.
const QONTAK_PREFIX: &str = "/qontak/chat/v1";

/// Limit for one Qontak request.
const QONTAK_TIMEOUT: Duration = Duration::from_secs(15);

/// How long the template and channel lists are reused.
const LIST_TTL_MS: i64 = 5 * 60_000;

/// How long the "bulk path open" answer is reused.
const BULK_TTL_MS: i64 = 10 * 60_000;

/// Most recipients in one campaign (5,000 direct messages ≈ 1.5 hours).
const MAX_RECIPIENTS: usize = 5000;

/// Largest create request accepted (Vercel's 4.5 MB limit applied to the Next.js route).
const CREATE_BODY_LIMIT: usize = 5 * 1024 * 1024;

/// Most recipient ids one retry request may name.
const MAX_RETRY_IDS: usize = 200;

/// Waits before each background retry of the omnichannel attach.
const OMNI_RETRY_WAITS: [u64; 3] = [5, 15, 30];

/// Indonesian mobile numbers: 62 8xx, 11–15 digits including 62.
const ID_MIN: usize = 11;

/// See [`ID_MIN`].
const ID_MAX: usize = 15;

/// Calling codes of the destination countries that make sense for this shop
/// (`CALLING_CODE` of `phone.ts`, Indonesia excluded, in the same order).
const FOREIGN_CODES: [&str; 54] = [
    "65", "60", "673", "66", "63", "84", "855", "856", "95", "670", "852", "853", "886", "86", "81", "82", "91", "92",
    "880", "94", "977", "61", "64", "1", "44", "353", "31", "32", "49", "33", "39", "34", "351", "41", "43", "46",
    "47", "45", "358", "48", "420", "7", "90", "971", "966", "974", "965", "973", "968", "20", "27", "55", "52", "1",
];

/// Characters spreadsheets hide in phone cells (zero-width, word joiner, BOM, no-break spaces).
const INVISIBLE: [char; 7] = [
    '\u{200b}', '\u{200c}', '\u{200d}', '\u{2060}', '\u{feff}', '\u{a0}', '\u{202f}',
];

/// Indonesian month names, as `Intl.DateTimeFormat("id-ID", { month: "long" })`.
const MONTHS_ID: [&str; 12] = [
    "Januari",
    "Februari",
    "Maret",
    "April",
    "Mei",
    "Juni",
    "Juli",
    "Agustus",
    "September",
    "Oktober",
    "November",
    "Desember",
];

// ───────────────────────────── JavaScript value helpers ─────────────────────────────

/// JavaScript truthiness of a JSON value.
///
/// # Arguments
///
/// * `value` - The value (`None` is `undefined`).
///
/// # Returns
///
/// `false` for missing, `null`, `false`, `0`, `""`; `true` otherwise.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `String(value ?? "")` of JavaScript.
///
/// # Arguments
///
/// * `value` - The value (`None` is `undefined`).
///
/// # Returns
///
/// Its text: `""` for missing/`null`, numbers as JavaScript prints them, arrays joined with commas.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => {
            if n.is_i64() || n.is_u64() {
                n.to_string()
            } else {
                let f = n.as_f64().unwrap_or(0.0);
                if f.fract() == 0.0 && f.abs() < 1e15 {
                    format!("{f:.0}")
                } else {
                    format!("{f}")
                }
            }
        }
        Some(Value::Array(items)) => items.iter().map(|v| js_string(Some(v))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    }
}

/// The first `n` characters of a text (`slice(0, n)`).
///
/// # Arguments
///
/// * `s` - Text.
/// * `n` - Characters to keep.
///
/// # Returns
///
/// The prefix.
fn take_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The last `n` characters of a text (`slice(-n)`).
///
/// # Arguments
///
/// * `s` - Text.
/// * `n` - Characters to keep.
///
/// # Returns
///
/// The suffix.
fn last_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

// ───────────────────────────── Qontak client ─────────────────────────────

/// A failed Qontak call (`QontakError` of the Next.js client).
#[derive(Debug, Clone, PartialEq, Eq)]
struct QontakError {
    /// HTTP status (0 for a network failure).
    status: u16,
    /// Machine code: `scope_missing`, `unauthorized`, `rate_limited`, `invalid`, `upstream`, `network`.
    code: &'static str,
    /// What Qontak (or the network) said.
    message: String,
}

/// Whether the Qontak HMAC credentials are configured.
///
/// # Returns
///
/// `true` when `CLIENT_ID_QONTAK` and `CLIENT_SECRET_QONTAK` are both set.
fn qontak_configured() -> bool {
    env("CLIENT_ID_QONTAK").is_some() && env("CLIENT_SECRET_QONTAK").is_some()
}

/// The `Authorization` header of the Mekari HMAC gateway.
///
/// `signature = base64(HMAC-SHA256(secret, "date: <date>\n<METHOD> <path+query> HTTP/1.1"))`.
///
/// # Arguments
///
/// * `method` - HTTP method.
/// * `path_with_query` - Path and query exactly as sent.
/// * `client_id` - HMAC username.
/// * `secret` - HMAC secret.
/// * `date` - The `Date` header value (RFC 7231).
///
/// # Returns
///
/// The header value.
fn sign_request(method: &str, path_with_query: &str, client_id: &str, secret: &str, date: &str) -> String {
    let request_line = format!("{} {path_with_query} HTTP/1.1", method.to_uppercase());
    let tag = hmac_sha256(secret.as_bytes(), format!("date: {date}\n{request_line}").as_bytes());
    let signature = base64::engine::general_purpose::STANDARD.encode(tag);
    format!(
        r#"hmac username="{client_id}", algorithm="hmac-sha256", headers="date request-line", signature="{signature}""#
    )
}

/// Form-encodes query pairs as `URLSearchParams.toString()` does.
///
/// # Arguments
///
/// * `pairs` - Name/value pairs, in order (empty values are left out, as the Next.js client did).
///
/// # Returns
///
/// `a=1&b=x+y`, or `""`.
fn encode_query(pairs: &[(&str, &str)]) -> String {
    /// One form-encoded component.
    ///
    /// # Arguments
    ///
    /// * `s` - Text.
    ///
    /// # Returns
    ///
    /// The encoded text.
    fn component(s: &str) -> String {
        let mut out = String::with_capacity(s.len());
        for b in s.bytes() {
            match b {
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => out.push(char::from(b)),
                b' ' => out.push('+'),
                other => {
                    let _ = write!(out, "%{other:02X}");
                }
            }
        }
        out
    }
    pairs
        .iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| format!("{}={}", component(k), component(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// Readable error text of a Qontak answer (`errorText` of the Next.js client).
///
/// # Arguments
///
/// * `body` - Parsed answer (a string when it was not JSON).
///
/// # Returns
///
/// The message, or `""`.
fn error_text(body: &Value) -> String {
    match body {
        Value::Null => String::new(),
        Value::String(s) => take_chars(s, 300),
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
                        other => match other.get("message").filter(|m| !m.is_null()) {
                            Some(m) => js_string(Some(m)),
                            None => other.to_string(),
                        },
                    })
                    .collect::<Vec<_>>()
                    .join("; "),
                Some(obj @ Value::Object(_)) => {
                    if let Some(Value::Array(messages)) = obj.get("messages") {
                        messages
                            .iter()
                            .map(|m| js_string(Some(m)))
                            .collect::<Vec<_>>()
                            .join("; ")
                    } else if let Some(Value::String(m)) = obj.get("message") {
                        m.clone()
                    } else {
                        take_chars(&obj.to_string(), 300)
                    }
                }
                _ => take_chars(&body.to_string(), 300),
            }
        }
    }
}

/// Classifies a non-2xx Qontak answer.
///
/// # Arguments
///
/// * `status` - HTTP status.
/// * `body` - Parsed answer.
///
/// # Returns
///
/// The error: 429 → `rate_limited`; `MAG-008` (missing scope) → `scope_missing`;
/// 401/403 → `unauthorized`; 400/404/422 → `invalid`; else `upstream`.
fn classify(status: u16, body: &Value) -> QontakError {
    let text = error_text(body);
    let message = if text.is_empty() {
        format!("HTTP {status}")
    } else {
        text
    };
    let code = if status == 429 {
        "rate_limited"
    } else if message.contains("MAG-008") {
        "scope_missing"
    } else if status == 401 || status == 403 {
        "unauthorized"
    } else if matches!(status, 400 | 404 | 422) {
        "invalid"
    } else {
        "upstream"
    };
    QontakError { status, code, message }
}

/// One signed GET to Qontak Chat.
///
/// # Arguments
///
/// * `path` - Path below `/qontak/chat/v1`.
/// * `query` - Query pairs (signed exactly as sent).
///
/// # Returns
///
/// The parsed answer.
///
/// # Errors
///
/// [`QontakError`] for a missing configuration, a network failure or a non-2xx answer.
async fn qontak_get(path: &str, query: &[(&str, &str)]) -> Result<Value, QontakError> {
    let (Some(id), Some(secret)) = (env("CLIENT_ID_QONTAK"), env("CLIENT_SECRET_QONTAK")) else {
        return Err(QontakError {
            status: 503,
            code: "not_configured",
            message: "Qontak belum dikonfigurasi".to_owned(),
        });
    };
    let qs = encode_query(query);
    let path_with_query = if qs.is_empty() {
        format!("{QONTAK_PREFIX}{path}")
    } else {
        format!("{QONTAK_PREFIX}{path}?{qs}")
    };
    let date = http_date(now_ms());
    let network = |e: reqwest::Error| QontakError {
        status: 0,
        code: "network",
        message: e.to_string(),
    };
    let response = http()
        .get(format!("{QONTAK_BASE}{path_with_query}"))
        .header("Accept", "application/json")
        .header("Date", &date)
        .header(
            "Authorization",
            sign_request("GET", &path_with_query, &id, &secret, &date),
        )
        .timeout(QONTAK_TIMEOUT)
        .send()
        .await
        .map_err(network)?;
    let status = response.status().as_u16();
    let text = response.text().await.map_err(network)?;
    let body = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if (200..300).contains(&status) {
        Ok(body)
    } else {
        Err(classify(status, &body))
    }
}

/// The route answer for a failed Qontak call (`qontakFailure` of the Next.js guard).
///
/// # Arguments
///
/// * `e` - The failure.
///
/// # Returns
///
/// The status (429 for rate limiting, else 502) and `{ error, detail }`.
fn failure_body(e: &QontakError) -> (StatusCode, Value) {
    let code = match e.code {
        "scope_missing" => "qontak_scope_missing",
        "unauthorized" => "qontak_unauthorized",
        "rate_limited" => "qontak_rate_limited",
        _ => "qontak_failed",
    };
    let status = if e.status == 429 {
        StatusCode::TOO_MANY_REQUESTS
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, json!({ "error": code, "detail": e.message }))
}

/// [`failure_body`] as a response.
///
/// # Arguments
///
/// * `e` - The failure.
///
/// # Returns
///
/// The response.
fn qontak_failure(e: &QontakError) -> Response {
    let (status, body) = failure_body(e);
    reply(status, body)
}

// ───────────────────────────── template model ─────────────────────────────

/// One `{{n}}` occurrence in a text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct VarMatch {
    /// Byte offset of `{{`.
    start: usize,
    /// Byte offset just past `}}`.
    end: usize,
    /// The variable number as written.
    key: String,
}

/// Every `{{ n }}` of a text, left to right without overlap (`/\{\{\s*(\d+)\s*\}\}/g`).
///
/// # Arguments
///
/// * `text` - Template text.
///
/// # Returns
///
/// The matches.
fn find_vars(text: &str) -> Vec<VarMatch> {
    /// Byte offset past the whitespace starting at `i`.
    ///
    /// # Arguments
    ///
    /// * `text` - Text.
    /// * `i` - Start offset.
    ///
    /// # Returns
    ///
    /// The first offset that is not whitespace.
    fn skip_ws(text: &str, i: usize) -> usize {
        text[i..]
            .char_indices()
            .find(|(_, c)| !c.is_whitespace())
            .map_or(text.len(), |(o, _)| i + o)
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < text.len() {
        if text[i..].starts_with("{{") {
            let digits_from = skip_ws(text, i + 2);
            let digits_len = text[digits_from..].bytes().take_while(u8::is_ascii_digit).count();
            if digits_len > 0 {
                let after = skip_ws(text, digits_from + digits_len);
                if text[after..].starts_with("}}") {
                    out.push(VarMatch {
                        start: i,
                        end: after + 2,
                        key: text[digits_from..digits_from + digits_len].to_owned(),
                    });
                    i = after + 2;
                    continue;
                }
            }
        }
        i += text[i..].chars().next().map_or(1, char::len_utf8);
    }
    out
}

/// A text with its `{{n}}` variables removed.
///
/// # Arguments
///
/// * `text` - Text.
///
/// # Returns
///
/// The text without variables.
fn strip_vars(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for m in find_vars(text) {
        out.push_str(&text[at..m.start]);
        at = m.end;
    }
    out.push_str(&text[at..]);
    out
}

/// Guesses what a variable holds from the text just before it on its line.
///
/// This keeps variable order from ever being swapped: `blast_resi_lion` uses
/// `{{1}}`=tracking number, `{{2}}`=name, `blast_resi_jnt` the reverse; the
/// sentence ("No. resi: {{1}}", "Halo Kak {{2}}") is right for both.
///
/// # Arguments
///
/// * `before` - Text before the variable on the same line.
///
/// # Returns
///
/// `"awb"`, `"name"` or `"custom"`.
fn guess_meaning(before: &str) -> &'static str {
    const AWB: [&str; 4] = ["resi", "awb", "tracking", "lacak"];
    const NAME: [&str; 16] = [
        "halo", "hallo", "hai", "hi", "hey", "hello", "dear", "kak", "kakak", "bapak", "ibu", "bpk", "sdr", "mas",
        "mbak", "nama",
    ];
    // WhatsApp formatting marks (*bold*, _italic_, ~strike~) go first.
    let cleaned: String = before
        .to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '~'))
        .collect();
    let s = last_chars(&cleaned, 40);
    // `\s*[<punct>]?\s*$`: the text before the optional mark and the spaces around it.
    let stems = |punct: &[char]| -> Vec<String> {
        let t = s.trim_end();
        let mut out = vec![t.to_owned()];
        if let Some(stripped) = t.strip_suffix(|c: char| punct.contains(&c)) {
            out.push(stripped.trim_end().to_owned());
        }
        out
    };
    let awb_stems = stems(&[':', '#', '-']);
    let shipping = |t: &str| {
        t.strip_suffix("pengiriman").is_some_and(|rest| {
            let rest = rest.trim_end();
            rest.strip_suffix('.').unwrap_or(rest).ends_with("no")
        })
    };
    if awb_stems
        .iter()
        .any(|t| AWB.iter().any(|w| t.ends_with(w)) || shipping(t))
    {
        return "awb";
    }
    if stems(&[',', ':']).iter().any(|t| NAME.iter().any(|w| t.ends_with(w))) {
        return "name";
    }
    "custom"
}

/// One variable of a template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct TemplateSlot {
    /// Variable number as written: "1", "2", …
    key: String,
    /// `"body"` or `"button"`.
    part: &'static str,
    /// Button index (button slots only).
    #[serde(skip_serializing_if = "Option::is_none")]
    button_index: Option<usize>,
    /// Guessed meaning: `"name"`, `"awb"` or `"custom"`.
    meaning: &'static str,
    /// Text before the variable, for the form label ("No. resi:").
    context: String,
}

/// Template header.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct TemplateHeader {
    /// `TEXT`, `IMAGE`, `VIDEO`, `DOCUMENT`, … (upper case).
    format: String,
    /// Header text as Qontak gave it, or `null`.
    text: Value,
}

/// Template button.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct TemplateButton {
    /// Button type as Qontak gave it.
    #[serde(rename = "type")]
    kind: String,
    /// Button label.
    text: String,
    /// URL as Qontak gave it, or `null`.
    url: Value,
}

/// A `WhatsApp` template (`WaTemplate` of the Next.js app, same JSON).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct WaTemplate {
    /// Qontak template id.
    id: String,
    /// Template name (`blast_resi_lion`).
    name: String,
    /// Language code.
    language: String,
    /// Category.
    category: String,
    /// Body text with `{{n}}` variables.
    body: String,
    /// Header, if any.
    header: Option<TemplateHeader>,
    /// Footer as Qontak gave it, or `null`.
    footer: Value,
    /// Buttons.
    buttons: Vec<TemplateButton>,
    /// Variables to fill.
    slots: Vec<TemplateSlot>,
    /// `IMAGE`, `VIDEO` or `DOCUMENT` when the header needs a file URL.
    media_header: Option<&'static str>,
    /// Why the template cannot be sent from here, or `None`.
    unsupported: Option<&'static str>,
}

/// The body slots of a text, sorted by number (each number once).
///
/// # Arguments
///
/// * `text` - Body text.
///
/// # Returns
///
/// The slots.
fn slots_from_text(text: &str) -> Vec<TemplateSlot> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in find_vars(text) {
        if !seen.insert(m.key.clone()) {
            continue;
        }
        let line_start = text[..m.start].rfind('\n').map_or(0, |p| p + 1);
        let line = &text[line_start..m.start];
        out.push(TemplateSlot {
            key: m.key,
            part: "body",
            button_index: None,
            meaning: guess_meaning(line),
            context: last_chars(line.trim(), 40),
        });
    }
    out.sort_by(|a, b| {
        let (x, y) = (a.key.parse::<f64>().unwrap_or(0.0), b.key.parse::<f64>().unwrap_or(0.0));
        x.partial_cmp(&y).unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

/// Qontak's raw template (`GET /templates/whatsapp`) → our model (`toWaTemplate`).
///
/// # Arguments
///
/// * `raw` - One template as Qontak lists it.
///
/// # Returns
///
/// The template.
fn to_wa_template(raw: &Value) -> WaTemplate {
    let body = js_string(raw.get("body"));
    let header = truthy(raw.get("header")).then(|| {
        let h = raw.get("header").unwrap_or(&Value::Null);
        let format = match h.get("format").filter(|v| !v.is_null()) {
            Some(v) => js_string(Some(v)).to_uppercase(),
            None => "TEXT".to_owned(),
        };
        TemplateHeader {
            format,
            text: h.get("text").cloned().unwrap_or(Value::Null),
        }
    });
    let buttons: Vec<TemplateButton> = raw
        .get("buttons")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|b| TemplateButton {
                    kind: js_string(b.get("type")),
                    text: js_string(b.get("text")),
                    url: b.get("url").cloned().unwrap_or(Value::Null),
                })
                .collect()
        })
        .unwrap_or_default();

    let mut slots = slots_from_text(&body);
    for (i, b) in buttons.iter().enumerate() {
        if let Value::String(url) = &b.url
            && b.kind.to_uppercase() == "URL"
            && !url.is_empty()
            && !find_vars(url).is_empty()
        {
            slots.push(TemplateSlot {
                key: "1".to_owned(),
                part: "button",
                button_index: Some(i),
                meaning: "custom",
                context: last_chars(&strip_vars(url), 40),
            });
        }
    }

    let format = header.as_ref().map(|h| h.format.as_str());
    let media_header = match format {
        Some("IMAGE") => Some("IMAGE"),
        Some("VIDEO") => Some("VIDEO"),
        Some("DOCUMENT") => Some("DOCUMENT"),
        _ => None,
    };
    let mut unsupported = None;
    // Qontak's direct schema only takes media headers; a TEXT header with a
    // variable has no place in the payload, so it is refused outright.
    if let Some(h) = &header
        && h.format == "TEXT"
        && truthy(Some(&h.text))
        && !find_vars(&js_string(Some(&h.text))).is_empty()
    {
        unsupported = Some("header_text_variable");
    }
    let language = js_string(raw.get("language"));
    if unsupported.is_none() && language != "en" && language != "id" {
        unsupported = Some("language");
    }

    WaTemplate {
        id: js_string(raw.get("id")),
        name: js_string(raw.get("name")),
        language: match raw.get("language").filter(|v| !v.is_null()) {
            Some(v) => js_string(Some(v)),
            None => "id".to_owned(),
        },
        category: js_string(raw.get("category")),
        body,
        header,
        footer: raw.get("footer").cloned().unwrap_or(Value::Null),
        buttons,
        slots,
        media_header,
        unsupported,
    }
}

/// `blast_resi_lion` → `Blast resi lion`.
///
/// # Arguments
///
/// * `name` - Template name.
///
/// # Returns
///
/// A readable name.
fn human_template_name(name: &str) -> String {
    let base = name.strip_suffix("_hsm_chat_expired").unwrap_or(name);
    let mut spaced = String::with_capacity(base.len());
    let mut in_run = false;
    for c in base.chars() {
        if c == '_' {
            if !in_run {
                spaced.push(' ');
            }
            in_run = true;
        } else {
            spaced.push(c);
            in_run = false;
        }
    }
    let s = spaced.trim();
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// Value key of a slot: `body:1`, `button:0`.
///
/// # Arguments
///
/// * `s` - The slot.
///
/// # Returns
///
/// The key.
fn slot_id(s: &TemplateSlot) -> String {
    if s.part == "button" {
        format!("button:{}", s.button_index.unwrap_or(0))
    } else {
        format!("body:{}", s.key)
    }
}

/// The trimmed value of a slot for one recipient.
///
/// # Arguments
///
/// * `vals` - Values per slot key.
/// * `s` - The slot.
///
/// # Returns
///
/// The value, or `""`.
fn slot_value(vals: &Map<String, Value>, s: &TemplateSlot) -> String {
    vals.get(&slot_id(s))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned()
}

/// Slots left empty for one recipient — such a recipient is not sent.
///
/// # Arguments
///
/// * `tpl` - The template.
/// * `vals` - Values per slot key.
///
/// # Returns
///
/// The empty slots.
fn missing_slots<'a>(tpl: &'a WaTemplate, vals: &Map<String, Value>) -> Vec<&'a TemplateSlot> {
    tpl.slots.iter().filter(|s| slot_value(vals, s).is_empty()).collect()
}

/// Column name sent as `value` of a body parameter (Qontak reports by it).
///
/// # Arguments
///
/// * `s` - The slot.
///
/// # Returns
///
/// `customer_name`, `resi`, `button_<i>` or `var_<n>`.
fn slot_column_name(s: &TemplateSlot) -> String {
    match s.meaning {
        "name" => "customer_name".to_owned(),
        "awb" => "resi".to_owned(),
        _ if s.part == "button" => format!("button_{}", s.button_index.unwrap_or(0)),
        _ => format!("var_{}", s.key),
    }
}

/// A header file for media templates.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Media {
    /// `https://` URL of the file.
    url: String,
    /// File name shown to the customer (may be empty).
    filename: String,
}

/// The `parameters` payload of `POST /broadcasts/whatsapp/direct` (`buildDirectParameters`).
///
/// # Arguments
///
/// * `tpl` - The template.
/// * `vals` - Values per slot key.
/// * `media` - Header file, for media templates.
///
/// # Returns
///
/// `{ body?, buttons?, header? }`.
fn build_direct_parameters(tpl: &WaTemplate, vals: &Map<String, Value>, media: Option<&Media>) -> Value {
    let mut params = Map::new();
    let body: Vec<Value> = tpl
        .slots
        .iter()
        .filter(|s| s.part == "body")
        .map(|s| json!({ "key": s.key, "value_text": slot_value(vals, s), "value": slot_column_name(s) }))
        .collect();
    if !body.is_empty() {
        params.insert("body".to_owned(), Value::Array(body));
    }
    let buttons: Vec<Value> = tpl
        .slots
        .iter()
        .filter(|s| s.part == "button")
        .map(|s| {
            json!({
                "index": s.button_index.unwrap_or(0).to_string(),
                "type": "url",
                "value": slot_value(vals, s),
            })
        })
        .collect();
    if !buttons.is_empty() {
        params.insert("buttons".to_owned(), Value::Array(buttons));
    }
    if let (Some(format), Some(media)) = (tpl.media_header, media.filter(|m| !m.url.is_empty())) {
        let filename = if media.filename.is_empty() {
            media
                .url
                .rsplit('/')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("file")
                .to_owned()
        } else {
            media.filename.clone()
        };
        params.insert(
            "header".to_owned(),
            json!({
                "format": format,
                "params": [{ "key": "url", "value": media.url }, { "key": "filename", "value": filename }],
            }),
        );
    }
    Value::Object(params)
}

/// Whether every recipient may go through the bulk path (no dynamic URL buttons).
///
/// # Arguments
///
/// * `params` - Direct parameters per recipient.
///
/// # Returns
///
/// `true` when no recipient has buttons.
fn bulk_eligible<'a>(mut params: impl Iterator<Item = &'a Value>) -> bool {
    params.all(|p| p.get("buttons").and_then(Value::as_array).is_none_or(Vec::is_empty))
}

// ───────────────────────────── phone numbers ─────────────────────────────

/// Why a phone number cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhoneProblem {
    /// Nothing usable.
    Empty,
    /// Too few digits.
    TooShort,
    /// Too many digits.
    TooLong,
    /// Not an Indonesian mobile number.
    NotMobile,
    /// Excel scientific notation: digits are lost.
    Scientific,
}

impl PhoneProblem {
    /// The Indonesian reason shown for a rejected recipient (`PHONE_PROBLEM_TEXT[..].id`).
    ///
    /// # Returns
    ///
    /// The text.
    fn text_id(self) -> &'static str {
        match self {
            Self::Empty => "nomor HP kosong",
            Self::TooShort => "nomor HP kurang digit",
            Self::TooLong => "nomor HP kelebihan digit",
            Self::NotMobile => "bukan nomor seluler (WhatsApp butuh 08xx)",
            Self::Scientific => {
                "nomor rusak oleh Excel (6.28E+12) — digitnya hilang; ubah kolom jadi Teks lalu ketik ulang"
            }
        }
    }
}

/// A normalised number and the automatic fixes made to it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PhoneOk {
    /// Digits only, with country code, no "+" (e.g. `6281234567890`).
    phone: String,
    /// Fix codes, in the order made (`junk`, `multiple`, `excel_decimal`, …).
    fixes: Vec<&'static str>,
}

/// Whether the text is Excel's scientific notation (`/^\+?\d+([.,]\d+)?e\+?\d+$/i`).
///
/// # Arguments
///
/// * `s` - Text without whitespace.
///
/// # Returns
///
/// `true` for e.g. `6.28123E+12`.
fn is_scientific(s: &str) -> bool {
    let s = s.strip_prefix('+').unwrap_or(s);
    let Some(e) = s.find(['e', 'E']) else {
        return false;
    };
    let (mantissa, exponent) = (&s[..e], &s[e + 1..]);
    let exponent = exponent.strip_prefix('+').unwrap_or(exponent);
    let digits = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit());
    let mantissa_ok = match mantissa.find(['.', ',']) {
        Some(p) => digits(&mantissa[..p]) && digits(&mantissa[p + 1..]),
        None => digits(mantissa),
    };
    mantissa_ok && digits(exponent)
}

/// Splits a cell holding several numbers (`/\s*(?:[/,;|\n]|\batau\b|\bor\b|\bdan\b|&)\s*/i`).
///
/// # Arguments
///
/// * `s` - Cell text.
///
/// # Returns
///
/// The parts, trimmed.
fn split_numbers(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let word = |c: Option<&char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_');
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if matches!(c, '/' | ',' | ';' | '|' | '\n' | '&') {
            parts.push(std::mem::take(&mut current));
            i += 1;
            continue;
        }
        let mut matched = 0;
        for w in ["atau", "or", "dan"] {
            let n = w.len();
            if i + n <= chars.len()
                && chars[i..i + n].iter().collect::<String>().to_lowercase() == w
                && !word(i.checked_sub(1).and_then(|p| chars.get(p)))
                && !word(chars.get(i + n))
            {
                matched = n;
                break;
            }
        }
        if matched > 0 {
            parts.push(std::mem::take(&mut current));
            i += matched;
            continue;
        }
        current.push(c);
        i += 1;
    }
    parts.push(current);
    parts.into_iter().map(|p| p.trim().to_owned()).collect()
}

/// Digits of a text (ASCII only).
///
/// # Arguments
///
/// * `s` - Text.
///
/// # Returns
///
/// The digits.
fn digits_of(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

/// Normalises a `WhatsApp` number to what Qontak wants (`normalizeWaPhone`).
///
/// Safe repairs of spreadsheet damage are made and recorded; numbers whose
/// digits are already lost (scientific notation) are refused — guessing them
/// would message somebody else.
///
/// # Arguments
///
/// * `raw` - The number as typed or imported.
///
/// # Returns
///
/// The normalised number with its fixes.
///
/// # Errors
///
/// The [`PhoneProblem`] when the number cannot be used.
fn normalize_wa_phone(raw: &str) -> Result<PhoneOk, PhoneProblem> {
    let mut fixes: Vec<&'static str> = Vec::new();
    let replaced: String = raw
        .chars()
        .map(|c| if INVISIBLE.contains(&c) { ' ' } else { c })
        .collect();
    let mut teks = replaced.trim().to_owned();
    if let Some(rest) = teks.strip_prefix('\'') {
        teks = rest.to_owned();
        fixes.push("junk");
    }
    if teks.is_empty() {
        return Err(PhoneProblem::Empty);
    }
    let compact: String = teks.chars().filter(|c| !c.is_whitespace()).collect();
    if is_scientific(&compact) {
        return Err(PhoneProblem::Scientific);
    }

    // Two numbers in one cell: the first one is used.
    let parts: Vec<String> = split_numbers(&teks)
        .into_iter()
        .filter(|p| digits_of(p).len() >= 6)
        .collect();
    if parts.len() > 1 {
        teks.clone_from(&parts[0]);
        fixes.push("multiple");
    }

    // 6281234567890.0 / 6281234567890,00 — the decimal tail of a number cell.
    let no_zeros = teks.trim_end_matches('0');
    if no_zeros.len() < teks.len()
        && let Some(prefix) = no_zeros.strip_suffix(['.', ','])
    {
        let body = prefix.strip_prefix('+').unwrap_or(prefix);
        if !body.is_empty()
            && body
                .chars()
                .all(|c| c.is_ascii_digit() || c.is_whitespace() || c == '-')
        {
            teks = prefix.to_owned();
            fixes.push("excel_decimal");
        }
    }

    if teks
        .chars()
        .any(|c| !(c.is_ascii_digit() || c.is_whitespace() || matches!(c, '+' | '(' | ')' | '.' | '-')))
        && !fixes.contains(&"junk")
    {
        fixes.push("junk");
    }
    let has_plus = teks.trim_start().starts_with('+');
    let mut d = digits_of(&teks);
    if d.is_empty() {
        return Err(PhoneProblem::Empty);
    }
    if d.starts_with("00") {
        d.drain(..2);
        fixes.push("intl_prefix");
    }

    // Foreign numbers written in full ("+" / "00"): kept, only E.164 length checked.
    if (has_plus || fixes.contains(&"intl_prefix")) && !d.starts_with("62") {
        if d.len() < 8 {
            return Err(PhoneProblem::TooShort);
        }
        if d.len() > 15 {
            return Err(PhoneProblem::TooLong);
        }
        return Ok(PhoneOk { phone: d, fixes });
    }

    // A known foreign code without "+": Indonesian numbers start with 0, 8 or 62.
    if !(d.starts_with('0') || d.starts_with('8') || d.starts_with("62")) {
        let mut codes = FOREIGN_CODES.to_vec();
        codes.sort_by_key(|k| std::cmp::Reverse(k.len()));
        if let Some(code) = codes.iter().find(|k| d.starts_with(**k))
            && d.len() >= code.len() + 7
            && d.len() <= 15
        {
            fixes.push("country_code");
            return Ok(PhoneOk { phone: d, fixes });
        }
    }

    if let Some(rest) = d.strip_prefix("620") {
        d = format!("62{rest}");
        fixes.push("double_zero");
    } else if let Some(rest) = d.strip_prefix('0') {
        d = format!("62{rest}");
    } else if d.starts_with('8') {
        d = format!("62{d}");
        fixes.push("missing_zero");
    }

    // WhatsApp is mobile only: 62 21… (a Jakarta landline) never arrives.
    if !d.starts_with("62") || d.as_bytes().get(2) != Some(&b'8') {
        return Err(PhoneProblem::NotMobile);
    }
    if d.len() < ID_MIN {
        return Err(PhoneProblem::TooShort);
    }
    if d.len() > ID_MAX {
        return Err(PhoneProblem::TooLong);
    }
    Ok(PhoneOk { phone: d, fixes })
}

// ───────────────────────────── caches & lists ─────────────────────────────

/// A list kept for a while (per process, as the Next.js instance cache).
type Cached<T> = Mutex<Option<(i64, T)>>;

/// Approved templates.
static TEMPLATES: Cached<Vec<WaTemplate>> = Mutex::new(None);

/// Active `WhatsApp` channels.
static CHANNELS: Cached<Vec<Value>> = Mutex::new(None);

/// Whether the bulk path (contact lists) is open for these credentials.
static BULK: Cached<bool> = Mutex::new(None);

/// A cached value still within its time to live.
///
/// # Arguments
///
/// * `cache` - The cache.
/// * `ttl_ms` - Time to live.
///
/// # Returns
///
/// A copy of the value, or `None`.
fn cached<T: Clone>(cache: &Cached<T>, ttl_ms: i64) -> Option<T> {
    let guard = cache.lock().ok()?;
    guard
        .as_ref()
        .filter(|(at, _)| now_ms() - at < ttl_ms)
        .map(|(_, v)| v.clone())
}

/// Stores a value in a cache.
///
/// # Arguments
///
/// * `cache` - The cache.
/// * `value` - What to keep.
fn store<T>(cache: &Cached<T>, value: T) {
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((now_ms(), value));
    }
}

/// Approved templates (cached five minutes).
///
/// # Arguments
///
/// * `force` - Skip the cache (`?refresh=1`).
///
/// # Returns
///
/// The templates.
///
/// # Errors
///
/// [`QontakError`] from the listing.
async fn list_templates(force: bool) -> Result<Vec<WaTemplate>, QontakError> {
    if !force && let Some(list) = cached(&TEMPLATES, LIST_TTL_MS) {
        return Ok(list);
    }
    let res = qontak_get("/templates/whatsapp", &[("limit", "100")]).await?;
    let list: Vec<WaTemplate> = res
        .get("data")
        .and_then(Value::as_array)
        .map(|data| {
            data.iter()
                .filter(|t| t.get("status").and_then(Value::as_str) == Some("APPROVED"))
                .map(to_wa_template)
                .collect()
        })
        .unwrap_or_default();
    store(&TEMPLATES, list.clone());
    Ok(list)
}

/// Active `WhatsApp` channels, `{ id, phone, name }` each (cached five minutes).
///
/// # Returns
///
/// The channels.
///
/// # Errors
///
/// [`QontakError`] from the listing.
async fn list_channels() -> Result<Vec<Value>, QontakError> {
    if let Some(list) = cached(&CHANNELS, LIST_TTL_MS) {
        return Ok(list);
    }
    let res = qontak_get("/integrations", &[("target_channel", "wa"), ("limit", "20")]).await?;
    let pick = |c: &Value, path: &str| c.pointer(path).filter(|v| !v.is_null()).cloned();
    let list: Vec<Value> = res
        .get("data")
        .and_then(Value::as_array)
        .map(|data| {
            data.iter()
                .filter(|c| truthy(c.get("is_active")))
                .map(|c| {
                    json!({
                        "id": js_string(c.get("id")),
                        "phone": pick(c, "/settings/phone_number").unwrap_or(Value::Null),
                        "name": pick(c, "/settings/account_name")
                            .or_else(|| pick(c, "/settings/name"))
                            .unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    store(&CHANNELS, list.clone());
    Ok(list)
}

/// Whether the bulk path is open (cached ten minutes). A missing scope
/// (`MAG-008`) is remembered as "closed"; other failures are not remembered.
///
/// # Returns
///
/// `true` when contact lists can be used.
async fn bulk_available() -> bool {
    if let Some(bulk) = cached(&BULK, BULK_TTL_MS) {
        return bulk;
    }
    let bulk = match qontak_get("/contacts/contact_lists", &[("limit", "1")]).await {
        Ok(_) => true,
        Err(e) if e.code == "scope_missing" => false,
        Err(_) => return false,
    };
    store(&BULK, bulk);
    bulk
}

// ───────────────────────────── campaign creation ─────────────────────────────

/// One recipient as sent by the screen.
#[derive(Debug, Clone, PartialEq)]
struct RecipientInput {
    /// Phone as typed (at most 40 characters).
    phone: String,
    /// Name (trimmed, at most 120 characters).
    name: String,
    /// Tracking number (upper case, at most 60 characters), or `""`.
    awb: String,
    /// Values per slot key (`body:1`, `button:0`) plus the `meta:order` marker.
    vals: Map<String, Value>,
}

/// A validated create request (`parseCreateInput`).
#[derive(Debug, Clone, PartialEq)]
struct CreateInput {
    /// `receipt` or `upload`.
    source: String,
    /// Template id or name.
    template_id: String,
    /// Campaign name given by the user, if any.
    name: Option<String>,
    /// Header file for media templates.
    media: Option<Media>,
    /// Recipients.
    recipients: Vec<RecipientInput>,
}

/// Validates the create request body.
///
/// # Arguments
///
/// * `body` - Parsed JSON (`Null` when it did not parse).
///
/// # Returns
///
/// The input, or `None` (`invalid_input`).
fn parse_create_input(body: &Value) -> Option<CreateInput> {
    let b = body.as_object()?;
    let source = b
        .get("source")
        .and_then(Value::as_str)
        .filter(|s| *s == "receipt" || *s == "upload")?;
    let template_id = b.get("templateId").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let list = b.get("recipients")?.as_array()?;
    let mut recipients = Vec::with_capacity(list.len());
    for r in list {
        if !matches!(r, Value::Object(_) | Value::Array(_)) {
            return None;
        }
        let mut vals = Map::new();
        if let Some(Value::Object(raw)) = r.get("vals") {
            for (k, v) in raw {
                if is_slot_key(k) {
                    vals.insert(k.clone(), Value::String(take_chars(&js_string(Some(v)), 1000)));
                } else if k == "meta:order"
                    && let Some(kind) = v.as_str().filter(|s| *s == "wa" || *s == "shopify")
                {
                    // Tracking-blast marker (Shopify order or WA order); not a template slot.
                    vals.insert(k.clone(), Value::String(kind.to_owned()));
                }
            }
        }
        let awb = if truthy(r.get("awb")) {
            take_chars(&js_string(r.get("awb")).trim().to_uppercase(), 60)
        } else {
            String::new()
        };
        recipients.push(RecipientInput {
            phone: take_chars(&js_string(r.get("phone")), 40),
            name: take_chars(js_string(r.get("name")).trim(), 120),
            awb,
            vals,
        });
    }
    let media = b.get("media").filter(|m| m.is_object()).and_then(|m| {
        let url = m
            .get("url")
            .and_then(Value::as_str)
            .filter(|u| u.starts_with("https://"))?;
        Some(Media {
            url: take_chars(url, 1000),
            filename: take_chars(&js_string(m.get("filename")), 200),
        })
    });
    Some(CreateInput {
        source: source.to_owned(),
        template_id: template_id.to_owned(),
        name: b.get("name").and_then(Value::as_str).map(|n| take_chars(n.trim(), 120)),
        media,
        recipients,
    })
}

/// Whether a key names a template slot (`/^(body|button):\d+$/`).
///
/// # Arguments
///
/// * `k` - Key.
///
/// # Returns
///
/// `true` for `body:1`, `button:0`, …
fn is_slot_key(k: &str) -> bool {
    k.strip_prefix("body:")
        .or_else(|| k.strip_prefix("button:"))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Recipients checked against the template: rows to store and rows refused.
#[derive(Debug, Clone, PartialEq)]
struct Checked {
    /// `{ phone, name, awb, vals, params }` per accepted recipient, in order.
    rows: Vec<Value>,
    /// `{ index, name, phone, reason }` per refused recipient.
    rejected: Vec<Value>,
}

/// Checks each recipient: phone, empty variables, duplicates in the list.
///
/// # Arguments
///
/// * `tpl` - The template.
/// * `input` - The request.
///
/// # Returns
///
/// Accepted rows (with their Qontak parameters) and refused ones with the reason.
fn check_recipients(tpl: &WaTemplate, input: &CreateInput) -> Checked {
    let mut rows = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    for (index, r) in input.recipients.iter().enumerate() {
        let refuse = |reason: String| json!({ "index": index, "name": r.name, "phone": r.phone, "reason": reason });
        let phone = match normalize_wa_phone(&r.phone) {
            Ok(p) => p.phone,
            Err(problem) => {
                rejected.push(refuse(problem.text_id().to_owned()));
                continue;
            }
        };
        let empty = missing_slots(tpl, &r.vals);
        if !empty.is_empty() {
            let list: Vec<String> = empty
                .iter()
                .map(|s| {
                    if s.context.is_empty() {
                        format!("{{{{{}}}}}", s.key)
                    } else {
                        s.context.clone()
                    }
                })
                .collect();
            rejected.push(refuse(format!("variabel kosong: {}", list.join(", "))));
            continue;
        }
        if !seen.insert(format!("{phone}|{}", r.awb)) {
            rejected.push(refuse("duplikat di daftar ini".to_owned()));
            continue;
        }
        rows.push(json!({
            "phone": phone,
            "name": r.name,
            "awb": r.awb,
            "vals": r.vals,
            "params": build_direct_parameters(tpl, &r.vals, input.media.as_ref()),
        }));
    }
    Checked { rows, rejected }
}

/// Today in WITA as `Intl.DateTimeFormat("id-ID", { day: "numeric", month: "long", year: "numeric" })`.
///
/// # Arguments
///
/// * `ms` - The instant.
///
/// # Returns
///
/// E.g. `14 Desember 2026`.
fn wita_long_date(ms: i64) -> String {
    let date = iso_date(ms + 8 * 3_600_000);
    let mut parts = date.split('-');
    let (y, m, d) = (parts.next(), parts.next(), parts.next());
    let month = m
        .and_then(|m| m.parse::<usize>().ok())
        .and_then(|m| MONTHS_ID.get(m.wrapping_sub(1)))
        .copied()
        .unwrap_or_default();
    let day = d.and_then(|d| d.parse::<u32>().ok()).unwrap_or_default();
    format!("{day} {month} {}", y.unwrap_or_default())
}

// ───────────────────────────── route helpers ─────────────────────────────

/// The shared guard of every Blast `WhatsApp` route: 401, 403 (`receipt.view`),
/// then 503 `qontak_not_configured`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// Who is calling.
///
/// # Errors
///
/// The response to send instead.
async fn wa_guard(state: &AppState, caller: &Caller) -> Result<Who, Response> {
    let who = guard(state, caller, "receipt.view").await?;
    if !qontak_configured() {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "qontak_not_configured"));
    }
    Ok(who)
}

/// Runs an operation and answers with its status and body.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `op` - Operation name.
/// * `args` - Its arguments.
///
/// # Returns
///
/// The response.
async fn pass(state: &AppState, caller: &Caller, op: &str, args: &Value) -> Response {
    match run(state, caller, op, args).await {
        Ok((status, body)) => reply(status, body),
        Err(failure) => fail(failure),
    }
}

/// Tracking numbers of a receipt campaign attached to WA orders in the
/// omnichannel (`attachCampaignToOmni`). Never fails the blast.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (reads the campaign under their rights).
/// * `id` - Campaign id.
/// * `by` - Who started it, for the omnichannel's log.
///
/// # Returns
///
/// `null` (nothing to attach), `{ ok: true, results }` or `{ ok: false, error }`.
async fn attach_campaign_to_omni(state: &AppState, caller: &Caller, id: &str, by: &str) -> Value {
    if !omni_configured() {
        return json!({ "ok": false, "error": "omni_not_configured" });
    }
    let data = match run(state, caller, "wa.omni_items", &json!({ "id": id })).await {
        Ok((status, body)) if status.is_success() => body,
        _ => Value::Null,
    };
    let items = omni_items(&data);
    if items.is_empty() {
        return Value::Null;
    }
    match push_manual_tracking(&items, by).await {
        Ok(r) => json!({ "ok": true, "results": r.get("results").cloned().unwrap_or(Value::Null) }),
        Err(e) => {
            tracing::error!("[wa-blast] resi WA ke omnichannel gagal (kampanye {id}): {e}");
            json!({ "ok": false, "error": e })
        }
    }
}

/// Omnichannel items of a campaign's tracking rows (`campaignOmniItems`).
///
/// Rows marked `meta:order = shopify` are skipped (their tracking went to
/// Shopify through fulfilment); rows without a known courier are skipped.
///
/// # Arguments
///
/// * `data` - `{ templateName, rows: [{ phone, name, awb, kind }] }` from `wa.omni_items`.
///
/// # Returns
///
/// `{ ref, awb, courier, phone, name }` per row.
fn omni_items(data: &Value) -> Vec<Value> {
    let template = data.get("templateName").and_then(Value::as_str).unwrap_or_default();
    data.get("rows")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter(|r| r.get("kind").and_then(Value::as_str) != Some("shopify"))
                .filter_map(|r| {
                    let awb = js_string(r.get("awb"));
                    let courier = courier_of(&awb, template)?;
                    let name = js_string(r.get("name"));
                    Some(json!({
                        "ref": take_chars(&name, 40),
                        "awb": awb,
                        "courier": courier,
                        // Stored as digits with country code; "+" keeps foreign numbers readable.
                        "phone": format!("+{}", js_string(r.get("phone"))),
                        "name": name,
                    }))
                })
                .collect()
        })
        .unwrap_or_default()
}

// ───────────────────────────── routes ─────────────────────────────

/// `GET /api/wa-blast/templates[?refresh=1]`: approved templates with their
/// slots, the active channel, and whether the bulk path is open.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - `refresh=1` skips the template cache.
///
/// # Returns
///
/// `{ templates, channel, bulk }`, or a guard / Qontak error.
async fn templates_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    let force = query.get("refresh").is_some_and(|v| v == "1");
    let (templates, channels, bulk) = tokio::join!(list_templates(force), list_channels(), bulk_available());
    match (templates, channels) {
        (Ok(templates), Ok(channels)) => reply(
            StatusCode::OK,
            json!({
                "templates": templates,
                "channel": channels.into_iter().next().unwrap_or(Value::Null),
                "bulk": bulk,
            }),
        ),
        (Err(e), _) | (_, Err(e)) => qontak_failure(&e),
    }
}

/// `GET /api/wa-blast/campaigns`: campaign history with counts per status.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `{ campaigns }`.
async fn list_route(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    pass(&state, &caller, "wa.campaigns", &json!({})).await
}

/// `POST /api/wa-blast/campaigns`: creates a DRAFT campaign — nothing is sent yet.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ source, templateId, name?, media?, recipients }`.
///
/// # Returns
///
/// `{ id, queued, skipped, rejected }`; 400 with a create error code; a Qontak error.
async fn create_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let Some(input) = parse_create_input(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    if input.recipients.len() > MAX_RECIPIENTS {
        return error(StatusCode::BAD_REQUEST, "too_many_recipients");
    }
    let templates = match list_templates(false).await {
        Ok(t) => t,
        Err(e) => return qontak_failure(&e),
    };
    let Some(tpl) = templates
        .into_iter()
        .find(|t| t.id == input.template_id || t.name == input.template_id)
    else {
        return error(StatusCode::BAD_REQUEST, "template_not_found");
    };
    if tpl.unsupported.is_some() {
        return error(StatusCode::BAD_REQUEST, "template_unsupported");
    }
    if tpl.media_header.is_some() && input.media.as_ref().is_none_or(|m| m.url.is_empty()) {
        return error(StatusCode::BAD_REQUEST, "media_required");
    }
    let channel = match list_channels().await {
        Ok(list) => list.into_iter().next(),
        Err(e) => return qontak_failure(&e),
    };
    let Some(channel) = channel else {
        return error(StatusCode::BAD_REQUEST, "no_channel");
    };

    let checked = check_recipients(&tpl, &input);
    if checked.rows.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_valid_recipients");
    }
    // Bulk = one contact list + one broadcast; direct only without the
    // contact-list scope or for templates with URL buttons.
    let eligible = bulk_eligible(checked.rows.iter().filter_map(|r| r.get("params")));
    let engine = if eligible && bulk_available().await {
        "bulk"
    } else {
        "direct"
    };
    let name = input
        .name
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("{} — {}", human_template_name(&tpl.name), wita_long_date(now_ms())));

    let args = json!({
        "name": name,
        "source": input.source,
        "templateId": tpl.id,
        "templateName": tpl.name,
        "language": tpl.language,
        "channelId": js_string(channel.get("id")),
        "channelPhone": channel.get("phone").cloned().unwrap_or(Value::Null),
        "templateBody": tpl.body,
        "engine": engine,
        "rows": checked.rows,
    });
    match run(&state, &caller, "wa.create", &args).await {
        Ok((status, mut created)) if status.is_success() => {
            if let Some(fields) = created.as_object_mut() {
                fields.insert("rejected".to_owned(), Value::Array(checked.rejected));
            }
            reply(StatusCode::OK, created)
        }
        Ok((status, body)) => reply(status, body),
        Err(failure) => fail(failure),
    }
}

/// `GET /api/wa-blast/campaigns/{id}[?full=1]`: campaign detail. With `full=1`
/// every recipient (preview before sending); otherwise counts, recent
/// activity, problems, the bulk wait and messages awaiting a report.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `id` - Campaign id.
/// * `query` - `full=1` for all recipients.
///
/// # Returns
///
/// The detail, or 404 `not_found`.
async fn detail_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    let full = if query.get("full").is_some_and(|v| v == "1") {
        "1"
    } else {
        ""
    };
    pass(&state, &caller, "wa.campaign", &json!({ "id": id, "full": full })).await
}

/// `DELETE /api/wa-blast/campaigns/{id}`: a draft is deleted; a running
/// campaign skips the rest of its queue.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `id` - Campaign id.
///
/// # Returns
///
/// `{ ok, deleted? }`, 404 `not_found` or 409 `not_running`.
async fn cancel_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    pass(&state, &caller, "wa.cancel", &json!({ "id": id })).await
}

/// `POST /api/wa-blast/campaigns/{id}/retry`: a person re-queues what may be
/// sent again (failed, unknown, refused by `WhatsApp`, never confirmed).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `id` - Campaign id.
/// * `body` - Optional `{ ids }` to retry only some recipients.
///
/// # Returns
///
/// `{ ok, requeued }`, 404 `not_found` or 409 `not_running`.
async fn retry_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    if let Err(denied) = wa_guard(&state, &caller).await {
        return denied;
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let only: Option<Vec<Value>> = body.get("ids").and_then(Value::as_array).map(|ids| {
        ids.iter()
            .filter(|x| x.is_string())
            .take(MAX_RETRY_IDS)
            .cloned()
            .collect()
    });
    if only.as_ref().is_some_and(Vec::is_empty) {
        return reply(StatusCode::OK, json!({ "ok": true, "requeued": 0 }));
    }
    let mut args = json!({ "id": id });
    if let (Some(ids), Some(fields)) = (only, args.as_object_mut()) {
        fields.insert("ids".to_owned(), Value::Array(ids));
    }
    match run(&state, &caller, "wa.retry", &args).await {
        Ok((status, body)) => {
            let requeued = body.get("requeued").and_then(Value::as_u64).unwrap_or(0);
            if status.is_success() && requeued > 0 {
                crate::modules::platform::kick_wa_blast(&state);
            }
            reply(status, body)
        }
        Err(failure) => fail(failure),
    }
}

/// `POST /api/wa-blast/campaigns/{id}/send`: confirms sending (idempotent),
/// then attaches the WA orders' tracking numbers in the omnichannel.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `id` - Campaign id.
///
/// # Returns
///
/// `{ ok, queued, omni }`, `{ ok, already }` or 404 `not_found`.
async fn send_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let who = match wa_guard(&state, &caller).await {
        Ok(who) => who,
        Err(denied) => return denied,
    };
    let started = match run(&state, &caller, "wa.start", &json!({ "id": id })).await {
        Ok((status, body)) if status.is_success() => body,
        Ok((status, body)) => return reply(status, body),
        Err(failure) => return fail(failure),
    };
    if started.get("already").is_some() {
        return reply(StatusCode::OK, started);
    }
    let queued = started.get("queued").cloned().unwrap_or_else(|| json!(0));
    if queued.as_u64().unwrap_or(0) > 0 {
        // Sending starts now, not at the next worker minute (`after(() => runDrain())`).
        crate::modules::platform::kick_wa_blast(&state);
    }

    let by = [who.name.as_str(), who.email.as_str()]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or("Receipt Sales")
        .to_owned();
    let omni = attach_campaign_to_omni(&state, &caller, &id, &by).await;
    let failed = omni.get("ok") == Some(&Value::Bool(false))
        && omni.get("error").and_then(Value::as_str) != Some("omni_not_configured");
    if failed {
        // The omnichannel may be briefly unreachable: retried in the background.
        let (state, caller, id) = (state.clone(), caller.clone(), id.clone());
        tokio::spawn(async move {
            for wait in OMNI_RETRY_WAITS {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                let again = attach_campaign_to_omni(&state, &caller, &id, &by).await;
                if again.is_null() || again.get("ok") == Some(&Value::Bool(true)) {
                    return;
                }
            }
        });
    }
    reply(StatusCode::OK, json!({ "ok": true, "queued": queued, "omni": omni }))
}

/// The Blast `WhatsApp` routes.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/wa-blast/templates", get(templates_route))
        .route(
            "/api/wa-blast/campaigns",
            get(list_route)
                .post(create_route)
                .layer(DefaultBodyLimit::max(CREATE_BODY_LIMIT)),
        )
        .route("/api/wa-blast/campaigns/{id}", get(detail_route).delete(cancel_route))
        .route("/api/wa-blast/campaigns/{id}/retry", post(retry_route))
        .route("/api/wa-blast/campaigns/{id}/send", post(send_route))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The HMAC header matches the Next.js `signRequest` for a fixed date and secret.
    #[test]
    fn signature_matches_next() {
        let header = sign_request(
            "get",
            "/qontak/chat/v1/templates/whatsapp?limit=100",
            "client",
            "s3cr3t",
            "Mon, 14 Dec 2026 03:04:05 GMT",
        );
        assert_eq!(
            header,
            r#"hmac username="client", algorithm="hmac-sha256", headers="date request-line", signature="My+CvImYuq4ybi3McDlXhlsSXMvDmCprRZrKp0i2pmw=""#
        );
    }

    /// Query strings are encoded as `URLSearchParams` does; empty values are left out.
    #[test]
    fn query_encoding() {
        assert_eq!(
            encode_query(&[("target_channel", "wa"), ("limit", "20")]),
            "target_channel=wa&limit=20"
        );
        assert_eq!(
            encode_query(&[("a", "x y"), ("b", "é/&*-._~!"), ("c", "")]),
            "a=x+y&b=%C3%A9%2F%26*-._%7E%21"
        );
        assert_eq!(encode_query(&[]), "");
    }

    /// Phone numbers normalise exactly as `normalizeWaPhone` (expected values from the Next.js code).
    #[test]
    fn phone_normalisation() {
        let ok = |raw: &str, phone: &str, fixes: &[&'static str]| {
            assert_eq!(
                normalize_wa_phone(raw),
                Ok(PhoneOk {
                    phone: phone.to_owned(),
                    fixes: fixes.to_vec()
                }),
                "{raw}"
            );
        };
        let bad = |raw: &str, problem: PhoneProblem| assert_eq!(normalize_wa_phone(raw), Err(problem), "{raw}");
        bad("", PhoneProblem::Empty);
        ok("'081234567890", "6281234567890", &["junk"]);
        bad("6.28123E+12", PhoneProblem::Scientific);
        ok("0812-3456-7890 / 0813 9999 8888", "6281234567890", &["multiple"]);
        ok("6281234567890.0", "6281234567890", &["excel_decimal"]);
        ok("+62 0812 3456 7890", "6281234567890", &["double_zero"]);
        ok("0062812345678", "62812345678", &["intl_prefix"]);
        ok("812345678", "62812345678", &["missing_zero"]);
        ok("6586271943", "6586271943", &["country_code"]);
        ok("+6586271943", "6586271943", &[]);
        bad("021-555-1234", PhoneProblem::NotMobile);
        bad("0812", PhoneProblem::TooShort);
        bad("62812345678901234", PhoneProblem::TooLong);
        ok("nomor: 0812 3456 7890", "6281234567890", &["junk"]);
        ok("0812345678 atau 0813456789", "62812345678", &["multiple"]);
        ok("+1 (415) 555-0100", "14155550100", &[]);
        ok("60123456789", "60123456789", &["country_code"]);
        ok("620812345678", "62812345678", &["double_zero"]);
        ok("08123456789 dan", "628123456789", &["junk"]);
        ok("\u{200b}0812 3456 7890\u{a0}", "6281234567890", &[]);
    }

    /// Variable meanings are guessed from the words before them.
    #[test]
    fn meanings() {
        assert_eq!(guess_meaning("Halo Kak "), "name");
        assert_eq!(guess_meaning("No. resi: "), "awb");
        assert_eq!(guess_meaning("*Hey **"), "name");
        assert_eq!(guess_meaning("No pengiriman #"), "awb");
        assert_eq!(guess_meaning("nomor resi -"), "awb");
        assert_eq!(guess_meaning("Total "), "custom");
        assert_eq!(guess_meaning("chi"), "name");
    }

    /// A raw Qontak template becomes the same JSON as `toWaTemplate`.
    #[test]
    fn template_model() {
        let raw = json!({
            "id": 7, "name": "blast_resi_lion", "language": "id", "category": "UTILITY",
            "body": "Halo Kak {{2}},\nNo. resi: {{ 1 }} ok {{2}} {{{3}}}",
            "header": { "format": "image" },
            "buttons": [{ "type": "url", "text": "Lacak", "url": "https://x.id/t/{{1}}" }],
            "status": "APPROVED",
        });
        let tpl = to_wa_template(&raw);
        let expected: Value = serde_json::from_str(
            r#"{"id":"7","name":"blast_resi_lion","language":"id","category":"UTILITY","body":"Halo Kak {{2}},\nNo. resi: {{ 1 }} ok {{2}} {{{3}}}","header":{"format":"IMAGE","text":null},"footer":null,"buttons":[{"type":"url","text":"Lacak","url":"https://x.id/t/{{1}}"}],"slots":[{"key":"1","part":"body","meaning":"awb","context":"No. resi:"},{"key":"2","part":"body","meaning":"name","context":"Halo Kak"},{"key":"3","part":"body","meaning":"custom","context":"No. resi: {{ 1 }} ok {{2}} {"},{"key":"1","part":"button","buttonIndex":0,"meaning":"custom","context":"https://x.id/t/"}],"mediaHeader":"IMAGE","unsupported":null}"#,
        )
        .unwrap_or_default();
        assert_eq!(serde_json::to_value(&tpl).unwrap_or_default(), expected);

        let vals = json!({ "body:1": " JX1 ", "body:2": "Ani", "button:0": "abc" });
        let vals = vals.as_object().cloned().unwrap_or_default();
        let media = Media {
            url: "https://cdn/x/a.png".to_owned(),
            filename: String::new(),
        };
        let params = build_direct_parameters(&tpl, &vals, Some(&media));
        let expected: Value = serde_json::from_str(
            r#"{"body":[{"key":"1","value_text":"JX1","value":"resi"},{"key":"2","value_text":"Ani","value":"customer_name"},{"key":"3","value_text":"","value":"var_3"}],"buttons":[{"index":"0","type":"url","value":"abc"}],"header":{"format":"IMAGE","params":[{"key":"url","value":"https://cdn/x/a.png"},{"key":"filename","value":"a.png"}]}}"#,
        )
        .unwrap_or_default();
        assert_eq!(params, expected);
        assert!(!bulk_eligible(std::iter::once(&params)));
        assert!(bulk_eligible([json!({ "body": [] })].iter()));

        let only_one = json!({ "body:1": "x" }).as_object().cloned().unwrap_or_default();
        let missing: Vec<String> = missing_slots(&tpl, &only_one).iter().map(|s| slot_id(s)).collect();
        assert_eq!(missing, ["body:2", "body:3", "button:0"]);

        let text_var = to_wa_template(&json!({
            "name": "x", "language": "fr", "body": "Hi", "header": { "format": "TEXT", "text": "Hi {{1}}" },
        }));
        assert_eq!(text_var.unsupported, Some("header_text_variable"));
        assert_eq!(text_var.language, "fr");
        assert_eq!(
            to_wa_template(&json!({ "language": "fr" })).unsupported,
            Some("language")
        );
        assert_eq!(
            human_template_name("blast__resi_lion_hsm_chat_expired"),
            "Blast resi lion"
        );
    }

    /// Create input is validated and recipients are checked as in Next.js.
    #[test]
    fn create_validation() {
        assert!(parse_create_input(&Value::Null).is_none());
        assert!(parse_create_input(&json!({ "source": "x", "templateId": "t", "recipients": [] })).is_none());
        assert!(parse_create_input(&json!({ "source": "upload", "templateId": "", "recipients": [] })).is_none());
        assert!(parse_create_input(&json!({ "source": "upload", "templateId": "t", "recipients": [1] })).is_none());
        let input = parse_create_input(&json!({
            "source": "receipt", "templateId": "t", "name": "  ",
            "media": { "url": "http://insecure" },
            "recipients": [
                { "phone": "081234567890", "name": " Ani ", "awb": " jx1 ", "vals": { "body:1": "JX1", "body:2": "Ani", "meta:order": "wa", "x": "y" } },
                { "phone": "081234567890", "name": "Ani", "awb": "JX1", "vals": { "body:1": "JX1", "body:2": "Ani" } },
                { "phone": "0812", "name": "Budi", "vals": {} },
                { "phone": "081299998888", "name": "Cici", "vals": { "body:1": "JX2" } },
            ],
        }))
        .unwrap_or_else(|| unreachable!());
        assert_eq!(input.name.as_deref(), Some(""));
        assert!(input.media.is_none());
        assert_eq!(input.recipients[0].awb, "JX1");
        assert_eq!(input.recipients[0].name, "Ani");
        assert_eq!(input.recipients[0].vals.len(), 3);

        let tpl = to_wa_template(&json!({
            "id": "t", "name": "blast_resi_jnt", "language": "id", "body": "Halo {{2}}, resi: {{1}}",
        }));
        let checked = check_recipients(&tpl, &input);
        assert_eq!(checked.rows.len(), 1);
        assert_eq!(checked.rows[0]["phone"], "6281234567890");
        let reasons: Vec<&str> = checked.rejected.iter().filter_map(|r| r["reason"].as_str()).collect();
        assert_eq!(
            reasons,
            [
                "duplikat di daftar ini",
                "nomor HP kurang digit",
                "variabel kosong: Halo"
            ]
        );
        assert_eq!(checked.rejected[2]["index"], 3);
    }

    /// Qontak failures map to the Next.js codes and statuses.
    #[test]
    fn error_mapping() {
        let e = classify(429, &json!({ "error": "rate_limit_reset: 132" }));
        assert_eq!((e.code, e.message.as_str()), ("rate_limited", "rate_limit_reset: 132"));
        assert_eq!(failure_body(&e).0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(failure_body(&e).1["error"], "qontak_rate_limited");
        let e = classify(401, &json!({ "message": "MAG-008 scope" }));
        assert_eq!(e.code, "scope_missing");
        assert_eq!(failure_body(&e).1["error"], "qontak_scope_missing");
        assert_eq!(failure_body(&e).0, StatusCode::BAD_GATEWAY);
        assert_eq!(classify(403, &Value::Null).code, "unauthorized");
        assert_eq!(classify(403, &Value::Null).message, "HTTP 403");
        assert_eq!(
            classify(422, &json!({ "error": { "messages": ["a", "b"] } })).message,
            "a; b"
        );
        assert_eq!(classify(404, &json!("nope")).code, "invalid");
        assert_eq!(
            classify(500, &json!({ "errors": [{ "message": "x" }, "y"] })).message,
            "x; y"
        );
        assert_eq!(classify(500, &json!({})).code, "upstream");
        let network = QontakError {
            status: 0,
            code: "network",
            message: "timeout".to_owned(),
        };
        assert_eq!(
            failure_body(&network).1,
            json!({ "error": "qontak_failed", "detail": "timeout" })
        );
    }

    /// Omnichannel items skip Shopify orders and unknown couriers and prefix "+".
    #[test]
    fn omni_item_building() {
        let items = omni_items(&json!({
            "templateName": "blast_resi_lion",
            "rows": [
                { "phone": "6281", "name": "Ani", "awb": "JX1234567890", "kind": "wa" },
                { "phone": "6282", "name": "Budi", "awb": "11LP1234567890", "kind": "shopify" },
                { "phone": "6583", "name": "Cici", "awb": "XYZ", "kind": null },
            ],
        }));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["courier"], "jnt");
        assert_eq!(items[0]["phone"], "+6281");
        assert_eq!(items[1]["courier"], "lion");
        assert!(omni_items(&Value::Null).is_empty());
    }

    /// The default campaign name uses the WITA date in Indonesian.
    #[test]
    fn wita_date_name() {
        // 2026-01-04 17:00 UTC is already 5 January in WITA.
        assert_eq!(wita_long_date(1_767_546_000_000), "5 Januari 2026");
        assert_eq!(wita_long_date(1_797_206_400_000), "14 Desember 2026");
    }
}
