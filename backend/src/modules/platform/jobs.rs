//! Scheduled jobs, replacing the Vercel and `pg_cron` triggers of `/api/cron/*`.
//!
//! ```text
//! every minute      wa-blast-worker     Blast WhatsApp queue (50 s per run)
//! every 5 minutes   clock-reminders     push ~15 min before work starts / at work end
//! 01:00 UTC daily   contract-reminders  probation/PKWT ending: bell, push, e-mail
//! 19:00 UTC daily   cleanup-storage     selfies > 90 days, receipt-temp files > 1 hour
//! 23:00 UTC daily   holiday-greetings   H-1 holiday e-mail (07:00 WITA)
//! ```
//!
//! The scheduler runs only when `JOBS_ENABLED=true` (off until the cutover, so
//! the Next.js crons and these never both run). Each job is a system call to a
//! `hris.job_*` SECURITY DEFINER function (migration 0107, granted to
//! `hris_app` only). A job never overlaps itself in this process, and every
//! job claims its work in the database (`clock_reminders`,
//! `contract_reminders`, `holiday_greeting_log`, the `WhatsApp` lease), so even
//! two API instances send nothing twice. Session advisory locks are not used:
//! the database is reached through the transaction pooler, where a session
//! lock would land on a random server connection.

use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use std::collections::HashMap;

use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::get,
};
use serde_json::{Value, json};

use crate::{
    compat::{error, reply},
    state::AppState,
};

use super::{
    holiday_copy::{days_from_civil, holiday_copy, holiday_html, holiday_text},
    mail,
    push::{self, Sub},
    wa,
};

// ---- Time helpers ------------------------------------------------------------------

/// Milliseconds since 1970 (UTC).
///
/// # Returns
///
/// The current time.
pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// The civil date of a day number (inverse of [`days_from_civil`]).
///
/// # Arguments
///
/// * `days` - Days since 1970-01-01.
///
/// # Returns
///
/// Year, month (1-12) and day (1-31).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 {
            yoe + era * 400 + 1
        } else {
            yoe + era * 400
        },
        month,
        day,
    )
}

/// Date and time parts of a moment in UTC.
///
/// # Arguments
///
/// * `ms` - Milliseconds since 1970.
///
/// # Returns
///
/// Year, month, day, hour, minute, second, millisecond and weekday (0 = Sunday).
fn parts(ms: i64) -> (i64, i64, i64, i64, i64, i64, i64, i64) {
    let days = ms.div_euclid(86_400_000);
    let rest = ms.rem_euclid(86_400_000);
    let (y, mo, d) = civil_from_days(days);
    (
        y,
        mo,
        d,
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000,
        (days + 4).rem_euclid(7),
    )
}

/// `Date.prototype.toISOString()`.
///
/// # Arguments
///
/// * `ms` - Milliseconds since 1970.
///
/// # Returns
///
/// `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub(super) fn iso(ms: i64) -> String {
    let (y, mo, d, h, mi, s, milli, _) = parts(ms);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{milli:03}Z")
}

/// The RFC 7231 date of `Date.prototype.toUTCString()`.
///
/// # Arguments
///
/// * `secs` - Seconds since 1970.
///
/// # Returns
///
/// E.g. `Thu, 01 Jan 1970 00:00:00 GMT`.
pub(super) fn http_date(secs: i64) -> String {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let (y, mo, d, h, mi, s, _, wd) = parts(secs * 1000);
    let day = usize::try_from(wd)
        .ok()
        .and_then(|i| DAYS.get(i))
        .copied()
        .unwrap_or_default();
    let month = usize::try_from(mo - 1)
        .ok()
        .and_then(|i| MONTHS.get(i))
        .copied()
        .unwrap_or_default();
    format!("{day}, {d:02} {month} {y:04} {h:02}:{mi:02}:{s:02} GMT")
}

/// "14 Des, 12.30" in WITA (`toLocaleString("id-ID", …)` of the bulk list names).
///
/// # Arguments
///
/// * `ms` - Milliseconds since 1970.
///
/// # Returns
///
/// The short local stamp.
pub(super) fn wita_short(ms: i64) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des",
    ];
    let (_, mo, d, h, mi, _, _, _) = parts(ms + 8 * 3_600_000);
    let month = usize::try_from(mo - 1)
        .ok()
        .and_then(|i| MONTHS.get(i))
        .copied()
        .unwrap_or_default();
    format!("{d} {month}, {h:02}.{mi:02}")
}

