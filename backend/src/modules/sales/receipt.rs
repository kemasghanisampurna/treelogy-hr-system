//! Receipt Sales: matching shipping labels to Shopify orders, marking orders
//! shipped with their tracking number, attaching WhatsApp-order tracking in
//! the omnichannel, and the server-side PDF fallback.
//!
//! A port of `src/lib/receipt/shopify.ts`, `fulfill.ts`, `courier-tracking.ts`,
//! `omni-tracking.ts` and the `/api/receipt-sales/*` route handlers of the
//! Next.js app. The label itself is read in the browser; only the few fields
//! read from it reach this module.
//!
//! Matching works on a POOL of orders around the label's ship date (fetched in
//! eight concurrent date shards and kept for three minutes) and an inverted
//! index over it. A candidate must pass five hard gates (recipient name, the
//! unmasked phone digits, the print-date window, postcode, destination city)
//! and is then scored; a match is "certain" only when two independent
//! signals agree.

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use axum::{
    Extension, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::post,
};
use bytes::Bytes;
use moka::future::Cache;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::{sync::Semaphore, task::JoinSet};

use super::common::{
    DAY_MS, GqlError, env, guard, http, iso_date, now_ms, parse_iso_ms, shopify_configured, shopify_gql, text,
};
use crate::{
    compat::{error, reply},
    routes::Caller,
    state::AppState,
};

// ───────────────────────────── constants ─────────────────────────────

/// Days of orders fetched before the label's ship date.
const WINDOW_BEFORE_DAYS: i64 = 30;

/// Days of orders fetched after the label's ship date.
const WINDOW_AFTER_DAYS: i64 = 10;

/// The date window is cut into this many shards fetched concurrently (each has its own cursor chain).
const POOL_SHARDS: i64 = 8;

/// Emergency brake: at most this many pages of 100 orders per shard.
const MAX_PAGES_PER_SHARD: u32 = 15;

/// How long a fetched pool is reused.
const POOL_TTL: Duration = Duration::from_secs(3 * 60);

/// How many pools are kept at once.
const POOL_CACHE_MAX: u64 = 4;

/// An order is created at most this many days before the label is printed.
const MATCH_BEFORE_DAYS: f64 = 3.0;

/// … and at most this many days after (time zones).
const MATCH_AFTER_DAYS: f64 = 1.0;

/// Other orders of the same buyer listed per label.
const MAX_ALTERNATES: usize = 5;

/// Recommendations listed for a manual pick.
const MAX_SUGGESTIONS: usize = 6;

/// Most label pages matched in one request. Matching runs in memory against
/// the cached order pool (a few ms per label), and repeat-buyer spreading needs
/// the whole batch at once, so a large batch is one request, not chunks.
const MAX_MATCH_INPUTS: usize = 5000;

/// A pool anchor date this close to today is always trusted.
const ANCHOR_NEAR_DAYS: f64 = 30.0;

/// Orders looked up (or verified) per combined GraphQL request.
const LOOKUP_BATCH: usize = 20;

/// Fulfilment mutations running at once.
const MUTATE_CONCURRENCY: usize = 3;

/// Most items in one fulfil request.
const MAX_FULFILL_ITEMS: usize = 250;

/// No new mutation is started after this long. The Next.js route allowed 240 s;
/// this API answers within 30 s (`REQUEST_TIMEOUT` in `routes.rs`), and the
/// screen sends chunks of 20 and re-queues `out_of_time` once, so an honest
/// partial answer before the gateway timeout is what the budget is for.
const FULFILL_BUDGET: Duration = Duration::from_secs(20);

/// Most tracking items forwarded to the omnichannel per request.
const MAX_OMNI_ITEMS: usize = 500;

/// Largest PDF accepted by the server-side fallback.
const MAX_PDF_BYTES: usize = 30 * 1024 * 1024;

/// Temporary bucket for PDFs too large for a request body.
const TEMP_BUCKET: &str = "receipt-temp";

/// Honorifics that are not part of a name ("IBU SYLVI" leaves one real token).
const TITLES: &[&str] = &[
    "ibu", "bu", "bapak", "bpk", "pak", "mr", "mrs", "ms", "sdr", "sdri", "kak", "mba", "mbak", "mas", "tuan",
    "nyonya", "tn",
];

/// Administrative filler words ignored in place names.
const PLACE_STOP: &[&str] = &[
    "kota",
    "kab",
    "kabupaten",
    "kec",
    "kecamatan",
    "kel",
    "kelurahan",
    "desa",
    "jalan",
    "jl",
    "udik",
    "indonesia",
    "id",
    "raya",
    "barat",
    "timur",
    "utara",
    "selatan",
    "tengah",
    "pusat",
];

/// Common spellings of the same place, mapped to one form.
const PLACE_SYN: &[(&str, &str)] = &[
    ("jogja", "yogyakarta"),
    ("jogjakarta", "yogyakarta"),
    ("yogya", "yogyakarta"),
    ("diy", "yogyakarta"),
    ("tangsel", "tangerangselatan"),
    ("tangerangselatan", "tangerangselatan"),
    ("jakut", "jakarta"),
    ("jaksel", "jakarta"),
    ("jakbar", "jakarta"),
    ("jaktim", "jakarta"),
    ("jakpus", "jakarta"),
    ("dki", "jakarta"),
    ("bekasi", "bekasi"),
    ("depok", "depok"),
    ("tangerang", "tangerang"),
    ("denpasar", "bali"),
    ("badung", "bali"),
    ("gianyar", "bali"),
    ("kuta", "bali"),
    ("sby", "surabaya"),
    ("bdg", "bandung"),
    ("smg", "semarang"),
    ("mdn", "medan"),
    ("mks", "makassar"),
];

/// Country calling codes (ISO 3166 alpha-2 → code), as `CALLING_CODE` in `qontak/phone.ts`.
const CALLING_CODE: &[(&str, &str)] = &[
    ("ID", "62"),
    ("SG", "65"),
    ("MY", "60"),
    ("BN", "673"),
    ("TH", "66"),
    ("PH", "63"),
    ("VN", "84"),
    ("KH", "855"),
    ("LA", "856"),
    ("MM", "95"),
    ("TL", "670"),
    ("HK", "852"),
    ("MO", "853"),
    ("TW", "886"),
    ("CN", "86"),
    ("JP", "81"),
    ("KR", "82"),
    ("IN", "91"),
    ("PK", "92"),
    ("BD", "880"),
    ("LK", "94"),
    ("NP", "977"),
    ("AU", "61"),
    ("NZ", "64"),
    ("US", "1"),
    ("CA", "1"),
    ("GB", "44"),
    ("IE", "353"),
    ("NL", "31"),
    ("BE", "32"),
    ("DE", "49"),
    ("FR", "33"),
    ("IT", "39"),
    ("ES", "34"),
    ("PT", "351"),
    ("CH", "41"),
    ("AT", "43"),
    ("SE", "46"),
    ("NO", "47"),
    ("DK", "45"),
    ("FI", "358"),
    ("PL", "48"),
    ("CZ", "420"),
    ("RU", "7"),
    ("TR", "90"),
    ("AE", "971"),
    ("SA", "966"),
    ("QA", "974"),
    ("KW", "965"),
    ("BH", "973"),
    ("OM", "968"),
    ("EG", "20"),
    ("ZA", "27"),
    ("BR", "55"),
    ("MX", "52"),
];

/// The order pool query: newest first, 100 per page.
const POOL_QUERY: &str = "query Pool($q: String!, $c: String) {
  orders(first: 100, after: $c, query: $q, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    edges { node { name legacyResourceId createdAt displayFulfillmentStatus shippingAddress { name address1 city province zip phone countryCodeV2 } } }
  }
}";

/// Order search by its code, across the whole shop.
const SEARCH_QUERY: &str = "query FindOrders($q: String!) {
  orders(first: 8, query: $q, sortKey: CREATED_AT, reverse: true) {
    edges { node { name legacyResourceId createdAt displayFulfillmentStatus shippingAddress { name address1 city province zip phone countryCodeV2 } } }
  }
}";

/// Marks fulfilment orders shipped with tracking information.
const FULFILL_MUTATION: &str = "mutation FulfillWithTracking($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}";

// ───────────────────────────── text helpers ─────────────────────────────

/// The ASCII digits of a text (`s.replace(/\D/g, "")`).
///
/// # Arguments
///
/// * `s` - Text.
///
/// # Returns
///
/// Only its digits.
fn digits(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

/// The first `n` characters of a text (`s.slice(0, n)`).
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

/// Edit distance (insert, delete, substitute) between two texts.
///
/// # Arguments
///
/// * `a` - First text.
/// * `b` - Second text.
///
/// # Returns
///
/// The Levenshtein distance.
fn lev(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/// Edit distance that counts two swapped neighbouring letters as one typo
/// ("BACTHIAR" ↔ "Bachtiar"): optimal string alignment.
///
/// # Arguments
///
/// * `a` - First text.
/// * `b` - Second text.
///
/// # Returns
///
/// The distance.
fn lev_swap(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (rows, cols) = (a.len(), b.len());
    let mut d = vec![vec![0usize; cols + 1]; rows + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=rows {
        for j in 1..=cols {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut best = (d[i - 1][j] + 1).min(d[i][j - 1] + 1).min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                best = best.min(d[i - 2][j - 2] + 1);
            }
            d[i][j] = best;
        }
    }
    d[rows][cols]
}

/// Name tokens: lower-case letters only, at least three, honorifics dropped,
/// in first-seen order without repeats (a JavaScript `Set`).
///
/// # Arguments
///
/// * `s` - A name.
///
/// # Returns
///
/// The tokens.
fn name_tokens(s: &str) -> Vec<String> {
    let cleaned: String = s
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_lowercase() { c } else { ' ' })
        .collect();
    let mut out: Vec<String> = Vec::new();
    for w in cleaned.split_whitespace() {
        if w.len() >= 3 && !TITLES.contains(&w) && !out.iter().any(|x| x == w) {
            out.push(w.to_owned());
        }
    }
    out
}

/// Place tokens: lower-case letters only, at least three, filler words
/// dropped, synonyms mapped to one form.
///
/// # Arguments
///
/// * `s` - A city, province or "KOTA TUJUAN" text.
///
/// # Returns
///
/// The tokens, without repeats.
fn place_tokens(s: &str) -> Vec<String> {
    let cleaned: String = s
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    let mut out: Vec<String> = Vec::new();
    for w in cleaned.split_whitespace() {
        if w.chars().count() < 3 || PLACE_STOP.contains(&w) {
            continue;
        }
        let canon = PLACE_SYN.iter().find(|(k, _)| *k == w).map_or(w, |(_, v)| *v);
        if !out.iter().any(|x| x == canon) {
            out.push(canon.to_owned());
        }
    }
    out
}

/// Two places agree when they share a token, or two tokens of five letters
/// or more differ by one letter ("Slemam" meets "Sleman").
///
/// # Arguments
///
/// * `a` - First place's tokens.
/// * `b` - Second place's tokens.
///
/// # Returns
///
/// Whether they agree.
fn place_agrees(a: &[String], b: &[String]) -> bool {
    a.iter().any(|x| {
        b.iter()
            .any(|y| x == y || (x.len().abs_diff(y.len()) <= 1 && x.len().max(y.len()) >= 5 && lev(x, y) <= 1))
    })
}

/// Splits two token lists into (shorter, longer), the first one on a tie.
///
/// # Arguments
///
/// * `a` - First list.
/// * `b` - Second list.
///
/// # Returns
///
/// `(shorter, longer)`.
fn short_long<'a>(a: &'a [String], b: &'a [String]) -> (&'a [String], &'a [String]) {
    if a.len() <= b.len() { (a, b) } else { (b, a) }
}

