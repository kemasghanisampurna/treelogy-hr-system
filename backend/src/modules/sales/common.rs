//! What the four sales screens share: the permission guard, environment
//! settings, one HTTP client, the Shopify Admin GraphQL call and the date
//! arithmetic the Next.js code did with `Date`.

use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{http::StatusCode, response::Response};
use serde_json::{Value, json};

use crate::{
    compat::{error, fail, reply, run},
    routes::Caller,
    state::AppState,
};

/// Admin API version used by every Shopify call of this module (as in the Next.js app).
pub const SHOPIFY_API_VERSION: &str = "2026-07";

/// One day in milliseconds.
pub const DAY_MS: i64 = 86_400_000;

/// An environment variable, read at call time; empty counts as missing.
///
/// # Arguments
///
/// * `key` - Variable name (the same names as the Next.js app).
///
/// # Returns
///
/// The trimmed value, or `None`.
pub fn env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// The HTTP client for every outside service of this module.
///
/// # Returns
///
/// A shared, connection-pooled client (each request sets its own timeout).
pub fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_default()
    })
}

/// The signed-in caller, once a guard has let them through.
#[derive(Debug, Clone)]
pub struct Who {
    /// Display name, as `getSessionUser().name` of the Next.js app.
    pub name: String,
    /// E-mail address.
    pub email: String,
}

/// The Next.js guard: 401 without a session, 403 without the permission.
///
/// Runs `sales.guard` as the caller, so the permission is decided by the
/// database (`has_perm`, super admins included) exactly as for every other
/// operation.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `perm` - Permission the route requires.
///
/// # Returns
///
/// Who the caller is.
///
/// # Errors
///
/// The response to send instead: `unauthorized` (401) or `forbidden` (403).
pub async fn guard(state: &AppState, caller: &Caller, perm: &str) -> Result<Who, Response> {
    if caller.0.is_none() {
        return Err(error(StatusCode::UNAUTHORIZED, "unauthorized"));
    }
    match run(state, caller, "sales.guard", &json!({ "perm": perm })).await {
        Ok((status, body)) if status.is_success() => Ok(Who {
            name: text(&body, "name"),
            email: text(&body, "email"),
        }),
        Ok((status, body)) => Err(reply(status, body)),
        Err(failure) => Err(fail(failure)),
    }
}

/// A string field of a JSON object, or `""`.
///
/// # Arguments
///
/// * `value` - The object.
/// * `key` - Field name.
///
/// # Returns
///
/// The string (numbers are rendered), or an empty string.
pub fn text(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// Why a Shopify Admin GraphQL call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GqlError {
    /// `STORE_NAME` or the token variable is missing.
    NotConfigured,
    /// The token may not read or write this (`ACCESS_DENIED`).
    Forbidden(Option<String>),
    /// Network failure, timeout, or any other error; the messages if Shopify gave some.
    Failed(Option<String>),
}

/// Whether the shop's Admin API token is configured (`STORE_NAME` + `ADMIN_API_KEY`).
///
/// # Returns
///
/// `true` when Shopify can be called.
pub fn shopify_configured() -> bool {
    env("STORE_NAME").is_some() && env("ADMIN_API_KEY").is_some()
}