/// Parses an ISO 8601 time as `PostgreSQL` and `JavaScript` write it.
///
/// # Arguments
///
/// * `text` - E.g. `2026-12-14T04:21:03.058527+00:00` or `…Z`.
///
/// # Returns
///
/// Milliseconds since 1970, or `None` when it is not such a time.
pub(super) fn parse_iso(text: &str) -> Option<i64> {
    let text = text.trim();
    let (date, rest) = text.split_at_checked(10)?;
    let mut fields = date.split('-').map(str::parse::<i64>);
    let (year, month, day) = (fields.next()?.ok()?, fields.next()?.ok()?, fields.next()?.ok()?);
    let rest = rest.strip_prefix(['T', ' '])?;
    let zone_at = rest.find(['Z', '+', '-']).unwrap_or(rest.len());
    let (time, zone) = rest.split_at(zone_at);
    let mut t = time.split(':');
    let h = t.next()?.parse::<i64>().ok()?;
    let mi = t.next()?.parse::<i64>().ok()?;
    let sec_text = t.next().unwrap_or("0");
    let (whole, frac) = sec_text.split_once('.').unwrap_or((sec_text, ""));
    let s = whole.parse::<i64>().ok()?;
    let milli = format!("{frac:0<3}").get(..3)?.parse::<i64>().ok()?;
    let offset_min = match zone.chars().next() {
        None | Some('Z') => 0,
        Some(sign) => {
            let digits: String = zone[1..].chars().filter(char::is_ascii_digit).collect();
            let hours = digits.get(..2)?.parse::<i64>().ok()?;
            let minutes = digits.get(2..4).map_or(Some(0), |m| m.parse::<i64>().ok())?;
            let total = hours * 60 + minutes;
            if sign == '-' { -total } else { total }
        }
    };
    let days = days_from_civil(year, month, day);
    Some(((days * 24 + h) * 60 + mi - offset_min) * 60_000 + s * 1000 + milli)
}

// ---- Scheduler ------------------------------------------------------------------------