/// The strict recipient-name gate: every token of the shorter name is in the
/// longer one (one typo allowed on long tokens), and the shorter name has at
/// least two tokens unless both are the same length.
///
/// # Arguments
///
/// * `a` - Label name.
/// * `b` - Order name.
///
/// # Returns
///
/// Whether the names agree.
fn name_agrees(a: &str, b: &str) -> bool {
    let (a, b) = (name_tokens(a), name_tokens(b));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let (short, long) = short_long(&a, &b);
    let found = |t: &String| {
        long.iter()
            .any(|u| u == t || (t.len().max(u.len()) >= 5 && t.len().abs_diff(u.len()) <= 1 && lev(t, u) <= 1))
    };
    if !short.iter().all(found) {
        return false;
    }
    short.len() >= 2 || short.len() == long.len()
}

/// The loose name check, only used when the four phone digits match exactly:
/// every token of the shorter name has a partner that is equal, a prefix
/// either way, or one typo (swaps included) away.
///
/// # Arguments
///
/// * `a` - Label name.
/// * `b` - Order name.
///
/// # Returns
///
/// Whether the names are close enough.
fn name_loose_agrees(a: &str, b: &str) -> bool {
    let (a, b) = (name_tokens(a), name_tokens(b));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let (short, long) = short_long(&a, &b);
    short.iter().all(|t| {
        long.iter().any(|u| {
            u == t
                || u.starts_with(t.as_str())
                || t.starts_with(u.as_str())
                || (t.len().max(u.len()) >= 4 && t.len().abs_diff(u.len()) <= 1 && lev_swap(t, u) <= 1)
        })
    })
}

/// Share of the shorter name's tokens that have a partner (for recommendations).
///
/// # Arguments
///
/// * `a` - Label name.
/// * `b` - Order name.
///
/// # Returns
///
/// A value from 0 to 1.
#[allow(clippy::cast_precision_loss, reason = "token counts are tiny")]
fn name_similarity(a: &str, b: &str) -> f64 {
    let (a, b) = (name_tokens(a), name_tokens(b));
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (short, long) = short_long(&a, &b);
    let hit = short
        .iter()
        .filter(|t| {
            long.iter().any(|u| {
                u == *t
                    || u.starts_with(t.as_str())
                    || t.starts_with(u.as_str())
                    || (t.len().max(u.len()) >= 4 && lev(t, u) <= 1)
            })
        })
        .count();
    hit as f64 / short.len() as f64
}

/// Whether an order was created within the label's print-date window
/// (three days before to one day after). Only strict ISO dates judge; anything
/// else lets the order through.
///
/// # Arguments
///
/// * `order_iso` - The order's creation time.
/// * `ship_iso` - The label's print date.
///
/// # Returns
///
/// `true` when inside the window or when the dates cannot be read.
#[allow(clippy::cast_precision_loss, reason = "millisecond differences fit an f64 exactly")]
fn within_window(order_iso: &str, ship_iso: &str) -> bool {
    let b = ship_iso.as_bytes();
    let iso_prefix = b.len() >= 10
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit);
    if !iso_prefix {
        return true;
    }
    let (Some(o), Some(s)) = (parse_iso_ms(order_iso), parse_iso_ms(ship_iso)) else {
        return true;
    };
    let d = (s - o) as f64 / DAY_MS as f64;
    (-MATCH_AFTER_DAYS..=MATCH_BEFORE_DAYS + 1.0).contains(&d)
}

/// How the label's visible phone digits meet the order's phone number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tail {
    /// The number ends with exactly those digits.
    Exact,
    /// One digit off.
    Fuzzy,
}

/// Compares the tail of a phone number with the digits printed on the label.
///
/// # Arguments
///
/// * `phone` - The order's phone number.
/// * `last4` - Digits read from the label (three or four).
///
/// # Returns
///
/// [`Tail`], or `None` when they do not meet or cannot be compared.
fn phone_tail(phone: &str, last4: &str) -> Option<Tail> {
    if phone.is_empty() || last4.len() < 3 {
        return None;
    }
    let p = digits(phone);
    if p.len() < last4.len() {
        return None;
    }
    if p.ends_with(last4) {
        return Some(Tail::Exact);
    }
    (lev(&p[p.len() - last4.len()..], last4) <= 1).then_some(Tail::Fuzzy)
}

/// Adds the country code of the shipping address to a local number written by
/// a buyer abroad ("8627 1943" for Singapore). Indonesia, unknown countries and
/// already international numbers are left alone.
///
/// # Arguments
///
/// * `raw` - The phone number as typed.
/// * `country` - ISO 3166 alpha-2 code of the address.
///
/// # Returns
///
/// The number, possibly as `+<code><digits>`.
fn with_country_code(raw: &str, country: &str) -> String {
    let teks = raw.trim();
    let upper = country.to_uppercase();
    let Some(kode) = CALLING_CODE.iter().find(|(c, _)| *c == upper).map(|(_, k)| *k) else {
        return teks.to_owned();
    };
    if teks.is_empty() || kode == "62" || teks.starts_with('+') || teks.starts_with("00") {
        return teks.to_owned();
    }
    let d = digits(teks);
    if d.is_empty() {
        return teks.to_owned();
    }
    if d.starts_with(kode) && d.len() >= kode.len() + 7 {
        return format!("+{d}");
    }
    format!("+{kode}{}", d.trim_start_matches('0'))
}

/// The batch's pool anchor date: the date most pages carry, trusted when near
/// today, and otherwise only when most pages carry it.
///
/// # Arguments
///
/// * `dates` - Each page's ship date (`""` when unknown).
/// * `today` - Today, `YYYY-MM-DD`.
///
/// # Returns
///
/// The anchor date.
#[allow(clippy::cast_precision_loss, reason = "millisecond differences fit an f64 exactly")]
fn pool_anchor_date(dates: &[&str], today: &str) -> String {
    let limit = parse_iso_ms(today).map(|t| t + 2 * DAY_MS);
    let mut tally: Vec<(&str, usize)> = Vec::new();
    let mut undated = 0usize;
    for d in dates {
        // A date in the future is a misread (NaN compares false, so it counts as a date).
        let future = matches!((parse_iso_ms(d), limit), (Some(x), Some(l)) if x > l);
        if d.is_empty() || future {
            undated += 1;
        } else if let Some(entry) = tally.iter_mut().find(|(k, _)| k == d) {
            entry.1 += 1;
        } else {
            tally.push((d, 1));
        }
    }
    let mut best = "";
    let mut n = 0usize;
    for (d, c) in &tally {
        if *c > n {
            n = *c;
            best = d;
        }
    }
    if best.is_empty() {
        return today.to_owned();
    }
    let (Some(b), Some(t)) = (parse_iso_ms(best), parse_iso_ms(today)) else {
        return today.to_owned();
    };
    if ((b - t).abs() as f64 / DAY_MS as f64) <= ANCHOR_NEAR_DAYS {
        return best.to_owned();
    }
    if n > undated { best.to_owned() } else { today.to_owned() }
}

// ───────────────────────────── data shapes ─────────────────────────────

/// One order of the pool.
#[derive(Debug, Clone, Default)]
struct PoolOrder {
    /// "#8496".
    order_name: String,
    /// Numeric order id.
    legacy_id: String,
    /// ISO creation time.
    created_at: String,
    /// Shipping name.
    ship_name: String,
    /// "address1, city, province, zip".
    address: String,
    /// City.
    city: String,
    /// Postcode digits.
    zip: String,
    /// Phone, with the country code added for buyers abroad.
    phone: String,
    /// Already fulfilled in Shopify.
    fulfilled: bool,
    /// "city province", compared with the label's destination city.
    place: String,
}

/// Another order of the same buyer, for the card to show and pick.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct AltOrder {
    /// "#8496".
    order_name: String,
    /// Numeric order id.
    legacy_id: String,
    /// ISO creation time.
    created_at: String,
    /// Already fulfilled.
    fulfilled: bool,
    /// Phone.
    phone: Option<String>,
    /// Shipping name.
    name: Option<String>,
    /// Address line.
    address: Option<String>,
    /// Why it scored.
    reasons: Vec<String>,
}

/// A recommendation with its similarity.
#[derive(Debug, Clone, Serialize)]
struct SuggestedOrder {
    /// The order.
    #[serde(flatten)]
    order: AltOrder,
    /// 0–100.
    similarity: i64,
}

/// The answer for one label page.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct MatchResult {
    /// Recipient phone from Shopify.
    phone: Option<String>,
    /// Recipient name from Shopify.
    name: Option<String>,
    /// Address line.
    address: Option<String>,
    /// City.
    city: Option<String>,
    /// Postcode.
    zip: Option<String>,
    /// "#8496".
    order_name: Option<String>,
    /// Numeric order id, the exact key when fulfilling.
    legacy_id: Option<String>,
    /// "certain" | "high" | "low".
    confidence: &'static str,
    /// Signals that agreed.
    reasons: Vec<String>,
    /// What the person should check.
    flag: Option<String>,
    /// Orders in the pool.
    candidate_count: usize,
    /// Other orders of the same buyer that passed every gate.
    alternates: Vec<AltOrder>,
    /// Pages whose identical labels were spread over the buyer's orders.
    twin_pages: Vec<i64>,
}

/// What the browser read from one label.
#[derive(Debug, Clone, Default)]
struct MatchInput {
    /// Page number in the batch.
    page: i64,
    /// Recipient name.
    name: String,
    /// Postcode.
    zip: String,
    /// Visible phone digits (three or four).
    phone_last4: String,
    /// ISO ship date; empty = the batch anchor.
    ship_date: String,
    /// "KOTA TUJUAN".
    dest_city: String,
    /// Print date the label states as such; empty = no window gate.
    label_date: String,
}

impl MatchInput {
    /// Reads an input as the browser sent it (missing fields are empty).
    ///
    /// # Arguments
    ///
    /// * `v` - One element of `inputs`.
    ///
    /// # Returns
    ///
    /// The input.
    fn from_value(v: &Value) -> Self {
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
        Self {
            page: page_of(v.get("page")),
            name: s("name"),
            zip: s("zip"),
            phone_last4: s("phoneLast4"),
            ship_date: s("shipDate"),
            dest_city: s("destCity"),
            label_date: s("labelDate"),
        }
    }
}

/// A page number from JSON.
///
/// # Arguments
///
/// * `v` - The value.
///
/// # Returns
///
/// The number (0 when absent or not a number).
#[allow(clippy::cast_possible_truncation, reason = "page numbers are small integers")]
fn page_of(v: Option<&Value>) -> i64 {
    v.and_then(|p| p.as_i64().or_else(|| p.as_f64().map(|f| f as i64)))
        .unwrap_or(0)
}

/// Whether a JSON value is an integer (`Number.isInteger`).
///
/// # Arguments
///
/// * `v` - The value.
///
/// # Returns
///
/// `true` for integral numbers.
fn is_integer(v: Option<&Value>) -> bool {
    v.and_then(Value::as_f64)
        .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
}