/// The `errors` array of a GraphQL answer, when it has one.
///
/// # Arguments
///
/// * `json` - The answer.
///
/// # Returns
///
/// The errors (empty when there are none).
fn gql_errors(json: &Value) -> Vec<Value> {
    json.get("errors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// One Shopify Admin GraphQL call, with Shopify's throttling handled.
///
/// `THROTTLED` (or HTTP 429) is not a failure but "wait": the same request is
/// sent again after 1.5 s, 3 s, … up to `attempts` times, as the Next.js code did.
///
/// # Arguments
///
/// * `token_env` - Environment variable with the access token (`ADMIN_API_KEY`, …).
/// * `query` - The GraphQL document.
/// * `variables` - Its variables, if any.
/// * `attempts` - How many times a throttled request is sent.
/// * `timeout` - Limit for one request.
///
/// # Returns
///
/// The `data` member of the answer.
///
/// # Errors
///
/// [`GqlError`]: not configured, access denied, or anything else.
pub async fn shopify_gql(
    token_env: &str,
    query: &str,
    variables: Option<&Value>,
    attempts: u32,
    timeout: Duration,
) -> Result<Value, GqlError> {
    let (Some(store), Some(token)) = (env("STORE_NAME"), env(token_env)) else {
        return Err(GqlError::NotConfigured);
    };
    let url = format!("https://{store}/admin/api/{SHOPIFY_API_VERSION}/graphql.json");
    let body = match variables {
        Some(v) => json!({ "query": query, "variables": v }),
        None => json!({ "query": query }),
    };
    let mut answer = Value::Null;
    for attempt in 0..attempts.max(1) {
        let response = http()
            .post(&url)
            .header("X-Shopify-Access-Token", &token)
            .timeout(timeout)
            .json(&body)
            .send()
            .await
            .map_err(|_| GqlError::Failed(None))?;
        let status = response.status();
        answer = response.json::<Value>().await.unwrap_or(Value::Null);
        let throttled = status.as_u16() == 429
            || gql_errors(&answer)
                .iter()
                .any(|e| e.pointer("/extensions/code").and_then(Value::as_str) == Some("THROTTLED"));
        if !throttled {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1500 * u64::from(attempt + 1))).await;
    }
    let errors = gql_errors(&answer);
    if answer.is_null() || answer.get("errors").is_some() {
        let messages: Vec<&str> = errors
            .iter()
            .filter_map(|e| e.get("message").and_then(Value::as_str))
            .filter(|m| !m.is_empty())
            .collect();
        let detail = (!messages.is_empty()).then(|| messages.join("; "));
        let denied = errors.iter().any(|e| {
            e.pointer("/extensions/code").and_then(Value::as_str) == Some("ACCESS_DENIED")
                || e.get("message")
                    .and_then(Value::as_str)
                    .is_some_and(|m| m.to_lowercase().contains("access denied"))
        });
        return Err(if denied {
            GqlError::Forbidden(detail)
        } else {
            GqlError::Failed(detail)
        });
    }
    Ok(answer.get("data").cloned().unwrap_or(Value::Null))
}

/// Milliseconds since the Unix epoch, now.
///
/// # Returns
///
/// The current time.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Days since 1970-01-01 of a civil date (proleptic Gregorian).
///
/// # Arguments
///
/// * `y` - Year.
/// * `m` - Month, 1–12.
/// * `d` - Day, 1–31.
///
/// # Returns
///
/// The day number.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Civil date of a day number (inverse of [`days_from_civil`]).
///
/// # Arguments
///
/// * `z` - Days since 1970-01-01.
///
/// # Returns
///
/// `(year, month, day)`.
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Parses the fixed-width digits `s[from..to]`.
///
/// # Arguments
///
/// * `s` - Text.
/// * `from` - Start byte.
/// * `to` - End byte.
///
/// # Returns
///
/// The number, or `None` when the slice is not all ASCII digits.
fn digits_at(s: &str, from: usize, to: usize) -> Option<i64> {
    let part = s.get(from..to)?;
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// Parses an ISO 8601 date or date-time as JavaScript's `Date` does.
///
/// Accepts `YYYY-MM-DD` (UTC midnight) and `YYYY-MM-DDTHH:MM[:SS[.fff]]` with
/// `Z` or `±HH:MM` (no zone means UTC here; every caller passes Shopify or
/// database stamps, which carry one).
///
/// # Arguments
///
/// * `s` - The text.
///
/// # Returns
///
/// Milliseconds since the epoch, or `None` (JavaScript's `NaN`).
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (y, m, d) = (digits_at(s, 0, 4)?, digits_at(s, 5, 7)?, digits_at(s, 8, 10)?);
    if s.get(4..5) != Some("-") || s.get(7..8) != Some("-") || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut ms = days_from_civil(y, m, d) * DAY_MS;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some(ms);
    }
    let rest = rest.strip_prefix('T').or_else(|| rest.strip_prefix(' '))?;
    let (hh, mm) = (digits_at(rest, 0, 2)?, digits_at(rest, 3, 5)?);
    if rest.get(2..3) != Some(":") || hh > 24 || mm > 59 {
        return None;
    }
    ms += (hh * 60 + mm) * 60_000;
    let mut tail = &rest[5..];
    if let Some(secs) = tail.strip_prefix(':') {
        let ss = digits_at(secs, 0, 2)?;
        ms += ss * 1000;
        tail = &secs[2..];
        if let Some(frac) = tail.strip_prefix('.') {
            let len = frac.bytes().take_while(u8::is_ascii_digit).count();
            let digits = &frac[..len];
            let millis: String = digits.chars().chain("000".chars()).take(3).collect();
            ms += millis.parse::<i64>().ok()?;
            tail = &frac[len..];
        }
    }
    match tail {
        "" | "Z" | "z" => Some(ms),
        zone => {
            let sign = match zone.get(0..1)? {
                "+" => 1,
                "-" => -1,
                _ => return None,
            };
            let zh = digits_at(zone, 1, 3)?;
            let zm = if zone.len() == 6 {
                digits_at(zone, 4, 6)?
            } else {
                digits_at(zone, 3, 5).unwrap_or(0)
            };
            Some(ms - sign * (zh * 60 + zm) * 60_000)
        }
    }
}