/// A job that may not overlap itself in this process: the scheduler, the
/// `/api/cron/*` addresses and the "send now" kick share one flag per job.
#[derive(Clone, Copy)]
struct Gate(&'static AtomicBool);

/// Held while a job runs; lets the next run in when dropped (also on a panic).
struct Pass(&'static AtomicBool);

impl Drop for Pass {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl Gate {
    /// Enters the gate unless the job is already running.
    ///
    /// # Returns
    ///
    /// The pass to hold while running, or `None` when busy.
    fn enter(self) -> Option<Pass> {
        (!self.0.swap(true, Ordering::AcqRel)).then_some(Pass(self.0))
    }

    /// Runs `work` in the background unless the previous run is still going.
    ///
    /// # Arguments
    ///
    /// * `name` - Job name, for the log.
    /// * `work` - The job.
    fn spawn<F>(self, name: &'static str, work: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let Some(pass) = self.enter() else {
            tracing::info!(job = name, "previous run still going; skipped");
            return;
        };
        tokio::spawn(async move {
            work.await;
            drop(pass);
        });
    }
}

/// Running flag of the `WhatsApp` queue worker.
static WA_RUNNING: AtomicBool = AtomicBool::new(false);
/// Running flag of clock-reminders.
static CLOCK_RUNNING: AtomicBool = AtomicBool::new(false);
/// Running flag of contract-reminders.
static CONTRACT_RUNNING: AtomicBool = AtomicBool::new(false);
/// Running flag of cleanup-storage.
static CLEANUP_RUNNING: AtomicBool = AtomicBool::new(false);
/// Running flag of holiday-greetings.
static HOLIDAY_RUNNING: AtomicBool = AtomicBool::new(false);

/// Gate of the `WhatsApp` queue worker.
const WA_GATE: Gate = Gate(&WA_RUNNING);
/// Gate of clock-reminders.
const CLOCK_GATE: Gate = Gate(&CLOCK_RUNNING);
/// Gate of contract-reminders.
const CONTRACT_GATE: Gate = Gate(&CONTRACT_RUNNING);
/// Gate of cleanup-storage.
const CLEANUP_GATE: Gate = Gate(&CLEANUP_RUNNING);
/// Gate of holiday-greetings.
const HOLIDAY_GATE: Gate = Gate(&HOLIDAY_RUNNING);

/// One run of the `WhatsApp` queue worker, logged when it did something.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// The worker's summary.
async fn wa_drain(state: &AppState) -> Value {
    let result = wa::run_drain(state, 50_000).await;
    if result.get("sent").and_then(Value::as_u64).unwrap_or(0) > 0 || result.get("error").is_some() {
        tracing::info!(job = "wa-blast-worker", %result);
    }
    result
}

/// Starts draining the `WhatsApp` queue now, in the background (the Next.js
/// send and retry routes did `after(() => runDrain(50_000))`). Skipped while a
/// drain is running here, and without Qontak credentials: a drain without them
/// would stop the campaign as "access lost". The database lease keeps this
/// from overlapping a worker of the Next.js app.
///
/// # Arguments
///
/// * `state` - Shared application state.
pub(super) fn kick_wa(state: &AppState) {
    if mail::env("CLIENT_ID_QONTAK").is_none() || mail::env("CLIENT_SECRET_QONTAK").is_none() {
        return;
    }
    let s = state.clone();
    WA_GATE.spawn("wa-blast-worker", async move {
        wa_drain(&s).await;
    });
}

/// Runs the scheduler forever: wakes at every minute and starts the jobs due.
///
/// # Arguments
///
/// * `state` - Shared application state.
pub(super) async fn run_scheduler(state: AppState) {
    tracing::info!("scheduled jobs enabled");
    loop {
        // Sleep to the start of the next minute.
        let wait = 60_000 - now_ms().rem_euclid(60_000);
        tokio::time::sleep(Duration::from_millis(u64::try_from(wait).unwrap_or(60_000) + 50)).await;
        let (_, _, _, hour, minute, _, _, _) = parts(now_ms());

        let s = state.clone();
        WA_GATE.spawn("wa-blast-worker", async move {
            wa_drain(&s).await;
        });
        if minute % 5 == 0 {
            let s = state.clone();
            CLOCK_GATE.spawn("clock-reminders", async move {
                log("clock-reminders", clock_reminders(&s).await);
            });
        }
        if hour == 1 && minute == 0 {
            let s = state.clone();
            CONTRACT_GATE.spawn("contract-reminders", async move {
                log("contract-reminders", contract_reminders(&s).await);
            });
        }
        if hour == 19 && minute == 0 {
            let s = state.clone();
            CLEANUP_GATE.spawn("cleanup-storage", async move {
                log("cleanup-storage", cleanup_storage(&s).await);
            });
        }
        if hour == 23 && minute == 0 {
            let s = state.clone();
            HOLIDAY_GATE.spawn("holiday-greetings", async move {
                log("holiday-greetings", holiday_greetings(&s, None, false).await);
            });
        }
    }
}

/// Logs a job's outcome.
///
/// # Arguments
///
/// * `job` - Job name.
/// * `result` - Its summary or error.
fn log(job: &'static str, result: Result<Value, String>) {
    match result {
        Ok(summary) => tracing::info!(job, %summary, "job done"),
        Err(error) => tracing::error!(job, %error, "job failed"),
    }
}

/// One `hris.job_*` system call.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `sql` - The statement.
/// * `args` - Its argument.
///
/// # Returns
///
/// The JSON reply.
///
/// # Errors
///
/// The database error, as text.
async fn call(state: &AppState, sql: &'static str, args: &Value) -> Result<Value, String> {
    let raw = state.db.system(sql, args).await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&raw).map_err(|e| e.to_string())
}

// ---- clock-reminders ---------------------------------------------------------------------

/// Clock-in reminders (title, body), as `CLOCK_IN_MSGS`.
const CLOCK_IN: [(&str, &str); 4] = [
    (
        "Bentar lagi jadwal masuk! ⏰",
        "15 menit lagi nih — siap-siap clock-in ya 😎",
    ),
    (
        "Pagi, manusia produktif! 🌱",
        "Sebentar lagi waktunya masuk. Jangan lupa clock-in ya ☕✨",
    ),
    ("Psst… 👀", "Jadwal masuk hampir tiba. Clock-in dulu biar gaji aman 💸"),
    (
        "Siap berangkat? 🚀",
        "15 menit lagi jam masuk. Yuk absen biar nggak jadi karyawan siluman 🥷",
    ),
];

/// Clock-out reminders (title, body), as `CLOCK_OUT_MSGS`.
const CLOCK_OUT: [(&str, &str); 4] = [
    (
        "Waktunya pulang! 🏠",
        "Jam pulang sudah tiba — jangan lupa clock-out ya 🛋️😴",
    ),
    (
        "Kerja bagus hari ini! 🎉",
        "Sudah waktunya clock-out. Rebahan menanti~ 👋",
    ),
    (
        "Hayoo sudah jam pulang 🌇",
        "Clock-out dulu yuk, kerja kerasmu hari ini keren 💪✨",
    ),
    (
        "Tok tok! Jam pulang 🔔",
        "Jangan lupa clock-out biar nggak dikira nginep di kantor 👻",
    ),
];

/// Picks one message at random.
///
/// # Arguments
///
/// * `messages` - The choices.
///
/// # Returns
///
/// One of them.
fn pick(messages: &[(&'static str, &'static str); 4]) -> (&'static str, &'static str) {
    let mut byte = [0_u8; 1];
    let _ = push::random(&mut byte);
    messages[usize::from(byte[0]) % messages.len()]
}

/// clock-reminders: a push ~15 minutes before an employee's work starts (not
/// clocked in yet) and at work end (clocked in, not out), skipping off-days and
/// public holidays. `hris.job_clock_reminders` picks and claims the employees.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// `{ ok, nowMin, inCandidates, outCandidates, sentIn, sentOut }` as Next.js answered.
///
/// # Errors
///
/// The database error.
async fn clock_reminders(state: &AppState) -> Result<Value, String> {
    let mut run = call(state, "select hris.job_clock_reminders()::text", &json!({})).await?;
    if run.get("skipped").is_some() {
        return Ok(run);
    }
    let mut totals = [0_u32; 2];
    for (index, (kind, messages)) in [("in", &CLOCK_IN), ("out", &CLOCK_OUT)].into_iter().enumerate() {
        let targets = run.get(kind).and_then(Value::as_array).cloned().unwrap_or_default();
        for target in targets {
            let subs: Vec<Sub> =
                serde_json::from_value(target.get("subs").cloned().unwrap_or_default()).unwrap_or_default();
            let (title, body) = pick(messages);
            let payload = push::Payload {
                title: title.to_owned(),
                body: Some(body.to_owned()),
                url: Some("/attendance".to_owned()),
                tag: Some(format!("clock-{kind}")),
                // A stale reminder is worse than none: two hours at most.
                ttl: 2 * 3600,
            };
            let employee = target.get("employeeId").and_then(Value::as_str);
            let (sent, _) = push::send(state, employee, subs, &payload).await;
            totals[index] += sent;
        }
    }
    if let Some(fields) = run.as_object_mut() {
        fields.remove("in");
        fields.remove("out");
        fields.insert("sentIn".to_owned(), json!(totals[0]));
        fields.insert("sentOut".to_owned(), json!(totals[1]));
    }
    Ok(run)
}

// ---- contract-reminders ------------------------------------------------------------------

/// contract-reminders: probation and PKWT contracts ending in 60/30/14/7/1
/// days. The function claims each (contract, milestone) once and writes the
/// bell notifications (pushed through the outbox); the e-mails are sent here.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// `{ ok, today, contracts, processed, emailSent, emailFailed }`.
///
/// # Errors
///
/// The database error.
async fn contract_reminders(state: &AppState) -> Result<Value, String> {
    let mut run = call(state, "select hris.job_contract_reminders()::text", &json!({})).await?;
    let emails = run
        .as_object_mut()
        .and_then(|f| f.remove("emails"))
        .and_then(|e| e.as_array().cloned())
        .unwrap_or_default();
    let (mut sent, mut failed) = (0_u32, 0_u32);
    if mail::configured() {
        let origin = mail::app_origin(&state.config.public_url);
        for email in emails {
            let text = |k: &str| email.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
            let (heading, message) = (text("heading"), text("message"));
            let cta_url = format!("{origin}/employees");
            let cta = email
                .get("cta")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                .then_some(("Buka data karyawan", cta_url.as_str()));
            let html = mail::branded(&heading, Some("Pengingat kontrak"), &message, cta);
            match mail::send(&text("to"), &text("subject"), html, message.clone()).await {
                Ok(()) => sent += 1,
                Err(_) => failed += 1,
            }
        }
        if failed > 0 {
            tracing::error!(
                failed,
                total = sent + failed,
                "[cron/contract-reminders] emails failed to send"
            );
        }
    }
    if let Some(fields) = run.as_object_mut() {
        fields.insert("emailSent".to_owned(), json!(sent));
        fields.insert("emailFailed".to_owned(), json!(failed));
    }
    Ok(run)
}

// ---- cleanup-storage -----------------------------------------------------------------------

/// Removes objects from a bucket through the Storage API.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `key` - The service-role key.
/// * `bucket` - Bucket id.
/// * `names` - Object paths.
///
/// # Errors
///
/// The Storage API's answer.
async fn remove(state: &AppState, key: &str, bucket: &str, names: &[String]) -> Result<(), String> {
    let response = reqwest::Client::new()
        .delete(format!("{}/storage/v1/object/{bucket}", state.config.supabase_url))
        .header("apikey", key)
        .bearer_auth(key)
        .timeout(Duration::from_secs(60))
        .json(&json!({ "prefixes": names }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!(
            "{}: {}",
            response.status(),
            response.text().await.unwrap_or_default()
        ))
    }
}

/// Lists objects of a bucket older than a given age.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `bucket` - Bucket id.
/// * `older_than` - Age in seconds.
/// * `limit` - At most this many.
///
/// # Returns
///
/// The object paths.
///
/// # Errors
///
/// The database error.
async fn expired(state: &AppState, bucket: &str, older_than: i64, limit: usize) -> Result<Vec<String>, String> {
    let args = json!({ "bucket": bucket, "olderThanSeconds": older_than, "limit": limit });
    let res = call(state, "select hris.job_storage_expired($1)::text", &args).await?;
    Ok(res
        .get("names")
        .and_then(Value::as_array)
        .map(|n| n.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default())
}

/// cleanup-storage: attendance selfies older than 90 days (up to 4 × 500 per
/// run), then Receipt Sales scratch files older than one hour.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// `{ ok, bucket, retentionDays, deleted, receiptTempDeleted }`.
///
/// # Errors
///
/// `unavailable` without the service-role key; list or remove failures.
async fn cleanup_storage(state: &AppState) -> Result<Value, String> {
    const BATCH: usize = 500;
    let key = state
        .config
        .service_role_key
        .clone()
        .ok_or_else(|| "unavailable".to_owned())?;
    let mut deleted = 0;
    for _ in 0..4 {
        let names = expired(state, "attendance-selfies", 90 * 86_400, BATCH)
            .await
            .map_err(|e| format!("list_failed: {e}"))?;
        if names.is_empty() {
            break;
        }
        remove(state, &key, "attendance-selfies", &names)
            .await
            .map_err(|e| format!("remove_failed after {deleted}: {e}"))?;
        deleted += names.len();
        if names.len() < BATCH {
            break;
        }
    }
    // Scratch files live seconds; this only catches requests that died halfway.
    let names = expired(state, "receipt-temp", 3600, BATCH).await.unwrap_or_default();
    let temp = if !names.is_empty() && remove(state, &key, "receipt-temp", &names).await.is_ok() {
        names.len()
    } else {
        0
    };
    Ok(
        json!({ "ok": true, "bucket": "attendance-selfies", "retentionDays": 90, "deleted": deleted, "receiptTempDeleted": temp }),
    )
}

// ---- holiday-greetings -------------------------------------------------------------------------

/// holiday-greetings: the H-1 e-mail to everyone who is off tomorrow. Each
/// greeting is claimed before it is sent and given back if sending fails.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `date` - `?date=YYYY-MM-DD`: test another day (default tomorrow, WITA).
/// * `dry` - `?dry=1`: list recipients and subject, send and log nothing.
///
/// # Returns
///
/// `{ ok, target, dry, holidays, summary }`.
///
/// # Errors
///
/// `not_configured` without SMTP when there is a holiday; database errors.
async fn holiday_greetings(state: &AppState, date: Option<&str>, dry: bool) -> Result<Value, String> {
    let args = date.map_or_else(|| json!({}), |d| json!({ "date": d }));
    let run = call(state, "select hris.job_holiday_targets($1)::text", &args).await?;
    let holidays = run
        .get("holidays")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let target = run.get("target").cloned().unwrap_or_default();
    if holidays.is_empty() {
        return Ok(json!({ "ok": true, "target": target, "holidays": 0, "sent": 0 }));
    }
    if !dry && !mail::configured() {
        return Err("not_configured: SMTP belum diisi".to_owned());
    }
    let mut summary = Vec::new();
    for h in &holidays {
        let text = |k: &str| h.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
        let copy = holiday_copy(
            &text("name"),
            &text("date"),
            &text("type"),
            h.get("religion").and_then(Value::as_str),
        );
        if dry {
            let to: Vec<String> = h
                .get("targets")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(|e| {
                            let f = |k: &str| e.get(k).and_then(Value::as_str).unwrap_or_default();
                            format!("{} <{}>", f("name"), f("email"))
                        })
                        .collect()
                })
                .unwrap_or_default();
            summary.push(json!({
                "holiday": text("name"), "audience": h.get("audience"), "sent": 0, "skipped": h.get("skipped"),
                "failed": [], "preview": { "subject": copy.subject, "to": to },
            }));
            continue;
        }
        let (mut sent, mut failed) = (0_u32, Vec::new());
        for emp in h.get("targets").and_then(Value::as_array).cloned().unwrap_or_default() {
            let field = |k: &str| emp.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
            let claim = json!({ "holidayId": text("id"), "employeeId": field("id") });
            let claimed = call(state, "select hris.job_holiday_claim($1)::text", &claim).await?;
            if claimed.get("claimed").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let (name, email) = (field("name"), field("email"));
            match mail::send(
                &email,
                &copy.subject,
                holiday_html(&copy, &name),
                holiday_text(&copy, &name),
            )
            .await
            {
                Ok(()) => sent += 1,
                Err(error) => {
                    // Only a delivered greeting stays logged.
                    let mut release = claim.clone();
                    if let Some(fields) = release.as_object_mut() {
                        fields.insert("release".to_owned(), json!(true));
                    }
                    call(state, "select hris.job_holiday_claim($1)::text", &release).await?;
                    failed.push(json!({ "email": email, "error": error.chars().take(120).collect::<String>() }));
                }
            }
        }
        summary.push(json!({
            "holiday": text("name"), "audience": h.get("audience"), "sent": sent, "skipped": h.get("skipped"), "failed": failed,
        }));
    }
    Ok(json!({ "ok": true, "target": target, "dry": dry, "holidays": holidays.len(), "summary": summary }))
}