/// A JSON string or `None` when absent, empty or not a string.
///
/// # Arguments
///
/// * `v` - The value.
///
/// # Returns
///
/// The non-empty string.
fn non_empty(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Maps one order node of a GraphQL answer.
///
/// # Arguments
///
/// * `node` - The `order` node.
///
/// # Returns
///
/// The pool order.
fn pool_order(node: &Value) -> PoolOrder {
    let a = node
        .get("shippingAddress")
        .filter(|a| a.is_object())
        .cloned()
        .unwrap_or(Value::Null);
    let field = |k: &str| a.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
    let join = |keys: &[&str], sep: &str| {
        keys.iter()
            .map(|k| field(k))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(sep)
    };
    PoolOrder {
        order_name: text(node, "name"),
        legacy_id: text(node, "legacyResourceId"),
        created_at: text(node, "createdAt"),
        fulfilled: node.get("displayFulfillmentStatus").and_then(Value::as_str) == Some("FULFILLED"),
        place: join(&["city", "province"], " "),
        ship_name: field("name"),
        address: join(&["address1", "city", "province", "zip"], ", "),
        city: field("city"),
        zip: digits(&field("zip")),
        phone: with_country_code(&field("phone"), &field("countryCodeV2")),
    }
}

/// The public shape of a pool order.
///
/// # Arguments
///
/// * `o` - The order.
/// * `reasons` - Why it scored.
///
/// # Returns
///
/// The alternate.
fn to_alt(o: &PoolOrder, reasons: &[String]) -> AltOrder {
    let opt = |s: &str| (!s.is_empty()).then(|| s.to_owned());
    AltOrder {
        order_name: o.order_name.clone(),
        legacy_id: o.legacy_id.clone(),
        created_at: o.created_at.clone(),
        fulfilled: o.fulfilled,
        phone: opt(&o.phone),
        name: opt(&o.ship_name),
        address: opt(&o.address),
        reasons: reasons.to_vec(),
    }
}

/// A result without an order.
///
/// # Arguments
///
/// * `flag` - Why.
/// * `candidate_count` - Orders in the pool.
///
/// # Returns
///
/// The result.
fn empty_result(flag: &str, candidate_count: usize) -> MatchResult {
    MatchResult {
        phone: None,
        name: None,
        address: None,
        city: None,
        zip: None,
        order_name: None,
        legacy_id: None,
        confidence: "low",
        reasons: Vec::new(),
        flag: Some(flag.to_owned()),
        candidate_count,
        alternates: Vec::new(),
        twin_pages: Vec::new(),
    }
}

// ───────────────────────────── the pool ─────────────────────────────

/// One date shard, followed to its end or to the page limit.
///
/// # Arguments
///
/// * `from` - First day, `YYYY-MM-DD`.
/// * `to` - Last day.
///
/// # Returns
///
/// The shard's orders.
///
/// # Errors
///
/// [`GqlError`] when Shopify refuses or fails.
async fn fetch_shard(from: String, to: String) -> Result<Vec<PoolOrder>, GqlError> {
    let q = format!("created_at:>={from} created_at:<={to}");
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0u32;
    loop {
        let vars = json!({ "q": q, "c": cursor });
        let data = shopify_gql("ADMIN_API_KEY", POOL_QUERY, Some(&vars), 3, Duration::from_secs(25)).await?;
        let conn = data.get("orders").cloned().unwrap_or(Value::Null);
        for edge in conn.get("edges").and_then(Value::as_array).into_iter().flatten() {
            if let Some(node) = edge.get("node") {
                out.push(pool_order(node));
            }
        }
        let has_next = conn.pointer("/pageInfo/hasNextPage").and_then(Value::as_bool) == Some(true);
        cursor = if has_next {
            non_empty(conn.pointer("/pageInfo/endCursor"))
        } else {
            None
        };
        pages += 1;
        if cursor.is_none() || pages >= MAX_PAGES_PER_SHARD {
            break;
        }
    }
    if cursor.is_some() {
        tracing::warn!(%from, %to, orders = out.len(), "receipt pool shard truncated");
    }
    Ok(out)
}

/// Fetches the pool around a ship date: eight concurrent shards, de-duplicated,
/// newest first.
///
/// # Arguments
///
/// * `ship_date` - Anchor date, `YYYY-MM-DD`.
///
/// # Returns
///
/// The orders.
///
/// # Errors
///
/// [`GqlError`] when any shard fails, or for a date that cannot be read.
async fn build_pool(ship_date: &str) -> Result<Vec<PoolOrder>, GqlError> {
    let base = parse_iso_ms(ship_date).ok_or(GqlError::Failed(None))?;
    let start = base - WINDOW_BEFORE_DAYS * DAY_MS;
    let end = base + WINDOW_AFTER_DAYS * DAY_MS;
    let span = ((end - start) + DAY_MS - 1).div_euclid(DAY_MS).max(1);
    let per_shard = (span + POOL_SHARDS - 1) / POOL_SHARDS;

    let mut tasks = JoinSet::new();
    let mut index = 0usize;
    let mut d = 0;
    while d < span {
        let from = iso_date(start + d * DAY_MS);
        let to = iso_date(end.min(start + (d + per_shard - 1) * DAY_MS));
        let i = index;
        tasks.spawn(async move { (i, fetch_shard(from, to).await) });
        index += 1;
        d += per_shard;
    }
    let mut shards: Vec<Vec<PoolOrder>> = vec![Vec::new(); index];
    while let Some(joined) = tasks.join_next().await {
        let (i, result) = joined.map_err(|_| GqlError::Failed(None))?;
        shards[i] = result?;
    }

    let mut seen = HashSet::new();
    let mut pool = Vec::new();
    for o in shards.into_iter().flatten() {
        let key = if o.legacy_id.is_empty() {
            o.order_name.clone()
        } else {
            o.legacy_id.clone()
        };
        if seen.insert(key) {
            pool.push(o);
        }
    }
    // Newest first: ties of the ranking then go to the newer order.
    pool.sort_by_key(|o| std::cmp::Reverse(parse_iso_ms(&o.created_at).unwrap_or(i64::MIN)));
    Ok(pool)
}

/// The pool, from the three-minute cache when fresh. Concurrent requests for
/// the same date share one fetch; a failed fetch is not kept.
///
/// # Arguments
///
/// * `ship_date` - Anchor date.
///
/// # Returns
///
/// The orders.
///
/// # Errors
///
/// [`GqlError`] when the fetch fails.
async fn fetch_pool(ship_date: &str) -> Result<Arc<Vec<PoolOrder>>, GqlError> {
    static CACHE: OnceLock<Cache<String, Arc<Vec<PoolOrder>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| {
        Cache::builder()
            .max_capacity(POOL_CACHE_MAX)
            .time_to_live(POOL_TTL)
            .build()
    });
    let key = format!("{}|{ship_date}", env("STORE_NAME").unwrap_or_default());
    let date = ship_date.to_owned();
    cache
        .try_get_with(key, async move { build_pool(&date).await.map(Arc::new) })
        .await
        .map_err(|e| (*e).clone())
}

/// Today, `YYYY-MM-DD` (UTC, as `toISOString().slice(0, 10)`).
///
/// # Returns
///
/// The date.
fn today() -> String {
    iso_date(now_ms())
}

/// Warms the pool ahead of the match request.
///
/// # Arguments
///
/// * `ship_date` - Anchor date; empty = today.
///
/// # Returns
///
/// The pool size, 0 when not configured or when the fetch failed.
async fn warm_pool(ship_date: &str) -> usize {
    if !shopify_configured() {
        return 0;
    }
    let date = if ship_date.is_empty() {
        today()
    } else {
        ship_date.to_owned()
    };
    fetch_pool(&date).await.map_or(0, |p| p.len())
}

// ───────────────────────────── matching ─────────────────────────────

/// Inverted index over a pool: phone tails, postcodes, name tokens → order positions.
struct PoolIndex<'a> {
    /// The pool.
    pool: &'a [PoolOrder],
    /// `"<len>:<tail>"` → orders.
    by_phone: HashMap<String, Vec<usize>>,
    /// Postcode → orders.
    by_zip: HashMap<String, Vec<usize>>,
    /// Name token → orders.
    by_token: HashMap<String, Vec<usize>>,
}

/// Builds the index once per batch.
///
/// # Arguments
///
/// * `pool` - The orders.
///
/// # Returns
///
/// The index.
fn build_index(pool: &[PoolOrder]) -> PoolIndex<'_> {
    let mut by_phone: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_zip: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_token: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, o) in pool.iter().enumerate() {
        let p = digits(&o.phone);
        for len in [3usize, 4] {
            if p.len() >= len {
                by_phone
                    .entry(format!("{len}:{}", &p[p.len() - len..]))
                    .or_default()
                    .push(i);
            }
        }
        if !o.zip.is_empty() {
            by_zip.entry(o.zip.clone()).or_default().push(i);
        }
        for t in name_tokens(&o.ship_name) {
            by_token.entry(t).or_default().push(i);
        }
    }
    PoolIndex {
        pool,
        by_phone,
        by_zip,
        by_token,
    }
}

/// Every digit string one substitution away from `s` (and `s` itself first).
///
/// # Arguments
///
/// * `s` - Digits.
///
/// # Returns
///
/// The neighbours, in the order the Next.js code produced them.
fn digit_neighbors(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = vec![s.to_owned()];
    for i in 0..chars.len() {
        for d in '0'..='9' {
            if d == chars[i] {
                continue;
            }
            let mut v = chars.clone();
            v[i] = d;
            out.push(v.into_iter().collect());
        }
    }
    out
}

/// Orders sharing at least one key with the label, in first-seen order.
///
/// # Arguments
///
/// * `inp` - The label.
/// * `idx` - The index.
/// * `in_tokens` - The label's name tokens.
///
/// # Returns
///
/// Positions in the pool.
fn candidates_for(inp: &MatchInput, idx: &PoolIndex<'_>, in_tokens: &[String]) -> Vec<usize> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut take = |list: Option<&Vec<usize>>| {
        for &i in list.into_iter().flatten() {
            if seen.insert(i) {
                out.push(i);
            }
        }
    };
    let len = inp.phone_last4.chars().count();
    if len >= 3 {
        for k in digit_neighbors(&inp.phone_last4) {
            take(idx.by_phone.get(&format!("{len}:{k}")));
        }
    }
    if !inp.zip.is_empty() {
        for k in digit_neighbors(&inp.zip) {
            take(idx.by_zip.get(&k));
        }
    }
    for t in in_tokens {
        take(idx.by_token.get(t));
    }
    out
}

/// A candidate with its score.
#[derive(Debug, Clone)]
struct Scored {
    /// Position in the pool.
    idx: usize,
    /// Score.
    score: f64,
    /// Signals that agreed.
    reasons: Vec<String>,
}

/// Every candidate that passes the hard gates, best first (ties keep
/// candidate order), and how many were thrown out by a gate.
///
/// # Arguments
///
/// * `inp` - The label.
/// * `idx` - The index.
///
/// # Returns
///
/// `(ranked, rejected by a gate)`.
#[allow(clippy::cast_precision_loss, reason = "small counts and millisecond differences")]
#[allow(
    clippy::too_many_lines,
    reason = "kept as one piece to mirror the Next.js source step by step"
)]
fn rank_candidates(inp: &MatchInput, idx: &PoolIndex<'_>) -> (Vec<Scored>, usize) {
    let in_tokens = name_tokens(&inp.name);
    let in_place = place_tokens(&inp.dest_city);
    let last4 = inp.phone_last4.as_str();
    let ship_ms = parse_iso_ms(&inp.ship_date);
    let mut ranked = Vec::new();
    let mut rejected = 0usize;

    for i in candidates_for(inp, idx, &in_tokens) {
        let o = &idx.pool[i];

        // 1. The recipient name must agree (loosely only with an exact phone tail).
        let mut loose_name = false;
        if !inp.name.is_empty() && !o.ship_name.is_empty() && !name_agrees(&inp.name, &o.ship_name) {
            let phone_exact = last4.chars().count() == 4 && digits(&o.phone).ends_with(last4);
            if !phone_exact || !name_loose_agrees(&inp.name, &o.ship_name) {
                rejected += 1;
                continue;
            }
            loose_name = true;
        }

        // 2. The unmasked phone digits must match exactly.
        if last4.chars().count() >= 3 && !o.phone.is_empty() {
            let p = digits(&o.phone);
            if p.len() >= last4.len() && !p.ends_with(last4) {
                rejected += 1;
                continue;
            }
        }

        // 3. Created around the print date, when the label states one.
        if !inp.label_date.is_empty() && !within_window(&o.created_at, &inp.label_date) {
            rejected += 1;
            continue;
        }

        // 4. Postcode: both read and far apart = another region.
        let zip_ok = !inp.zip.is_empty() && !o.zip.is_empty() && (inp.zip == o.zip || lev(&inp.zip, &o.zip) <= 1);
        if !inp.zip.is_empty() && !o.zip.is_empty() && !zip_ok {
            rejected += 1;
            continue;
        }

        // 5. Destination city judges only when the postcode could not.
        if !zip_ok && !in_place.is_empty() && !o.place.is_empty() {
            let o_place = place_tokens(&o.place);
            if !o_place.is_empty() && !place_agrees(&in_place, &o_place) {
                rejected += 1;
                continue;
            }
        }

        let mut score = 0.0;
        let mut reasons: Vec<String> = Vec::new();

        match phone_tail(&o.phone, last4) {
            Some(Tail::Exact) => {
                score += 4.0;
                reasons.push("HP-4 ✓".to_owned());
            }
            Some(Tail::Fuzzy) => {
                score += 3.0;
                reasons.push("HP-4 ~".to_owned());
            }
            None => {}
        }

        if !inp.zip.is_empty() && !o.zip.is_empty() {
            if o.zip == inp.zip {
                score += 3.0;
                reasons.push("kodepos".to_owned());
            } else if lev(&o.zip, &inp.zip) <= 1 {
                score += 1.5;
                reasons.push("kodepos ~".to_owned());
            }
        }

        if !in_place.is_empty() && !o.place.is_empty() {
            let o_place = place_tokens(&o.place);
            let common = in_place.iter().filter(|t| o_place.contains(t)).count();
            let same = if common > 0 {
                common
            } else {
                usize::from(place_agrees(&in_place, &o_place))
            };
            if same > 0 {
                score += if same >= 2 { 2.5 } else { 1.5 };
                reasons.push(if same >= 2 {
                    format!("kota×{same}")
                } else {
                    "kota".to_owned()
                });
            }
        }

        let o_tokens = name_tokens(&o.ship_name);
        let shared = in_tokens.iter().filter(|t| o_tokens.contains(t)).count();
        if shared >= 2 {
            score += 3.0;
            reasons.push(format!("nama×{shared}"));
        } else if shared == 1 {
            score += 1.5;
            reasons.push("nama×1".to_owned());
        } else if loose_name {
            score += 1.5;
            reasons.push("nama ~".to_owned());
        }

        if let (Some(created), Some(ship)) = (parse_iso_ms(&o.created_at), ship_ms)
            && ((created - ship) as f64 / DAY_MS as f64).abs() <= 4.0
        {
            score += 1.0;
        }

        if !o.fulfilled {
            score += 2.0;
            reasons.push("belum terkirim".to_owned());
        }

        if score > 0.0 {
            ranked.push(Scored { idx: i, score, reasons });
        }
    }

    // Stable: ties keep candidate order.
    ranked.sort_by(|a, b| b.score.total_cmp(&a.score));
    (ranked, rejected)
}