/// `YYYY-MM-DD` of an instant (UTC), as `toISOString().slice(0, 10)`.
///
/// # Arguments
///
/// * `ms` - Milliseconds since the epoch.
///
/// # Returns
///
/// The date.
pub fn iso_date(ms: i64) -> String {
    let (y, m, d) = civil_from_days(ms.div_euclid(DAY_MS));
    format!("{y:04}-{m:02}-{d:02}")
}

/// `toISOString()` of an instant.
///
/// # Arguments
///
/// * `ms` - Milliseconds since the epoch.
///
/// # Returns
///
/// `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn iso_datetime(ms: i64) -> String {
    let rem = ms.rem_euclid(DAY_MS);
    format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z",
        iso_date(ms),
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}

/// `toUTCString()` of an instant (RFC 7231 date, for signed requests).
///
/// # Arguments
///
/// * `ms` - Milliseconds since the epoch.
///
/// # Returns
///
/// E.g. `Mon, 14 Dec 2026 03:04:05 GMT`.
pub fn http_date(ms: i64) -> String {
    const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let day = ms.div_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(day);
    let rem = ms.rem_euclid(DAY_MS) / 1000;
    let weekday = DAYS[usize::try_from(day.rem_euclid(7)).unwrap_or(0)];
    let month = MONTHS[usize::try_from(m - 1).unwrap_or(0)];
    format!(
        "{weekday}, {d:02} {month} {y:04} {:02}:{:02}:{:02} GMT",
        rem / 3600,
        rem / 60 % 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Dates and times read and write as JavaScript's `Date` does.
    #[test]
    fn dates_round_trip() {
        assert_eq!(parse_iso_ms("1970-01-01"), Some(0));
        assert_eq!(parse_iso_ms("2026-12-14"), Some(1_797_206_400_000));
        assert_eq!(iso_date(1_797_206_400_000), "2026-12-14");
        assert_eq!(
            parse_iso_ms("2026-12-14T03:04:05Z"),
            Some(1_797_206_400_000 + 11_045_000)
        );
        assert_eq!(
            parse_iso_ms("2026-12-14T11:04:05+08:00"),
            Some(1_797_206_400_000 + 11_045_000)
        );
        assert_eq!(
            parse_iso_ms("2026-12-14T03:04:05.5Z"),
            Some(1_797_206_400_000 + 11_045_500)
        );
        assert_eq!(iso_datetime(1_797_206_400_000 + 11_045_500), "2026-12-14T03:04:05.500Z");
        assert_eq!(parse_iso_ms("08/09/2026"), None);
        assert_eq!(parse_iso_ms("2026-13-01"), None);
        assert_eq!(
            parse_iso_ms("2024-02-29T00:00:00Z").map(iso_date),
            Some("2024-02-29".to_owned())
        );
        assert_eq!(
            http_date(1_797_206_400_000 + 11_045_000),
            "Mon, 14 Dec 2026 03:04:05 GMT"
        );
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
    }
}