// ---- /api/cron/* --------------------------------------------------------------------------------

/// The scheduled jobs at their Next.js addresses, so `pg_cron` or a person can
/// start one by hand (with `JOBS_ENABLED=false` too, as on Vercel).
///
/// # Returns
///
/// The router.
pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/cron/{job}", get(cron_route).post(cron_route))
}

/// Whether the request carries the job's secret: `Bearer $CRON_SECRET`, or
/// for the jobs `pg_cron` starts, the token stored in `cron_secrets`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `headers` - Request headers.
/// * `stored` - The `cron_secrets` name accepted too, if any.
///
/// # Returns
///
/// `true` when authorized.
async fn cron_authorized(state: &AppState, headers: &HeaderMap, stored: Option<&str>) -> bool {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let Some(token) = auth.strip_prefix("Bearer ").filter(|t| !t.is_empty()) else {
        return false;
    };
    if mail::env("CRON_SECRET").is_some_and(|secret| same(secret.as_bytes(), token.as_bytes())) {
        return true;
    }
    let Some(name) = stored else { return false };
    call(
        state,
        "select hris.job_cron_check($1)::text",
        &json!({ "name": name, "token": token }),
    )
    .await
    .is_ok_and(|r| r.get("ok") == Some(&Value::Bool(true)))
}