/// The result from the first ranked candidate; the rest become alternates.
///
/// # Arguments
///
/// * `inp` - The label.
/// * `idx` - The index.
/// * `ranked` - Candidates, winner first.
/// * `rejected` - How many a gate threw out.
///
/// # Returns
///
/// The result.
fn build_result(inp: &MatchInput, idx: &PoolIndex<'_>, ranked: &[Scored], rejected: usize) -> MatchResult {
    let pool = idx.pool;
    let Some(top) = ranked.first().filter(|t| t.score > 0.0) else {
        let flag = if rejected > 0 {
            format!(
                "tidak ada order yang lolos pemeriksaan ketat ({rejected} kandidat mirip ditolak: nama/HP/tanggal/kodepos)"
            )
        } else {
            "tidak ada order yang cocok".to_owned()
        };
        return empty_result(&flag, pool.len());
    };
    let best = &pool[top.idx];
    let reasons = &top.reasons;
    let has = |prefix: &str| reasons.iter().any(|r| r.starts_with(prefix));
    let phone_exact = reasons.iter().any(|r| r == "HP-4 ✓");
    let (phone_any, has_zip, has_name) = (has("HP-4"), has("kodepos"), has("nama"));

    let phone_contradicts = inp.phone_last4.chars().count() >= 3
        && !best.phone.is_empty()
        && phone_tail(&best.phone, &inp.phone_last4).is_none();

    let mut flag: Option<String> = None;
    let confidence = if phone_contradicts {
        flag = Some("4 digit HP berbeda dari order ini — cek ke label".to_owned());
        "low"
    } else if phone_exact && (has_name || has_zip) {
        "certain"
    } else if has_name && has_zip {
        let in_tokens = name_tokens(&inp.name);
        let dupes = if inp.zip.is_empty() {
            0
        } else {
            idx.by_zip.get(&inp.zip).map_or(0, |list| {
                list.iter()
                    .filter(|&&i| {
                        let t = name_tokens(&pool[i].ship_name);
                        in_tokens.iter().any(|x| t.contains(x))
                    })
                    .count()
            })
        };
        if dupes <= 1 {
            "certain"
        } else {
            flag = Some("ada beberapa order dengan nama + area yang sama — cek ke label".to_owned());
            "low"
        }
    } else {
        flag = Some(if has_name || phone_any || has_zip {
            "cocok satu sinyal saja — cek ke label".to_owned()
        } else {
            "kecocokan lemah — perlu diperiksa".to_owned()
        });
        "low"
    };

    if best.fulfilled && !inp.label_date.is_empty() && !within_window(&best.created_at, &inp.label_date) {
        flag = Some(match flag {
            Some(f) => format!("{f} · order ini sudah pernah terkirim di Shopify"),
            None => "order ini sudah pernah terkirim di Shopify — kemungkinan label lama, cek dulu".to_owned(),
        });
    }

    let opt = |s: &str| (!s.is_empty()).then(|| s.to_owned());
    MatchResult {
        phone: opt(&best.phone),
        name: opt(&best.ship_name),
        address: opt(&best.address),
        city: opt(&best.city),
        zip: opt(&best.zip),
        order_name: Some(best.order_name.clone()),
        legacy_id: opt(&best.legacy_id),
        confidence,
        reasons: reasons.clone(),
        flag,
        candidate_count: pool.len(),
        alternates: ranked
            .iter()
            .skip(1)
            .take(MAX_ALTERNATES)
            .map(|c| to_alt(&pool[c.idx], &c.reasons))
            .collect(),
        twin_pages: Vec::new(),
    }
}

/// Puts `choice` first, the other candidates after it in their order.
///
/// # Arguments
///
/// * `ranked` - Candidates.
/// * `choice` - Position (in `ranked`) of the new winner.
///
/// # Returns
///
/// The reordered list.
fn promote(ranked: &[Scored], choice: usize) -> Vec<Scored> {
    let mut out = Vec::with_capacity(ranked.len());
    out.push(ranked[choice].clone());
    out.extend(
        ranked
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != choice)
            .map(|(_, c)| c.clone()),
    );
    out
}

/// Spreads labels of a repeat buyer that all won the same order over that
/// buyer's other unfulfilled orders, keeping only certain results.
///
/// # Arguments
///
/// * `inputs` - The labels, in batch order.
/// * `idx` - The index.
/// * `out` - Results by page, updated in place.
/// * `ranked_by` - Each page's ranking and gate count.
fn spread_twins(
    inputs: &[MatchInput],
    idx: &PoolIndex<'_>,
    out: &mut HashMap<i64, MatchResult>,
    ranked_by: &HashMap<i64, (Vec<Scored>, usize)>,
) {
    let mut by_order: Vec<(String, Vec<i64>)> = Vec::new();
    for inp in inputs {
        if let Some(m) = out.get(&inp.page)
            && m.confidence == "certain"
            && let Some(id) = m.legacy_id.clone()
        {
            match by_order.iter_mut().find(|(k, _)| *k == id) {
                Some((_, pages)) => pages.push(inp.page),
                None => by_order.push((id, vec![inp.page])),
            }
        }
    }
    let mut claimed: HashSet<String> = by_order.iter().map(|(k, _)| k.clone()).collect();
    let input_by_page: HashMap<i64, &MatchInput> = inputs.iter().map(|i| (i.page, i)).collect();

    for (_, pages) in &by_order {
        if pages.len() < 2 {
            continue;
        }
        let mut group = pages.clone();
        group.sort_unstable();
        let mut assigned: Vec<i64> = vec![group[0]];

        for &page in &group[1..] {
            let (Some((ranked, rejected)), Some(inp)) = (ranked_by.get(&page), input_by_page.get(&page)) else {
                continue;
            };
            let Some(choice) = ranked.iter().position(|c| {
                let o = &idx.pool[c.idx];
                !o.legacy_id.is_empty() && !claimed.contains(&o.legacy_id) && !o.fulfilled
            }) else {
                continue;
            };
            let result = build_result(inp, idx, &promote(ranked, choice), *rejected);
            if result.confidence != "certain" {
                continue;
            }
            out.insert(page, result);
            claimed.insert(idx.pool[ranked[choice].idx].legacy_id.clone());
            assigned.push(page);
        }

        if assigned.len() < 2 {
            continue;
        }
        for page in &assigned {
            if let Some(m) = out.get_mut(page) {
                m.twin_pages.clone_from(&assigned);
            }
        }
    }
}

/// Matches a batch of labels against a pool (no network).
///
/// # Arguments
///
/// * `pool` - The orders, newest first.
/// * `inputs` - The labels, each with a ship date.
///
/// # Returns
///
/// A result per page.
fn match_on_pool(pool: &[PoolOrder], inputs: &[MatchInput]) -> HashMap<i64, MatchResult> {
    let idx = build_index(pool);
    let mut out = HashMap::new();
    let mut ranked_by = HashMap::new();
    for inp in inputs {
        let (ranked, rejected) = rank_candidates(inp, &idx);
        out.insert(inp.page, build_result(inp, &idx, &ranked, rejected));
        ranked_by.insert(inp.page, (ranked, rejected));
    }
    spread_twins(inputs, &idx, &mut out, &ranked_by);
    out
}

/// Matches every label of a batch.
///
/// # Arguments
///
/// * `raw` - The labels as read.
///
/// # Returns
///
/// A result per page (a flagged empty result for each page when Shopify cannot be reached).
async fn match_all(raw: Vec<MatchInput>) -> HashMap<i64, MatchResult> {
    if !shopify_configured() {
        return raw
            .iter()
            .map(|i| (i.page, empty_result("Shopify belum dikonfigurasi", 0)))
            .collect();
    }
    let dates: Vec<&str> = raw.iter().map(|i| i.ship_date.as_str()).collect();
    let ship_date = pool_anchor_date(&dates, &today());
    let inputs: Vec<MatchInput> = raw
        .into_iter()
        .map(|mut i| {
            if i.ship_date.is_empty() {
                i.ship_date.clone_from(&ship_date);
            }
            i
        })
        .collect();
    match fetch_pool(&ship_date).await {
        Ok(pool) => match_on_pool(&pool, &inputs),
        Err(_) => inputs
            .iter()
            .map(|i| (i.page, empty_result("gagal menghubungi Shopify", 0)))
            .collect(),
    }
}

/// Re-matches one page from a phone number typed on its card (no network).
///
/// # Arguments
///
/// * `pool` - The orders.
/// * `input` - The label, its `phone_last4` from the typed number.
/// * `claimed` - Orders other pages of the batch already hold.
///
/// # Returns
///
/// The result; certain only when the typed digits match exactly.
fn match_manual_on(pool: &[PoolOrder], input: &MatchInput, claimed: &[String]) -> MatchResult {
    let idx = build_index(pool);
    let (ranked, rejected) = rank_candidates(input, &idx);
    let mut result = build_result(input, &idx, &ranked, rejected);
    if result.confidence == "certain" && result.legacy_id.as_ref().is_some_and(|id| claimed.contains(id)) {
        let choice = ranked.iter().position(|c| {
            let o = &pool[c.idx];
            !o.legacy_id.is_empty() && !claimed.contains(&o.legacy_id) && !o.fulfilled
        });
        if let Some(choice) = choice {
            let again = build_result(input, &idx, &promote(&ranked, choice), rejected);
            if again.confidence == "certain" {
                result = again;
            }
        }
    }
    if result.confidence == "certain" && !result.reasons.iter().any(|r| r == "HP-4 ✓") {
        return empty_result("nomor HP ini tidak cocok persis dengan order yang mirip", pool.len());
    }
    result
}

/// Recommendations for a card the person says is a Shopify order: the hard
/// gates become scores only, and a person picks.
///
/// # Arguments
///
/// * `pool` - The orders.
/// * `input` - The label.
/// * `pool_date` - The batch anchor.
///
/// # Returns
///
/// Up to six orders, most similar first.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    reason = "the similarity is a rounded percentage"
)]
fn suggest_on(pool: &[PoolOrder], input: &MatchInput, pool_date: &str) -> Vec<SuggestedOrder> {
    const MAX_SCORE: f64 = 4.0 + 4.0 + 3.0 + 1.5 + 1.0 + 1.0;
    let in_place = place_tokens(&input.dest_city);
    let anchor = [&input.label_date, &input.ship_date]
        .into_iter()
        .find(|s| !s.is_empty())
        .map_or(pool_date, String::as_str);
    let mut scored: Vec<(usize, f64, Vec<String>)> = Vec::new();
    for (i, o) in pool.iter().enumerate() {
        let mut score = 0.0;
        let mut reasons: Vec<String> = Vec::new();

        let name = name_similarity(&input.name, &o.ship_name);
        if name >= 1.0 {
            score += 4.0;
            reasons.push("nama sama".to_owned());
        } else if name >= 0.5 {
            score += 2.5;
            reasons.push("nama mirip".to_owned());
        }

        match phone_tail(&o.phone, &input.phone_last4) {
            Some(Tail::Exact) => {
                score += 4.0;
                reasons.push("HP-4 ✓".to_owned());
            }
            Some(Tail::Fuzzy) => {
                score += 2.0;
                reasons.push("HP-4 ~".to_owned());
            }
            None => {}
        }

        if !input.zip.is_empty() && !o.zip.is_empty() {
            if o.zip == input.zip {
                score += 3.0;
                reasons.push("kodepos".to_owned());
            } else if lev(&o.zip, &input.zip) <= 1 {
                score += 1.5;
                reasons.push("kodepos ~".to_owned());
            }
        }

        if !in_place.is_empty() && !o.place.is_empty() && place_agrees(&in_place, &place_tokens(&o.place)) {
            score += 1.5;
            reasons.push("kota".to_owned());
        }

        if score == 0.0 {
            continue;
        }
        if !anchor.is_empty() && within_window(&o.created_at, anchor) {
            score += 1.0;
            reasons.push("tanggal dekat".to_owned());
        }
        if !o.fulfilled {
            score += 1.0;
            reasons.push("belum terkirim".to_owned());
        }
        scored.push((i, score, reasons));
    }
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored
        .into_iter()
        .take(MAX_SUGGESTIONS)
        .map(|(i, score, reasons)| SuggestedOrder {
            order: to_alt(&pool[i], &reasons),
            similarity: (score / MAX_SCORE * 100.0 + 0.5).floor() as i64,
        })
        .collect()
}

/// Looks orders up by their code across the whole shop.
///
/// # Arguments
///
/// * `raw` - "8496" or "#8496".
///
/// # Returns
///
/// Up to eight orders.
///
/// # Errors
///
/// [`GqlError`] when Shopify refuses or fails.
async fn search_orders(raw: &str) -> Result<Vec<AltOrder>, GqlError> {
    if !shopify_configured() {
        return Ok(Vec::new());
    }
    let code: String = raw.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    if code.is_empty() {
        return Ok(Vec::new());
    }
    let vars = json!({ "q": format!("name:#{code} OR name:{code}") });
    let data = shopify_gql("ADMIN_API_KEY", SEARCH_QUERY, Some(&vars), 1, Duration::from_secs(15)).await?;
    Ok(data
        .pointer("/orders/edges")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|e| e.get("node"))
        .map(|node| to_alt(&pool_order(node), &[]))
        .collect())
}

// ───────────────────────────── fulfil ─────────────────────────────

/// A courier Shopify does not know: its name and public tracking page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Courier {
    /// `trackingInfo.company`.
    company: &'static str,
    /// The courier's public tracking page.
    url: &'static str,
}

/// J&T Express.
const JNT: Courier = Courier {
    company: "J&T Express",
    url: "https://jet.co.id/track",
};

/// Lion Parcel.
const LION: Courier = Courier {
    company: "Lion Parcel",
    url: "https://lionparcel.com/track/stt",
};

/// JNE.
const JNE: Courier = Courier {
    company: "JNE",
    url: "https://jne.co.id/tracking-package",
};

/// Whether `k` contains `word` as a whole word (JavaScript `\b`).
///
/// # Arguments
///
/// * `k` - Text.
/// * `word` - Word to find.
///
/// # Returns
///
/// `true` when found with word boundaries on both sides.
fn has_word(k: &str, word: &str) -> bool {
    let is_word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    k.match_indices(word).any(|(i, _)| {
        let before = k[..i].chars().next_back();
        let after = k[i + word.len()..].chars().next();
        !is_word(before) && !is_word(after)
    })
}

/// Finds the courier from the free text read on the label.
///
/// # Arguments
///
/// * `raw` - "J&T", "J&T Express", "JNE Express", …
///
/// # Returns
///
/// The courier, or `None` (not fulfilled automatically).
fn courier_tracking(raw: &str) -> Option<Courier> {
    let k = raw.trim().to_lowercase();
    match k.as_str() {
        "" => None,
        "j&t express" => Some(JNT),
        "lion parcel" => Some(LION),
        "jne" => Some(JNE),
        _ if k.contains("lion") => Some(LION),
        _ if k.contains("j&t") || k.contains("jnt") || k.contains("global jet") => Some(JNT),
        _ if has_word(&k, "jne") => Some(JNE),
        _ => None,
    }
}

/// Checks one item's shape (the screen can be bypassed).
///
/// # Arguments
///
/// * `awb` - Tracking number.
/// * `legacy_id` - Numeric order id.
///
/// # Returns
///
/// The trimmed `(awb, legacy_id)`.
///
/// # Errors
///
/// `missing_awb`, `invalid_awb` or `missing_order`.
fn validate(awb: &str, legacy_id: &str) -> Result<(String, String), &'static str> {
    let (awb, legacy_id) = (awb.trim(), legacy_id.trim());
    if awb.is_empty() {
        return Err("missing_awb");
    }
    let awb_len = awb.chars().count();
    if !(6..=40).contains(&awb_len) || !awb.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("invalid_awb");
    }
    if legacy_id.is_empty() || legacy_id.len() > 25 || !legacy_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("missing_order");
    }
    Ok((awb.to_owned(), legacy_id.to_owned()))
}

/// One fulfil request item that passed validation.
#[derive(Debug, Clone)]
struct Ready {
    /// Page number.
    page: i64,
    /// Numeric order id.
    legacy_id: String,
    /// Tracking number.
    awb: String,
    /// Courier.
    courier: Courier,
}

/// What a lookup found for one order.
#[derive(Debug, Clone)]
struct OrderTarget {
    /// "#8496".
    order_name: Option<String>,
    /// `displayFulfillmentStatus`.
    status: Option<String>,
    /// Open fulfilment orders.
    fulfillment_order_ids: Vec<String>,
}

/// Fetches the fulfilment orders of many orders, 20 per GraphQL request.
///
/// # Arguments
///
/// * `items` - Validated items (their ids are digits only).
///
/// # Returns
///
/// Target per page (`None` when the order does not exist).
///
/// # Errors
///
/// [`GqlError`] when a request fails.
async fn lookup_orders(items: &[Ready]) -> Result<HashMap<i64, Option<OrderTarget>>, GqlError> {
    let mut out = HashMap::new();
    for batch in items.chunks(LOOKUP_BATCH) {
        let body: Vec<String> = batch
            .iter()
            .enumerate()
            .map(|(j, it)| {
                format!(
                    "o{j}: order(id: \"gid://shopify/Order/{}\") {{\n          name\n          displayFulfillmentStatus\n          fulfillmentOrders(first: 10, query: \"status:open OR status:in_progress\") {{\n            edges {{ node {{ id }} }}\n          }}\n        }}",
                    it.legacy_id
                )
            })
            .collect();
        let query = format!("query BatchTargets {{\n{}\n}}", body.join("\n"));
        let data = shopify_gql("ADMIN_API_KEY", &query, None, 4, Duration::from_secs(25)).await?;
        for (j, it) in batch.iter().enumerate() {
            let target = data
                .get(format!("o{j}"))
                .filter(|n| !n.is_null())
                .map(|node| OrderTarget {
                    order_name: non_empty(node.get("name")),
                    status: non_empty(node.get("displayFulfillmentStatus")),
                    fulfillment_order_ids: node
                        .pointer("/fulfillmentOrders/edges")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e.pointer("/node/id").and_then(Value::as_str).map(str::to_owned))
                        .collect(),
                });
            out.insert(it.page, target);
        }
    }
    Ok(out)
}