/// Compares two secrets in time independent of where they differ.
///
/// # Arguments
///
/// * `a` - One.
/// * `b` - The other.
///
/// # Returns
///
/// Whether they are equal.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0_u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Answers a job's outcome as the Next.js route did.
///
/// # Arguments
///
/// * `result` - The summary, or `"code: detail"` / a database error.
///
/// # Returns
///
/// 200 with the summary; 503 for `unavailable` / `not_configured`; else 500.
fn cron_reply(result: Result<Value, String>) -> Response {
    match result {
        Ok(summary) => reply(StatusCode::OK, summary),
        Err(failure) => {
            let (code, detail) = failure.split_once(": ").unwrap_or((failure.as_str(), ""));
            let code = code.split_whitespace().next().unwrap_or_default();
            let (status, code) = match code {
                "unavailable" | "not_configured" => (StatusCode::SERVICE_UNAVAILABLE, code),
                "list_failed" | "remove_failed" => (StatusCode::INTERNAL_SERVER_ERROR, code),
                _ => (StatusCode::INTERNAL_SERVER_ERROR, "job_failed"),
            };
            let detail = if detail.is_empty() { failure.as_str() } else { detail };
            reply(status, json!({ "error": code, "detail": detail }))
        }
    }
}

/// `GET|POST /api/cron/{job}`: runs one scheduled job now and answers its summary.
///
/// `clock-reminders`, `holiday-greetings` and `wa-blast-worker` also accept
/// their `cron_secrets` token (what `pg_cron` sends); `cleanup-storage` and
/// `contract-reminders` only `CRON_SECRET`. `holiday-greetings` takes
/// `?dry=1` and `?date=YYYY-MM-DD`. A job already running here answers
/// `{ ok, busy }` instead of starting twice.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `job` - Job name.
/// * `query` - Query parameters.
/// * `headers` - Request headers.
///
/// # Returns
///
/// The job's summary, 401 `unauthorized` or 404 `not_found`.
async fn cron_route(
    State(state): State<AppState>,
    Path(job): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let (gate, stored) = match job.as_str() {
        "wa-blast-worker" => (WA_GATE, Some("wa-blast-worker")),
        "clock-reminders" => (CLOCK_GATE, Some("clock-reminders")),
        "holiday-greetings" => (HOLIDAY_GATE, Some("holiday-greetings")),
        "contract-reminders" => (CONTRACT_GATE, None),
        "cleanup-storage" => (CLEANUP_GATE, None),
        _ => return error(StatusCode::NOT_FOUND, "not_found"),
    };
    if !cron_authorized(&state, &headers, stored).await {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Some(pass) = gate.enter() else {
        return reply(StatusCode::OK, json!({ "ok": true, "busy": true }));
    };
    let result = match job.as_str() {
        "wa-blast-worker" => Ok(wa_drain(&state).await),
        "clock-reminders" => clock_reminders(&state).await,
        "contract-reminders" => contract_reminders(&state).await,
        "cleanup-storage" => cleanup_storage(&state).await,
        _ => {
            let date = query.get("date").map(String::as_str).filter(|d| valid_date(d));
            let dry = query.get("dry").map(String::as_str) == Some("1");
            holiday_greetings(&state, date, dry).await
        }
    };
    drop(pass);
    cron_reply(result)
}

/// Whether `s` has the `YYYY-MM-DD` shape (`/^\d{4}-\d{2}-\d{2}$/`).
///
/// # Arguments
///
/// * `s` - Candidate.
///
/// # Returns
///
/// `true` for the shape.
fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Time formatting matches JavaScript's.
    #[test]
    fn times() {
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(iso(1_797_222_663_058), "2026-12-14T04:31:03.058Z");
        assert_eq!(parse_iso("2026-12-14T04:31:03.058Z"), Some(1_797_222_663_058));
        assert_eq!(parse_iso("2026-12-14T12:31:03.058527+08:00"), Some(1_797_222_663_058));
        assert_eq!(parse_iso("2026-12-14 04:31:03+00"), Some(1_797_222_663_000));
        assert_eq!(parse_iso("nope"), None);
        assert_eq!(wita_short(parse_iso("2026-12-14T04:30:00Z").unwrap()), "14 Des, 12.30");
        for days in [-1000, 0, 20_000, 20_801] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
    }

    /// Random messages are always one of the four.
    #[test]
    fn messages() {
        let (title, _) = pick(&CLOCK_IN);
        assert!(CLOCK_IN.iter().any(|(t, _)| *t == title));
    }

    /// Secrets compare by content and length.
    #[test]
    fn secret_compare() {
        assert!(same(b"abc", b"abc"));
        assert!(!same(b"abc", b"abd"));
        assert!(!same(b"abc", b"abcd"));
    }

    /// Only the `YYYY-MM-DD` shape overrides the holiday date.
    #[test]
    fn date_shape() {
        assert!(valid_date("2026-12-25"));
        assert!(!valid_date("2026-1-25"));
        assert!(!valid_date("2026/12/25"));
        assert!(!valid_date("tomorrow"));
    }

    /// Job failures keep the Next.js codes and statuses.
    #[test]
    fn cron_errors() {
        assert_eq!(
            cron_reply(Err("unavailable".into())).status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            cron_reply(Err("not_configured: SMTP belum diisi".into())).status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            cron_reply(Err("remove_failed after 3: 500".into())).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(cron_reply(Ok(json!({ "ok": true }))).status(), StatusCode::OK);
    }
}