/// Asks Shopify again whether each tracking number is on a live fulfilment.
///
/// # Arguments
///
/// * `items` - The items to verify.
///
/// # Returns
///
/// Proven or not, per page.
///
/// # Errors
///
/// [`GqlError`] when a request fails.
async fn verify_tracking(items: &[Ready]) -> Result<HashMap<i64, bool>, GqlError> {
    let mut out = HashMap::new();
    for batch in items.chunks(LOOKUP_BATCH) {
        let body: Vec<String> = batch
            .iter()
            .enumerate()
            .map(|(j, it)| {
                format!(
                    "v{j}: order(id: \"gid://shopify/Order/{}\") {{\n          fulfillments(first: 10) {{ status trackingInfo {{ number }} }}\n        }}",
                    it.legacy_id
                )
            })
            .collect();
        let query = format!("query VerifyTracking {{\n{}\n}}", body.join("\n"));
        let data = shopify_gql("ADMIN_API_KEY", &query, None, 4, Duration::from_secs(25)).await?;
        for (j, it) in batch.iter().enumerate() {
            let wanted = it.awb.to_uppercase();
            let proven = data
                .pointer(&format!("/v{j}/fulfillments"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .any(|f| {
                    f.get("status").and_then(Value::as_str) != Some("CANCELLED")
                        && f.get("trackingInfo")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .any(|t| match t.get("number") {
                                Some(Value::String(s)) => s.to_uppercase() == wanted,
                                Some(Value::Number(n)) => n.to_string().to_uppercase() == wanted,
                                _ => false,
                            })
                });
            out.insert(it.page, proven);
        }
    }
    Ok(out)
}

/// A successful fulfil outcome.
///
/// # Arguments
///
/// * `page` - Page number.
/// * `order_name` - "#8496".
/// * `courier` - Courier.
/// * `already` - The order was shipped before (or the first try did land).
///
/// # Returns
///
/// `{ page, ok: true, orderName, company, url, already? }`.
fn ok_outcome(page: i64, order_name: Option<&str>, courier: Courier, already: bool) -> Value {
    let mut v =
        json!({ "page": page, "ok": true, "orderName": order_name, "company": courier.company, "url": courier.url });
    if already {
        v["already"] = Value::Bool(true);
    }
    v
}

/// A failed fulfil outcome.
///
/// # Arguments
///
/// * `page` - Page number.
/// * `reason` - Machine code.
/// * `detail` - Optional detail.
///
/// # Returns
///
/// `{ page, ok: false, reason, detail? }`.
fn fail_outcome(page: i64, reason: &str, detail: Option<String>) -> Value {
    let mut v = json!({ "page": page, "ok": false, "reason": reason });
    if let Some(d) = detail {
        v["detail"] = Value::String(d);
    }
    v
}

/// Whether an outcome is a success.
///
/// # Arguments
///
/// * `v` - The outcome.
///
/// # Returns
///
/// Its `ok`.
fn is_ok(v: &Value) -> bool {
    v.get("ok").and_then(Value::as_bool) == Some(true)
}

/// Runs `fulfillmentCreate` for one order.
///
/// # Arguments
///
/// * `item` - The item.
/// * `ids` - Its open fulfilment orders.
/// * `notify` - E-mail the buyer.
///
/// # Returns
///
/// `Ok(true)` when created, `Ok(false)` with the user errors joined otherwise.
///
/// # Errors
///
/// [`GqlError`] when the call itself fails.
async fn create_fulfillment(item: &Ready, ids: &[String], notify: bool) -> Result<Result<(), String>, GqlError> {
    let vars = json!({
        "fulfillment": {
            "notifyCustomer": notify,
            "trackingInfo": { "company": item.courier.company, "number": item.awb, "url": item.courier.url },
            "lineItemsByFulfillmentOrder": ids.iter().map(|id| json!({ "fulfillmentOrderId": id })).collect::<Vec<_>>(),
        }
    });
    let payload = shopify_gql(
        "ADMIN_API_KEY",
        FULFILL_MUTATION,
        Some(&vars),
        4,
        Duration::from_secs(25),
    )
    .await?;
    let errors: Vec<&str> = payload
        .pointer("/fulfillmentCreate/userErrors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|e| e.get("message").and_then(Value::as_str).unwrap_or_default())
        .collect();
    if !errors.is_empty() {
        return Ok(Err(take_chars(&errors.join("; "), 200)));
    }
    if payload
        .pointer("/fulfillmentCreate/fulfillment/id")
        .is_none_or(Value::is_null)
    {
        return Ok(Err(String::new()));
    }
    Ok(Ok(()))
}

/// The first attempt for one item.
///
/// # Arguments
///
/// * `item` - The item.
/// * `target` - What the lookup found.
/// * `notify` - E-mail the buyer.
/// * `over_budget` - Whether the time budget is spent.
///
/// # Returns
///
/// The outcome.
async fn fulfill_one(item: Ready, target: Option<OrderTarget>, notify: bool, over_budget: bool) -> Value {
    let Some(target) = target else {
        return fail_outcome(item.page, "order_not_found", None);
    };
    if target.fulfillment_order_ids.is_empty() {
        if target.status.as_deref() == Some("FULFILLED") {
            return ok_outcome(item.page, target.order_name.as_deref(), item.courier, true);
        }
        return fail_outcome(item.page, "nothing_to_fulfill", target.order_name);
    }
    if over_budget {
        return fail_outcome(item.page, "out_of_time", None);
    }
    match create_fulfillment(&item, &target.fulfillment_order_ids, notify).await {
        Ok(Ok(())) => ok_outcome(item.page, target.order_name.as_deref(), item.courier, false),
        Ok(Err(detail)) => fail_outcome(item.page, "shopify_rejected", (!detail.is_empty()).then_some(detail)),
        Err(e) => fail_outcome(item.page, e.code_or_error(), None),
    }
}

impl GqlError {
    /// `shopify_forbidden` for access denied, `shopify_error` for anything else.
    ///
    /// # Returns
    ///
    /// The fulfil reason code.
    fn code_or_error(&self) -> &'static str {
        if matches!(self, Self::Forbidden(_)) {
            "shopify_forbidden"
        } else {
            "shopify_error"
        }
    }
}

/// The one retry of an item whose first attempt failed sporadically.
///
/// # Arguments
///
/// * `item` - The item.
/// * `target` - What the lookup found.
/// * `notify` - E-mail the buyer.
///
/// # Returns
///
/// The outcome.
async fn fulfill_retry(item: Ready, target: OrderTarget, notify: bool) -> Value {
    match create_fulfillment(&item, &target.fulfillment_order_ids, notify).await {
        Ok(Ok(())) => ok_outcome(item.page, target.order_name.as_deref(), item.courier, false),
        Ok(Err(detail)) => fail_outcome(item.page, "shopify_rejected", Some(detail)),
        Err(_) => fail_outcome(item.page, "shopify_error", None),
    }
}

/// Runs a job for every item, at most [`MUTATE_CONCURRENCY`] at once, keeping item order.
///
/// # Arguments
///
/// * `jobs` - One future per item.
///
/// # Returns
///
/// The outcomes in item order.
async fn run_limited<F>(jobs: Vec<F>) -> Vec<Value>
where
    F: Future<Output = Value> + Send + 'static,
{
    let gate = Arc::new(Semaphore::new(MUTATE_CONCURRENCY));
    let mut tasks = JoinSet::new();
    let total = jobs.len();
    for (i, job) in jobs.into_iter().enumerate() {
        let gate = Arc::clone(&gate);
        tasks.spawn(async move {
            let _permit = gate.acquire_owned().await;
            (i, job.await)
        });
    }
    let mut out = vec![Value::Null; total];
    while let Some(joined) = tasks.join_next().await {
        if let Ok((i, v)) = joined {
            out[i] = v;
        }
    }
    out
}

/// Marks many orders shipped: validation, one combined lookup per 20 orders,
/// three mutations at a time, one retry of sporadic failures, and a final
/// verification against Shopify's own state.
///
/// # Arguments
///
/// * `items` - `{ page, legacyId, awb, courier }` as sent.
/// * `notify` - E-mail the buyers.
///
/// # Returns
///
/// One outcome per item: refused items first, then the others in order.
#[allow(
    clippy::too_many_lines,
    reason = "kept as one piece to mirror the Next.js source step by step"
)]
async fn fulfill_many(items: &[Value], notify: bool) -> Vec<Value> {
    let started = Instant::now();
    let field = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut per_awb: HashMap<String, usize> = HashMap::new();
    let mut per_order: HashMap<String, usize> = HashMap::new();
    for x in items {
        *per_awb.entry(field(x, "awb").trim().to_uppercase()).or_default() += 1;
        *per_order.entry(field(x, "legacyId").trim().to_owned()).or_default() += 1;
    }

    let mut out: Vec<Value> = Vec::new();
    let mut ready: Vec<Ready> = Vec::new();
    for item in items {
        let page = page_of(item.get("page"));
        let Some(courier) = courier_tracking(&field(item, "courier")) else {
            out.push(fail_outcome(page, "unknown_courier", None));
            continue;
        };
        let (awb, legacy_id) = match validate(&field(item, "awb"), &field(item, "legacyId")) {
            Ok(v) => v,
            Err(reason) => {
                out.push(fail_outcome(page, reason, None));
                continue;
            }
        };
        if per_awb.get(&awb.to_uppercase()).copied().unwrap_or(0) > 1 {
            out.push(fail_outcome(page, "duplicate_awb", None));
            continue;
        }
        if per_order.get(&legacy_id).copied().unwrap_or(0) > 1 {
            out.push(fail_outcome(page, "duplicate_order", None));
            continue;
        }
        ready.push(Ready {
            page,
            legacy_id,
            awb,
            courier,
        });
    }
    if ready.is_empty() {
        return out;
    }

    let targets = match lookup_orders(&ready).await {
        Ok(t) => t,
        Err(e) => {
            out.extend(ready.iter().map(|it| fail_outcome(it.page, e.code_or_error(), None)));
            return out;
        }
    };

    let first: Vec<_> = ready
        .iter()
        .map(|it| {
            let target = targets.get(&it.page).cloned().flatten();
            let over = started.elapsed() > FULFILL_BUDGET;
            fulfill_one(it.clone(), target, notify, over)
        })
        .collect();
    let results = run_limited(first).await;
    let mut by_page: Vec<(i64, Value)> = Vec::new();
    for v in results {
        let page = page_of(v.get("page"));
        match by_page.iter_mut().find(|(p, _)| *p == page) {
            Some(entry) => entry.1 = v,
            None => by_page.push((page, v)),
        }
    }

    // Sporadic failures are retried once here, not left to the person.
    let retry: Vec<_> = ready
        .iter()
        .filter(|it| {
            by_page.iter().find(|(p, _)| *p == it.page).is_some_and(|(_, h)| {
                !is_ok(h)
                    && matches!(
                        h.get("reason").and_then(Value::as_str),
                        Some("shopify_error" | "shopify_rejected")
                    )
                    && started.elapsed() < FULFILL_BUDGET
            })
        })
        .filter_map(|it| {
            targets
                .get(&it.page)
                .cloned()
                .flatten()
                .map(|t| fulfill_retry(it.clone(), t, notify))
        })
        .collect();
    if !retry.is_empty() {
        for v in run_limited(retry).await {
            let page = page_of(v.get("page"));
            if let Some(entry) = by_page.iter_mut().find(|(p, _)| *p == page) {
                entry.1 = v;
            }
        }
    }

    // The only final word is Shopify's own state.
    if let Ok(proof) = verify_tracking(&ready).await {
        for it in &ready {
            let proven = proof.get(&it.page) == Some(&true);
            let Some(entry) = by_page.iter_mut().find(|(p, _)| *p == it.page) else {
                continue;
            };
            if is_ok(&entry.1) && !proven {
                entry.1 = fail_outcome(it.page, "verify_missing", None);
            } else if !is_ok(&entry.1) && proven {
                let name = targets
                    .get(&it.page)
                    .and_then(Option::as_ref)
                    .and_then(|t| t.order_name.clone());
                entry.1 = ok_outcome(it.page, name.as_deref(), it.courier, true);
            }
        }
    }

    out.extend(by_page.into_iter().map(|(_, v)| v));
    out
}

// ───────────────────────────── omnichannel ─────────────────────────────

/// Base address of the omnichannel API.
///
/// # Returns
///
/// The production omnichannel (`OMNICHANNEL_API_URL` is not set on Vercel either).
fn omni_base() -> String {
    "https://api.treelogy-services.my.id".to_owned()
}

/// Whether the omnichannel secret is configured (at least 24 characters).
///
/// # Returns
///
/// `true` when tracking can be forwarded.
pub(super) fn omni_configured() -> bool {
    std::env::var("OMNICHANNEL_TRACKING_SECRET").is_ok_and(|s| s.chars().count() >= 24)
}

/// Forwards tracking numbers of WA orders to the omnichannel, which matches
/// them to open WA orders by phone and reports per item.
///
/// # Arguments
///
/// * `items` - `{ ref, awb, courier, phone, name }` each.
/// * `by` - Who did it, for the omnichannel's log.
///
/// # Returns
///
/// `{ results, attached }` as the omnichannel answered.
///
/// # Errors
///
/// The failure as text (network, or the omnichannel's `error`, or `omnichannel menjawab <status>`).
pub(super) async fn push_manual_tracking(items: &[Value], by: &str) -> Result<Value, String> {
    let secret = std::env::var("OMNICHANNEL_TRACKING_SECRET").unwrap_or_default();
    let response = http()
        .post(format!("{}/api/manual-tracking", omni_base()))
        .bearer_auth(secret)
        .timeout(Duration::from_secs(25))
        .json(&json!({ "items": items, "by": by }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let results = body.get("results").filter(|r| !r.is_null()).cloned();
    match results {
        Some(results) if status.is_success() => {
            let attached = match body.get("attached") {
                Some(Value::Number(n)) => Value::Number(n.clone()),
                Some(Value::String(s)) => s.trim().parse::<f64>().ok().map_or(Value::Null, |f| json!(f)),
                Some(Value::Null) | None => json!(0),
                Some(_) => Value::Null,
            };
            Ok(json!({ "results": results, "attached": attached }))
        }
        _ => Err(body
            .get("error")
            .and_then(Value::as_str)
            .filter(|e| !e.is_empty())
            .map_or_else(|| format!("omnichannel menjawab {}", status.as_u16()), str::to_owned)),
    }
}

/// Courier code of a blast's tracking number: from the number's shape, then
/// from the template name.
///
/// # Arguments
///
/// * `awb` - Tracking number.
/// * `template_name` - Qontak template name (`blast_resi_lion`, …).
///
/// # Returns
///
/// `"lion"`, `"jnt"`, `"jne"`, or `None`.
#[allow(dead_code, reason = "called by wa.rs when a blast starts")]
pub(super) fn courier_of(awb: &str, template_name: &str) -> Option<&'static str> {
    let a = awb.to_uppercase();
    let b = a.as_bytes();
    let lion = b.len() >= 14
        && b[..2].iter().all(u8::is_ascii_digit)
        && &b[2..4] == b"LP"
        && b[4..].iter().all(u8::is_ascii_digit);
    if lion {
        return Some("lion");
    }
    let jnt = b.len() == 12 && b[0] == b'J' && b[1].is_ascii_uppercase() && b[2..].iter().all(u8::is_ascii_digit);
    if jnt {
        return Some("jnt");
    }
    let t = template_name.to_lowercase();
    if t.contains("lion") {
        Some("lion")
    } else if t.contains("jnt") || t.contains("j&t") {
        Some("jnt")
    } else if t.contains("jne") {
        Some("jne")
    } else {
        None
    }
}

// ───────────────────────────── routes ─────────────────────────────

/// The Receipt Sales routes.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/receipt-sales/match", post(match_route))
        .route("/api/receipt-sales/fulfill", post(fulfill_route))
        .route("/api/receipt-sales/omni-tracking", post(omni_route))
        .route(
            "/api/receipt-sales/extract",
            // A little above the file limit, so the route itself answers `file_too_large`.
            post(extract_route).layer(DefaultBodyLimit::max(MAX_PDF_BYTES + 64 * 1024)),
        )
}

/// A JSON answer with status 200.
///
/// # Arguments
///
/// * `body` - The body.
///
/// # Returns
///
/// The response.
fn ok(body: Value) -> Response {
    reply(StatusCode::OK, body)
}

/// The match route's failure answer.
///
/// # Arguments
///
/// * `e` - What went wrong.
///
/// # Returns
///
/// `shopify_forbidden` (403) or `shopify_failed` (502).
fn match_failure(e: &GqlError) -> Response {
    if matches!(e, GqlError::Forbidden(_)) {
        error(StatusCode::FORBIDDEN, "shopify_forbidden")
    } else {
        error(StatusCode::BAD_GATEWAY, "shopify_failed")
    }
}

/// `POST /api/receipt-sales/match`: warm the pool, suggest, search, re-match
/// one page manually, or match a batch.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`receipt.view`).
/// * `body` - `{ warm, shipDate } | { suggest } | { search } | { manual } | { inputs }`.
///
/// # Returns
///
/// The Next.js answer for each mode, or an error code.
#[allow(
    clippy::too_many_lines,
    reason = "kept as one piece to mirror the Next.js source step by step"
)]
async fn match_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = guard(&state, &caller, "receipt.view").await {
        return denied;
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };

    if body.get("warm").is_some_and(truthy)
        && let Some(ship_date) = body.get("shipDate").and_then(Value::as_str)
    {
        return ok(json!({ "warmed": warm_pool(ship_date).await }));
    }

    let configured = shopify_configured();
    let s = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or_default().to_owned();

    if let Some(suggest) = body.get("suggest").filter(|v| truthy(v)) {
        let inp = suggest.get("input").filter(|v| truthy(v));
        let Some(inp) = inp.filter(|i| is_integer(i.get("page"))) else {
            return error(StatusCode::BAD_REQUEST, "invalid_input");
        };
        if !configured {
            return error(StatusCode::SERVICE_UNAVAILABLE, "shopify_not_configured");
        }
        let last4 = s(inp.get("phoneLast4"));
        let input = MatchInput {
            page: page_of(inp.get("page")),
            name: s(inp.get("name")),
            zip: s(inp.get("zip")),
            phone_last4: if (3..=4).contains(&last4.len()) && last4.bytes().all(|b| b.is_ascii_digit()) {
                last4
            } else {
                String::new()
            },
            ship_date: s(inp.get("shipDate")),
            dest_city: s(inp.get("destCity")),
            label_date: s(inp.get("labelDate")),
        };
        let pool_date = s(suggest.get("poolDate"));
        let date = [&pool_date, &input.ship_date]
            .into_iter()
            .find(|d| !d.is_empty())
            .cloned()
            .unwrap_or_else(today);
        return match fetch_pool(&date).await {
            Ok(pool) => ok(json!({ "orders": suggest_on(&pool, &input, &pool_date) })),
            Err(e) => match_failure(&e),
        };
    }

    if let Some(search) = body.get("search").filter(|v| truthy(v)) {
        let q = take_chars(search.get("q").and_then(Value::as_str).unwrap_or_default().trim(), 40);
        if q.is_empty() {
            return ok(json!({ "orders": [] }));
        }
        if !configured {
            return error(StatusCode::SERVICE_UNAVAILABLE, "shopify_not_configured");
        }
        return match search_orders(&q).await {
            Ok(orders) => ok(json!({ "orders": orders })),
            Err(e) => match_failure(&e),
        };
    }

    if let Some(manual) = body.get("manual").filter(|v| truthy(v)) {
        let inp = manual.get("input").filter(|v| truthy(v));
        let valid = inp.is_some_and(|i| {
            is_integer(i.get("page"))
                && ["name", "zip", "shipDate", "phoneLast4"]
                    .iter()
                    .all(|k| i.get(*k).is_some_and(Value::is_string))
                && i.get("phoneLast4")
                    .and_then(Value::as_str)
                    .is_some_and(|p| p.len() == 4 && p.bytes().all(|b| b.is_ascii_digit()))
        });
        let Some(inp) = inp.filter(|_| valid) else {
            return error(StatusCode::BAD_REQUEST, "invalid_input");
        };
        if !configured {
            return error(StatusCode::SERVICE_UNAVAILABLE, "shopify_not_configured");
        }
        let claimed: Vec<String> = manual
            .get("claimed")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .take(300)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let pool_date = s(manual.get("poolDate"));
        let mut input = MatchInput::from_value(inp);
        let anchor = [&pool_date, &input.ship_date]
            .into_iter()
            .find(|d| !d.is_empty())
            .cloned()
            .unwrap_or_else(today);
        if input.ship_date.is_empty() {
            input.ship_date.clone_from(&anchor);
        }
        return match fetch_pool(&anchor).await {
            Ok(pool) => ok(json!({ "match": match_manual_on(&pool, &input, &claimed) })),
            Err(e) => match_failure(&e),
        };
    }

    let inputs: Vec<MatchInput> = body
        .get("inputs")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(MatchInput::from_value).collect())
        .unwrap_or_default();
    if inputs.is_empty() {
        return ok(json!({ "matches": {} }));
    }
    if inputs.len() > MAX_MATCH_INPUTS {
        return error(StatusCode::BAD_REQUEST, "too_many_pages");
    }
    if !configured {
        return error(StatusCode::SERVICE_UNAVAILABLE, "shopify_not_configured");
    }
    let results = match_all(inputs).await;
    let mut matches = Map::new();
    for (page, m) in results {
        matches.insert(page.to_string(), serde_json::to_value(m).unwrap_or(Value::Null));
    }
    ok(json!({ "matches": matches }))
}

/// JavaScript truthiness of a JSON value.
///
/// # Arguments
///
/// * `v` - The value.
///
/// # Returns
///
/// `false` for `null`, `false`, `0` and `""`.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `POST /api/receipt-sales/fulfill`: marks Shopify orders shipped with their
/// tracking number (and e-mails buyers only when asked).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`receipt.fulfill`).
/// * `body` - `{ items: [{ page, legacyId, awb, courier }], notifyCustomer? }`.
///
/// # Returns
///
/// `{ results, sent, failed }`, or an error code.
async fn fulfill_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = guard(&state, &caller, "receipt.fulfill").await {
        return denied;
    }
    if !shopify_configured() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "shopify_not_configured");
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let items = body.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    if items.is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    if items.len() > MAX_FULFILL_ITEMS {
        return error(StatusCode::BAD_REQUEST, "too_many_pages");
    }
    let notify = body.get("notifyCustomer") == Some(&Value::Bool(true));
    let results = fulfill_many(&items, notify).await;
    let sent = results.iter().filter(|r| is_ok(r)).count();
    let failed = results.len() - sent;
    ok(json!({ "results": results, "sent": sent, "failed": failed }))
}

/// `POST /api/receipt-sales/omni-tracking`: attaches WhatsApp-order tracking in the omnichannel.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`receipt.view`).
/// * `body` - `{ items: [{ ref, awb, courier, phone, name }] }`.
///
/// # Returns
///
/// `{ results, attached }`, or an error code.
async fn omni_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let who = match guard(&state, &caller, "receipt.view").await {
        Ok(who) => who,
        Err(denied) => return denied,
    };
    if !omni_configured() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "omni_not_configured");
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let raw = body.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let items: Vec<Value> = raw
        .iter()
        .take(MAX_OMNI_ITEMS)
        .filter_map(|x| {
            let courier = text(x, "courier").to_lowercase();
            let awb = text(x, "awb").trim().to_uppercase();
            let phone = text(x, "phone").trim().to_owned();
            if awb.is_empty() || phone.is_empty() || !["lion", "jnt", "jne"].contains(&courier.as_str()) {
                return None;
            }
            Some(json!({
                "ref": take_chars(&text(x, "ref"), 40),
                "awb": awb,
                "courier": courier,
                "phone": phone,
                "name": take_chars(&text(x, "name"), 120),
            }))
        })
        .collect();
    if items.is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_input");
    }
    let by = [&who.name, &who.email]
        .into_iter()
        .find(|s| !s.is_empty())
        .map_or("Receipt Sales", String::as_str)
        .to_owned();
    match push_manual_tracking(&items, &by).await {
        Ok(answer) => ok(answer),
        Err(detail) => {
            tracing::error!(%detail, "receipt omni-tracking failed");
            reply(
                StatusCode::BAD_GATEWAY,
                json!({ "error": "omni_failed", "detail": detail }),
            )
        }
    }
}

/// Percent-encodes an object path, keeping its slashes.
///
/// # Arguments
///
/// * `path` - Object path.
///
/// # Returns
///
/// The encoded path.
fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// Takes a staged PDF out of the temporary bucket and deletes it, whatever happens.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `path` - Object path (already checked to be the caller's).
///
/// # Returns
///
/// The file.
///
/// # Errors
///
/// The response to send: `unavailable` (503), `not_found` (404) or `file_too_large` (413).
async fn take_staged(state: &AppState, path: &str) -> Result<Bytes, Response> {
    let Some(key) = state.config.service_role_key.clone() else {
        return Err(error(StatusCode::SERVICE_UNAVAILABLE, "unavailable"));
    };
    let base = format!("{}/storage/v1/object/{TEMP_BUCKET}", state.config.supabase_url);
    let downloaded = http()
        .get(format!("{base}/{}", encode_path(path)))
        .header("apikey", &key)
        .bearer_auth(&key)
        .timeout(Duration::from_secs(25))
        .send()
        .await;
    let result = match downloaded {
        Ok(response) if response.status().is_success() => match response.bytes().await {
            Ok(bytes) if bytes.len() > MAX_PDF_BYTES => Err(error(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large")),
            Ok(bytes) => Ok(bytes),
            Err(_) => Err(error(StatusCode::NOT_FOUND, "not_found")),
        },
        _ => Err(error(StatusCode::NOT_FOUND, "not_found")),
    };
    // The bucket is a stopover, not an archive: delete in every case.
    if let Err(failure) = http()
        .delete(&base)
        .header("apikey", &key)
        .bearer_auth(&key)
        .timeout(Duration::from_secs(10))
        .json(&json!({ "prefixes": [path] }))
        .send()
        .await
    {
        tracing::warn!(%failure, "staged receipt PDF not deleted; the cleanup job will");
    }
    result
}

/// `POST /api/receipt-sales/extract?start=`: the server-side PDF text fallback.
///
/// The file arrives as the body, or as `{ path }` in the caller's folder of the
/// temporary bucket (taken out and deleted here). The text is read by the web
/// server on this machine (`/internal/pdf-text`), which runs the Next.js
/// route's own code (pdf.js and `lib/receipt`), so both apps read a label
/// identically. Its answer is passed through as it is.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`receipt.view`).
/// * `query` - `?start=`: page number of the file's first page.
/// * `headers` - Request headers (the content type decides the variant).
/// * `body` - The PDF, or `{ path }`.
///
/// # Returns
///
/// `{ pages, textPages, rows, awbs }`, or an error code (`pdf_unreadable`,
/// `needs_ocr`, `unavailable`, ...).
async fn extract_route(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(denied) = guard(&state, &caller, "receipt.view").await {
        return denied;
    }
    let Some(session) = caller.0.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let json_body = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.contains("application/json"));

    let pdf = if json_body {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let path = parsed.get("path").and_then(Value::as_str).unwrap_or_default();
        if path.is_empty() || !path.starts_with(&format!("{}/", session.user_id)) || path.contains("..") {
            return error(StatusCode::BAD_REQUEST, "invalid_path");
        }
        match take_staged(&state, path).await {
            Ok(bytes) => bytes,
            Err(response) => return response,
        }
    } else {
        if body.is_empty() {
            return error(StatusCode::BAD_REQUEST, "invalid_input");
        }
        if body.len() > MAX_PDF_BYTES {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large");
        }
        body
    };
    let start = query
        .get("start")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(1);
    read_pdf_text(pdf, start).await
}

/// Sends a PDF to the web server's text reader and passes its answer on.
///
/// # Arguments
///
/// * `pdf` - The file.
/// * `start` - Page number of its first page.
///
/// # Returns
///
/// The reader's answer and status, or 503 `unavailable` when it cannot be reached.
async fn read_pdf_text(pdf: Bytes, start: i64) -> Response {
    let base = env("HRIS_WEB_URL").unwrap_or_else(|| "http://127.0.0.1:3460".to_owned());
    let answered = http()
        .post(format!(
            "{}/internal/pdf-text?start={start}",
            base.trim_end_matches('/')
        ))
        .header(header::CONTENT_TYPE, "application/pdf")
        .timeout(Duration::from_secs(280))
        .body(pdf)
        .send()
        .await;
    let response = match answered {
        Ok(response) => response,
        Err(failure) => {
            tracing::error!(%failure, "[receipt/extract] PDF reader unreachable");
            return error(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
        }
    };
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    match response.json::<Value>().await {
        Ok(body) if status != StatusCode::NOT_FOUND => reply(status, body),
        _ => {
            tracing::error!(%status, "[receipt/extract] PDF reader gave no usable answer");
            error(StatusCode::SERVICE_UNAVAILABLE, "unavailable")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pool order for the tests.
    fn order(
        name: &str,
        legacy: &str,
        created: &str,
        ship: &str,
        zip: &str,
        phone: &str,
        fulfilled: bool,
    ) -> PoolOrder {
        PoolOrder {
            order_name: name.to_owned(),
            legacy_id: legacy.to_owned(),
            created_at: created.to_owned(),
            ship_name: ship.to_owned(),
            address: format!("Jl. X, Sleman, DI Yogyakarta, {zip}"),
            city: "Sleman".to_owned(),
            zip: zip.to_owned(),
            phone: phone.to_owned(),
            fulfilled,
            place: "Sleman DI Yogyakarta".to_owned(),
        }
    }

    /// A label for the tests.
    fn label(page: i64, name: &str, zip: &str, last4: &str) -> MatchInput {
        MatchInput {
            page,
            name: name.to_owned(),
            zip: zip.to_owned(),
            phone_last4: last4.to_owned(),
            ship_date: "2026-12-10".to_owned(),
            dest_city: String::new(),
            label_date: String::new(),
        }
    }

    /// Names: honorifics drop out, a single token never wins a longer name, typos pass only loosely.
    #[test]
    fn names_agree_as_in_next() {
        assert_eq!(name_tokens("IBU Sylvi  sylvi-K"), vec!["sylvi".to_owned()]);
        assert!(name_agrees("NURHIDAYATI ENDAH PUSPITA SARI", "Nurhidayati Endah"));
        assert!(!name_agrees("IBU SYLVI", "Sylvi Karyono"));
        assert!(name_agrees("Sylvi", "SYLVI"));
        assert!(!name_agrees("BACTHIAR", "Bachtiar"));
        assert!(name_loose_agrees("BACTHIAR", "Bachtiar"));
        assert!(name_loose_agrees("DEW SARTIKA", "Dewi Sartika"));
        assert!(!name_loose_agrees("Budi Santoso", "Sari Wulandari"));
        assert!((name_similarity("Budi", "Budi Santoso") - 1.0).abs() < f64::EPSILON);
    }

    /// Places: filler words drop, synonyms meet, one typo is tolerated on long names.
    #[test]
    fn places_agree() {
        assert_eq!(
            place_tokens("KOTA Jogja, Kab. Sleman"),
            vec!["yogyakarta".to_owned(), "sleman".to_owned()]
        );
        assert!(place_agrees(
            &place_tokens("Slemam"),
            &place_tokens("Sleman DI Yogyakarta")
        ));
        assert!(!place_agrees(&place_tokens("Medan"), &place_tokens("Sleman")));
    }

    /// Phone tails and neighbours.
    #[test]
    fn phone_tails_and_neighbours() {
        assert_eq!(phone_tail("+62 812-3456-7890", "7890"), Some(Tail::Exact));
        assert_eq!(phone_tail("081234567891", "7890"), Some(Tail::Fuzzy));
        assert_eq!(phone_tail("081234567891", "12"), None);
        assert_eq!(phone_tail("", "7890"), None);
        let n = digit_neighbors("12");
        assert_eq!(n.len(), 19);
        assert_eq!(n[0], "12");
        assert_eq!(n[1], "02");
        assert!(n.contains(&"19".to_owned()));
    }

    /// Phone numbers of buyers abroad get their country code.
    #[test]
    fn country_codes() {
        assert_eq!(with_country_code("8627 1943", "sg"), "+6586271943");
        assert_eq!(with_country_code("6586271943", "SG"), "+6586271943");
        assert_eq!(with_country_code("0812345678", "ID"), "0812345678");
        assert_eq!(with_country_code("+65 8627", "SG"), "+65 8627");
        assert_eq!(with_country_code("0412 345 678", "AU"), "+61412345678");
        assert_eq!(with_country_code("12345", "XX"), "12345");
    }

    /// The anchor date: the most frequent date, trusted near today or by majority.
    #[test]
    fn anchor_date() {
        let today = "2026-12-14";
        assert_eq!(
            pool_anchor_date(&["2026-12-10", "2026-12-10", "2026-12-11"], today),
            "2026-12-10"
        );
        assert_eq!(pool_anchor_date(&["", ""], today), today);
        assert_eq!(pool_anchor_date(&["2023-04-20", "", ""], today), today);
        assert_eq!(pool_anchor_date(&["2023-04-20", "2023-04-20", ""], today), "2023-04-20");
        assert_eq!(pool_anchor_date(&["2027-01-30", "2026-12-12"], today), "2026-12-12");
    }

    /// The print-date window.
    #[test]
    fn window() {
        assert!(within_window("2026-12-08T10:00:00Z", "2026-12-10"));
        assert!(!within_window("2026-12-01T10:00:00Z", "2026-12-10"));
        assert!(!within_window("2026-12-12T10:00:00Z", "2026-12-10"));
        assert!(within_window("2026-12-01T10:00:00Z", "10/12/2026"));
    }

    /// Couriers from free text, JNE only as a whole word.
    #[test]
    fn couriers() {
        assert_eq!(courier_tracking("J&T"), Some(JNT));
        assert_eq!(courier_tracking("Global Jet Express"), Some(JNT));
        assert_eq!(courier_tracking(" Lion Parcel "), Some(LION));
        assert_eq!(courier_tracking("JNE Express"), Some(JNE));
        assert_eq!(courier_tracking("ajnex"), None);
        assert_eq!(courier_tracking(""), None);
        assert_eq!(courier_of("12LP1234567890", ""), Some("lion"));
        assert_eq!(courier_of("JD0123456789", ""), Some("jnt"));
        assert_eq!(courier_of("CGK123", "blast_resi_jne"), Some("jne"));
        assert_eq!(courier_of("CGK123", "promo"), None);
    }

    /// Fulfil items are checked on the server.
    #[test]
    fn fulfil_validation() {
        assert_eq!(
            validate(" JD0123456789 ", "123"),
            Ok(("JD0123456789".to_owned(), "123".to_owned()))
        );
        assert_eq!(validate("", "1"), Err("missing_awb"));
        assert_eq!(validate("AB 12345", "1"), Err("invalid_awb"));
        assert_eq!(validate("ABC12", "1"), Err("invalid_awb"));
        assert_eq!(validate("ABC123", "#12"), Err("missing_order"));
        assert_eq!(validate("ABC123", ""), Err("missing_order"));
    }

    /// Ranking: an exact phone tail plus the name is certain; a contradicting phone is rejected by the gate.
    #[test]
    fn ranking_and_gates() {
        let pool = vec![
            order(
                "#2",
                "2",
                "2026-12-09T08:00:00Z",
                "Budi Santoso",
                "55281",
                "081200001234",
                false,
            ),
            order(
                "#1",
                "1",
                "2026-12-01T08:00:00Z",
                "Budi Santoso",
                "55281",
                "081299995678",
                true,
            ),
        ];
        let out = match_on_pool(&pool, &[label(1, "BUDI SANTOSO", "55281", "1234")]);
        let m = &out[&1];
        assert_eq!(m.confidence, "certain");
        assert_eq!(m.order_name.as_deref(), Some("#2"));
        assert!(m.reasons.contains(&"HP-4 ✓".to_owned()));
        assert!(m.reasons.contains(&"nama×2".to_owned()));
        assert!(m.alternates.is_empty(), "the other order fails the phone gate");

        let out = match_on_pool(&pool, &[label(1, "Sari", "99999", "0000")]);
        assert_eq!(out[&1].confidence, "low");
        assert_eq!(out[&1].flag.as_deref(), Some("tidak ada order yang cocok"));
    }

    /// Two identical labels of a repeat buyer are spread over the buyer's two orders.
    #[test]
    fn twins_are_spread() {
        let pool = vec![
            order(
                "#11",
                "11",
                "2026-12-09T09:00:00Z",
                "Dewi Lestari",
                "55281",
                "081200001234",
                false,
            ),
            order(
                "#10",
                "10",
                "2026-12-09T08:00:00Z",
                "Dewi Lestari",
                "55281",
                "081200001234",
                false,
            ),
        ];
        let inputs = [
            label(3, "DEWI LESTARI", "55281", "1234"),
            label(4, "DEWI LESTARI", "55281", "1234"),
        ];
        let out = match_on_pool(&pool, &inputs);
        assert_eq!(out[&3].legacy_id.as_deref(), Some("11"));
        assert_eq!(out[&4].legacy_id.as_deref(), Some("10"));
        assert_eq!(out[&3].twin_pages, vec![3, 4]);
        assert_eq!(out[&4].twin_pages, vec![3, 4]);
        assert_eq!(out[&3].confidence, "certain");
    }

    /// A manual match is certain only on the typed digits, and avoids claimed orders.
    #[test]
    fn manual_match() {
        let pool = vec![
            order(
                "#11",
                "11",
                "2026-12-09T09:00:00Z",
                "Dewi Lestari",
                "55281",
                "081200001234",
                false,
            ),
            order(
                "#10",
                "10",
                "2026-12-09T08:00:00Z",
                "Dewi Lestari",
                "55281",
                "081200001234",
                false,
            ),
        ];
        let m = match_manual_on(&pool, &label(5, "Dewi Lestari", "55281", "1234"), &["11".to_owned()]);
        assert_eq!(m.legacy_id.as_deref(), Some("10"));
        let none = match_manual_on(&pool[..1], &label(5, "Dewi Lestari", "55281", ""), &[]);
        assert_eq!(
            none.flag.as_deref(),
            Some("nomor HP ini tidak cocok persis dengan order yang mirip")
        );
    }

    /// Recommendations score loosely and report a percentage.
    #[test]
    fn suggestions() {
        let pool = vec![order(
            "#1",
            "1",
            "2026-12-09T08:00:00Z",
            "Budi Santoso",
            "55281",
            "081200001234",
            false,
        )];
        let s = suggest_on(&pool, &label(1, "Budi", "55282", "1234"), "2026-12-10");
        assert_eq!(s.len(), 1);
        // nama sama 4 + HP 4 + kodepos ~ 1.5 + tanggal dekat 1 + belum terkirim 1 = 11.5 of 14.5 → 79.
        assert_eq!(s[0].similarity, 79);
        assert_eq!(
            s[0].order.reasons,
            vec!["nama sama", "HP-4 ✓", "kodepos ~", "tanggal dekat", "belum terkirim"]
        );
    }

    /// Paths are encoded but keep their folders.
    #[test]
    fn paths_encode() {
        assert_eq!(encode_path("a b/c#d.pdf"), "a%20b/c%23d.pdf");
    }
}
