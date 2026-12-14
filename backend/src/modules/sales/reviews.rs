//! Review Marketplace (`/api/tokopedia-reviews/*`): the product map, the review
//! ledger, the pull button, the laptop puller's ingest path and product
//! discovery.
//!
//! | Route | Method | Who |
//! |---|---|---|
//! | `/api/tokopedia-reviews` | GET | `reviews.view` |
//! | `/api/tokopedia-reviews/products` | POST · PATCH · DELETE | `reviews.manage` |
//! | `/api/tokopedia-reviews/export` | POST · DELETE | `reviews.view` |
//! | `/api/tokopedia-reviews/pull` | POST | `reviews.pull` (force: `reviews.manage`) |
//! | `/api/tokopedia-reviews/ingest` | POST | Bearer `TOKOPEDIA_INGEST_SECRET` |
//! | `/api/tokopedia-reviews/products/discover` | POST | Bearer `TOKOPEDIA_INGEST_SECRET` |
//!
//! Everything that touches the database is a `hris.reviews_*` function
//! (migration 0106). The user routes run them as the caller; the two machine
//! routes have no user and go through `hris.reviews_job` as the API's own role.
//!
//! The pull and the ingest store run in a detached task with the Next.js time
//! budgets (240 s). Next.js allowed these routes 300 s; when the global request
//! timeout answers first, the run still completes and is recorded, it is only
//! the HTTP answer that is lost.

use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use axum::{
    Extension, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::{get, post},
};
use bytes::Bytes;
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::task::JoinSet;

use super::common::{GqlError, env, guard, http, iso_datetime, now_ms, shopify_gql};
use crate::{
    compat::{answer, error, fail, reply, run},
    routes::Caller,
    state::AppState,
};

/// Default hours between successful runs (`DEFAULT_MIN_INTERVAL_HOURS`).
const DEFAULT_MIN_INTERVAL_HOURS: f64 = 168.0;

/// The public review endpoint the product pages of tokopedia.com use.
const GQL_URL: &str = "https://gql.tokopedia.com/graphql/productReviewList";

/// Reviews per page.
const PAGE_LIMIT: u32 = 50;

/// Shortest pause between two requests.
const PAUSE_MIN_MS: u64 = 3_000;

/// Longest pause between two requests.
const PAUSE_MAX_MS: u64 = 7_000;

/// Limit for one Tokopedia request.
const FETCH_TIMEOUT_MS: u64 = 30_000;

/// Most pages of one product in one run.
const MAX_PAGES_PER_PRODUCT: u32 = 12;

/// Time budget of one pull (leaves room to store and close the run).
const PULL_BUDGET_MS: u64 = 240_000;

/// Time budget for copying photos in one store.
const PHOTO_BUDGET_MS: u64 = 240_000;

/// Limit for downloading one photo.
const PHOTO_TIMEOUT_MS: u64 = 15_000;

/// Reviews whose photos are copied at the same time.
const PHOTO_PARALLEL: usize = 5;

/// The public bucket the photos are copied to.
const PHOTO_BUCKET: &str = "review-photos";

/// Shopee's image CDN (`images` holds file hashes, not URLs).
const SHOPEE_IMG: &str = "https://down-id.img.susercontent.com/file/";

/// Most raw reviews one ingest "finish" may carry.
const MAX_INGEST_REVIEWS: usize = 20_000;

/// Most products one discovery may carry.
const MAX_DISCOVER: usize = 300;

/// Shopify title words that must appear in the marketplace title to map it.
const MATCH_THRESHOLD: f64 = 0.6;

/// Body limit of the ingest route (a first run can carry thousands of reviews).
const INGEST_BODY_BYTES: usize = 16 * 1024 * 1024;

/// The statement of every machine path.
const JOB_SQL: &str = "select hris.reviews_job($1)::text";

/// The review query, field list as verified in the Next.js app (`shopName` breaks it).
const QUERY: &str = r"
query productReviewList($productID: String!, $page: Int!, $limit: Int!, $sortBy: String, $filterBy: String) {
  productrevGetProductReviewList(productID: $productID, page: $page, limit: $limit, sortBy: $sortBy, filterBy: $filterBy) {
    totalReviews
    hasNext
    list {
      feedbackID
      message
      productRating
      reviewCreateTime
      variantName
      isAnonymous
      user { fullName }
      reviewResponse { message }
      imageAttachments { imageUrl }
    }
  }
}";

/// The shop's products, for discovery.
const SHOPIFY_PRODUCTS: &str = r"query Produk($c: String) {
  products(first: 100, after: $c) {
    pageInfo { hasNextPage endCursor }
    edges { node { title handle status } }
  }
}";

/// Routes of the review screen.
///
/// # Returns
///
/// A router.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/tokopedia-reviews", get(state_route))
        .route(
            "/api/tokopedia-reviews/products",
            post(product_save).patch(product_patch).delete(product_remove),
        )
        .route("/api/tokopedia-reviews/export", post(export_mark).delete(export_unmark))
        .route("/api/tokopedia-reviews/pull", post(pull_route))
        .route(
            "/api/tokopedia-reviews/ingest",
            post(ingest_route).layer(DefaultBodyLimit::max(INGEST_BODY_BYTES)),
        )
        .route("/api/tokopedia-reviews/products/discover", post(discover_route))
}

// ---- JavaScript value semantics ----------------------------------------------

/// `String(v)` of a JSON value, as JavaScript renders it.
///
/// # Arguments
///
/// * `value` - The value.
///
/// # Returns
///
/// The text.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => match (n.as_i64(), n.as_f64()) {
            (Some(i), _) => i.to_string(),
            (None, Some(f)) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{f:.0}"),
            _ => n.to_string(),
        },
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_owned(),
        Value::Array(items) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { js_string(v) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

/// `String(v ?? "")`: missing and `null` become an empty string.
///
/// # Arguments
///
/// * `value` - The value, if present.
///
/// # Returns
///
/// The text.
fn js_string_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

/// `Number(v)` of a JSON value (`undefined` is `NaN`, `null` is 0).
///
/// # Arguments
///
/// * `value` - The value, if present.
///
/// # Returns
///
/// The number, possibly `NaN`.
fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Object(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let s = s.trim();
            if s.is_empty() {
                0.0
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [one] => js_number(Some(one)),
            _ => f64::NAN,
        },
    }
}

/// JavaScript truthiness of a JSON value.
///
/// # Arguments
///
/// * `value` - The value, if present.
///
/// # Returns
///
/// `false` for missing, `null`, `false`, 0, `NaN` and `""`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `v || null` as text.
///
/// # Arguments
///
/// * `value` - The value, if present.
///
/// # Returns
///
/// The text when the value is truthy.
fn or_null(value: Option<&Value>) -> Option<String> {
    truthy(value).then(|| value.map(js_string).unwrap_or_default())
}

/// The first `n` characters of a text (`slice(0, n)`).
///
/// # Arguments
///
/// * `s` - The text.
/// * `n` - Characters to keep.
///
/// # Returns
///
/// The prefix.
fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// A number as JSON, integral values without a fraction (as JavaScript writes them).
///
/// # Arguments
///
/// * `value` - The number.
///
/// # Returns
///
/// The JSON number.
fn num_json(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        // Exact: integral and well inside the i64 range.
        #[allow(clippy::cast_possible_truncation, reason = "integral and range-checked above")]
        let whole = value as i64;
        json!(whole)
    } else {
        json!(value)
    }
}

/// A request body as JSON, `{}` when it is not (`req.json().catch(() => ({}))`).
///
/// # Arguments
///
/// * `body` - Raw body.
///
/// # Returns
///
/// The parsed body or an empty object.
fn lenient(body: &Bytes) -> Value {
    serde_json::from_slice(body).unwrap_or_else(|_| json!({}))
}

// ---- Sources, schedule -------------------------------------------------------

/// `isSource()`: a marketplace this module knows.
///
/// # Arguments
///
/// * `value` - The value, if present.
///
/// # Returns
///
/// The source name.
fn source_of(value: Option<&Value>) -> Option<&'static str> {
    match value.and_then(Value::as_str) {
        Some("tokopedia") => Some("tokopedia"),
        Some("shopee") => Some("shopee"),
        _ => None,
    }
}

/// `validProductId()`: Shopee wants `shopid_itemid`, Tokopedia a numeric id.
///
/// # Arguments
///
/// * `source` - The marketplace.
/// * `id` - The product id.
///
/// # Returns
///
/// `true` when the id has the source's shape.
fn valid_product_id(source: &str, id: &str) -> bool {
    let v = id.trim();
    let digits = |s: &str, min: usize| s.len() >= min && s.bytes().all(|b| b.is_ascii_digit());
    if source == "shopee" {
        v.split_once('_')
            .is_some_and(|(shop, item)| digits(shop, 3) && digits(item, 3))
    } else {
        digits(v, 6)
    }
}

/// `minIntervalHours()`: `TOKOPEDIA_MIN_INTERVAL_HOURS`, or 168.
///
/// # Returns
///
/// Hours between successful runs.
fn min_interval_hours() -> f64 {
    let raw = env("TOKOPEDIA_MIN_INTERVAL_HOURS").map_or(0.0, |v| v.parse::<f64>().unwrap_or(f64::NAN));
    if raw.is_finite() && raw > 0.0 {
        raw
    } else {
        DEFAULT_MIN_INTERVAL_HOURS
    }
}

// ---- Normalising reviews -----------------------------------------------------

/// One review in the shape the ledger uses, whatever its marketplace.
#[derive(Debug, Clone, PartialEq)]
struct Normalized {
    /// Marketplace review id.
    feedback_id: String,
    /// Stars as sent (may be `NaN` or out of range; see [`valid_rating`]).
    rating: f64,
    /// Review text, trimmed.
    body: String,
    /// Unix seconds; 0 or `NaN` when unknown.
    created_unix: f64,
    /// Reviewer name, trimmed.
    reviewer_name: String,
    /// Anonymous review.
    is_anonymous: bool,
    /// Variant bought.
    variant_name: Option<String>,
    /// Seller reply.
    reply: Option<String>,
    /// Photo links.
    picture_urls: Vec<String>,
    /// Marketplace product id.
    product_id: String,
    /// Shopify handle the product maps to.
    shopify_handle: String,
}

/// `normalize()` of `src/lib/marketplace/normalize.ts`.
///
/// # Arguments
///
/// * `source` - The marketplace.
/// * `raw` - The raw review with `_productId` and `_shopifyHandle`.
///
/// # Returns
///
/// The review, or `None` when it lacks an id, a product or a handle.
fn normalize(source: &str, raw: &Value) -> Option<Normalized> {
    if !truthy(Some(raw)) {
        return None;
    }
    let product_id = js_string_or_empty(raw.get("_productId"));
    let shopify_handle = js_string_or_empty(raw.get("_shopifyHandle"));
    if product_id.is_empty() || shopify_handle.is_empty() {
        return None;
    }
    let text_of = |v: Option<&Value>| js_string_or_empty(v).trim().to_owned();

    if source == "shopee" {
        let feedback_id = js_string_or_empty(raw.get("cmtid"));
        if feedback_id.is_empty() {
            return None;
        }
        let picture_urls = raw
            .get("images")
            .and_then(Value::as_array)
            .map(|images| {
                images
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|h| !h.is_empty())
                    .map(|h| {
                        if h.starts_with("http") {
                            h.to_owned()
                        } else {
                            format!("{SHOPEE_IMG}{h}")
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        let reply = text_of(raw.pointer("/ItemRatingReply/comment"));
        return Some(Normalized {
            feedback_id,
            rating: js_number(raw.get("rating_star")),
            body: text_of(raw.get("comment")),
            created_unix: js_number(Some(raw.get("ctime").unwrap_or(&Value::Null))),
            reviewer_name: text_of(raw.get("author_username")),
            is_anonymous: raw.get("anonymous") == Some(&Value::Bool(true)),
            variant_name: or_null(raw.pointer("/product_items/0/model_name")),
            reply: (!reply.is_empty()).then_some(reply),
            picture_urls,
            product_id,
            shopify_handle,
        });
    }

    let feedback_id = js_string_or_empty(raw.get("feedbackID"));
    if feedback_id.is_empty() {
        return None;
    }
    let picture_urls = raw
        .get("imageAttachments")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|a| a.get("imageUrl"))
                .filter(|u| truthy(Some(u)))
                .map(js_string)
                .collect()
        })
        .unwrap_or_default();
    let reply = text_of(raw.pointer("/reviewResponse/message"));
    Some(Normalized {
        feedback_id,
        rating: js_number(raw.get("productRating")),
        body: text_of(raw.get("message")),
        created_unix: js_number(Some(raw.get("reviewCreateTime").unwrap_or(&Value::Null))),
        reviewer_name: text_of(raw.pointer("/user/fullName")),
        is_anonymous: raw.get("isAnonymous") == Some(&Value::Bool(true)),
        variant_name: or_null(raw.get("variantName")),
        reply: (!reply.is_empty()).then_some(reply),
        picture_urls,
        product_id,
        shopify_handle,
    })
}

/// `validRating()`: whole stars from 1 to 5, never a default.
///
/// # Arguments
///
/// * `n` - The review.
///
/// # Returns
///
/// `true` when the rating may be stored.
fn valid_rating(n: &Normalized) -> bool {
    n.rating.fract() == 0.0 && (1.0..=5.0).contains(&n.rating)
}

/// Milliseconds of a Unix-seconds value, when it makes a valid JavaScript date.
///
/// # Arguments
///
/// * `secs` - Unix seconds.
///
/// # Returns
///
/// The instant, or `None` for 0, negatives, `NaN` and values past year 275760.
fn unix_ms(secs: f64) -> Option<i64> {
    let ms = (secs * 1000.0).trunc();
    if !(secs.is_finite() && secs > 0.0 && ms <= 8.64e15) {
        return None;
    }
    // Range-checked above: an integral value below 8.64e15 fits i64 exactly.
    #[allow(clippy::cast_possible_truncation, reason = "integral and range-checked above")]
    let whole = ms as i64;
    Some(whole)
}

/// `picturesExpireAt()`: when the first of these signed photo links dies (`x-expires`).
///
/// # Arguments
///
/// * `urls` - Photo links.
///
/// # Returns
///
/// The earliest expiry in milliseconds, or `None` when no link carries one.
fn pictures_expire_at(urls: &[String]) -> Option<i64> {
    let mut earliest: Option<f64> = None;
    for url in urls {
        let Some(at) = ["?x-expires=", "&x-expires="].iter().find_map(|key| {
            url.find(key).map(|i| {
                let digits: String = url[i + key.len()..].chars().take_while(char::is_ascii_digit).collect();
                digits
            })
        }) else {
            continue;
        };
        if at.is_empty() {
            continue;
        }
        let at: f64 = at.parse().unwrap_or(f64::NAN);
        if !at.is_finite() || at <= 0.0 {
            continue;
        }
        if earliest.is_none_or(|e| at < e) {
            earliest = Some(at);
        }
    }
    earliest.and_then(unix_ms)
}

/// `toRow()`: the ledger row (as the store function reads it).
///
/// # Arguments
///
/// * `source` - The marketplace.
/// * `n` - The review.
/// * `pulled_at` - ISO time of the pull, used when the marketplace gave no time.
///
/// # Returns
///
/// The row.
fn to_row(source: &str, n: &Normalized, pulled_at: &str) -> Value {
    let expires = if source == "tokopedia" {
        pictures_expire_at(&n.picture_urls)
    } else {
        None
    };
    json!({
        "source": source,
        "feedback_id": n.feedback_id,
        "product_id": n.product_id,
        "shopify_handle": n.shopify_handle,
        "rating": num_json(n.rating),
        "body": n.body,
        "review_at": unix_ms(n.created_unix).map_or_else(|| pulled_at.to_owned(), iso_datetime),
        "reviewer_name": n.reviewer_name,
        "is_anonymous": n.is_anonymous,
        "variant_name": n.variant_name,
        "reply": n.reply,
        "picture_urls": n.picture_urls,
        "pictures_expire_at": expires.map(iso_datetime),
    })
}

// ---- Database access for both callers ----------------------------------------

/// Who a run's database work runs as.
#[derive(Clone)]
enum Via {
    /// The signed-in user of the pull button (`hris.reviews_pull_*`).
    User(Caller),
    /// The laptop puller, as the API's own role (`hris.reviews_job`).
    Machine,
}

/// One run step in the database: `start`, `store`, `photos` or `close`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `via` - As whom.
/// * `action` - The step.
/// * `args` - Its arguments (`source` included for the machine path).
///
/// # Returns
///
/// The status (`_status`, or 200) and the body.
///
/// # Errors
///
/// The failure's text when the database could not be reached or raised.
async fn step(state: &AppState, via: &Via, action: &str, args: Value) -> Result<(StatusCode, Value), String> {
    match via {
        Via::User(caller) => {
            let op = match action {
                "start" => "reviews.pull_start",
                "store" => "reviews.pull_store",
                "photos" => "reviews.pull_photos",
                _ => "reviews.pull_close",
            };
            run(state, caller, op, &args).await.map_err(|e| e.to_string())
        }
        Via::Machine => {
            let mut args = args;
            if let Value::Object(fields) = &mut args {
                fields.insert("action".to_owned(), Value::String(action.to_owned()));
            }
            job(state, &args).await
        }
    }
}

/// Runs `hris.reviews_job` as the API's own role.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `args` - The job's arguments (`action` included).
///
/// # Returns
///
/// The status (`_status`, or 200) and the body without `_status`.
///
/// # Errors
///
/// The failure's text when the database could not be reached or raised.
async fn job(state: &AppState, args: &Value) -> Result<(StatusCode, Value), String> {
    let raw = state.db.system(JOB_SQL, args).await.map_err(|e| e.to_string())?;
    let mut body: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    let status = body
        .as_object_mut()
        .and_then(|fields| fields.remove("_status"))
        .and_then(|s| s.as_u64())
        .and_then(|s| u16::try_from(s).ok())
        .and_then(|s| StatusCode::from_u16(s).ok())
        .unwrap_or(StatusCode::OK);
    Ok((status, body))
}

/// `readState()`: the whole screen; an empty screen when it cannot be read.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `TokopediaState`.
async fn read_state(state: &AppState, caller: &Caller) -> Value {
    let hours = min_interval_hours();
    match run(
        state,
        caller,
        "reviews.state",
        &json!({ "minIntervalHours": num_json(hours) }),
    )
    .await
    {
        Ok((status, body)) if status.is_success() => body,
        _ => json!({
            "products": [], "runs": [], "reviews": [],
            "nextPullAt": null, "minIntervalHours": num_json(hours), "ready": false,
        }),
    }
}

// ---- Photo copies ------------------------------------------------------------

/// `sudahDisalin()`: the link already points at our own bucket.
///
/// # Arguments
///
/// * `url` - Photo link.
///
/// # Returns
///
/// `true` when it was copied before.
fn already_copied(url: &str) -> bool {
    url.contains(&format!("/storage/v1/object/public/{PHOTO_BUCKET}/"))
}

/// File extension for an image type the bucket keeps.
///
/// # Arguments
///
/// * `mime` - `Content-Type` without parameters, lower case.
///
/// # Returns
///
/// `jpg`, `png` or `webp`.
fn image_ext(mime: &str) -> Option<&'static str> {
    match mime {
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// Where photos are stored: Supabase URL and service-role key.
#[derive(Clone)]
struct Bucket {
    /// Supabase project URL.
    base: String,
    /// Service-role key (the bucket has no user write policy).
    key: String,
}

/// `salinSatu()`: download one photo and store it; the original link on any failure.
///
/// # Arguments
///
/// * `bucket` - Where to store it.
/// * `path` - Object path without extension (`<source>/<feedbackId>-<n>`).
/// * `original` - The marketplace link.
///
/// # Returns
///
/// The permanent public link, or `original`.
async fn copy_one(bucket: Bucket, path: String, original: String) -> String {
    let timeout = Duration::from_millis(PHOTO_TIMEOUT_MS);
    let Ok(res) = http().get(&original).timeout(timeout).send().await else {
        return original;
    };
    if !res.status().is_success() {
        return original;
    }
    let mime = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let Some(ext) = image_ext(&mime) else {
        return original;
    };
    let Ok(bytes) = res.bytes().await else {
        return original;
    };
    if bytes.is_empty() {
        return original;
    }
    let name = format!("{path}.{ext}");
    let stored = http()
        .post(format!("{}/storage/v1/object/{PHOTO_BUCKET}/{name}", bucket.base))
        .bearer_auth(&bucket.key)
        .header("apikey", &bucket.key)
        .header(header::CONTENT_TYPE, mime)
        .header("x-upsert", "true")
        .header(header::CACHE_CONTROL, "max-age=31536000")
        .timeout(timeout)
        .body(bytes)
        .send()
        .await;
    match stored {
        Ok(r) if r.status().is_success() => format!("{}/storage/v1/object/public/{PHOTO_BUCKET}/{name}", bucket.base),
        _ => original,
    }
}

/// What a photo copy pass did.
#[derive(Debug, Default)]
struct Copied {
    /// feedbackId → new link list, only for reviews whose links changed.
    changed: Vec<(String, Vec<String>)>,
    /// Photos copied.
    ok: u32,
    /// Photos that failed (original link kept).
    failed: u32,
    /// Reviews left for the next run (budget spent).
    skipped: u32,
}

/// `salinFoto()`: copy the photos of these reviews, five reviews at a time, within the budget.
///
/// # Arguments
///
/// * `bucket` - Where to store them.
/// * `source` - The marketplace (first path segment).
/// * `list` - `(feedbackId, links)` per review.
///
/// # Returns
///
/// The new links and the counts.
async fn copy_photos(bucket: &Bucket, source: &str, list: Vec<(String, Vec<String>)>) -> Copied {
    let deadline = Instant::now() + Duration::from_millis(PHOTO_BUDGET_MS);
    let queue: Vec<(String, Vec<String>)> = list
        .into_iter()
        .filter(|(_, urls)| urls.iter().any(|u| !already_copied(u)))
        .collect();
    let mut out = Copied::default();
    for (index, batch) in queue.chunks(PHOTO_PARALLEL).enumerate() {
        if Instant::now() > deadline {
            out.skipped += u32::try_from(queue.len() - index * PHOTO_PARALLEL).unwrap_or(u32::MAX);
            break;
        }
        let mut tasks = JoinSet::new();
        for (item, (feedback_id, urls)) in batch.iter().enumerate() {
            for (n, url) in urls.iter().enumerate() {
                if already_copied(url) {
                    continue;
                }
                let path = format!("{source}/{feedback_id}-{n}");
                let (bucket, url) = (bucket.clone(), url.clone());
                tasks.spawn(async move { (item, n, copy_one(bucket, path, url).await) });
            }
        }
        let mut fresh: Vec<Vec<String>> = batch.iter().map(|(_, urls)| urls.clone()).collect();
        while let Some(done) = tasks.join_next().await {
            if let Ok((item, n, link)) = done
                && let Some(slot) = fresh.get_mut(item).and_then(|links| links.get_mut(n))
            {
                *slot = link;
            }
        }
        for ((feedback_id, urls), new_urls) in batch.iter().zip(fresh) {
            for (old, new) in urls.iter().zip(&new_urls) {
                if already_copied(old) {
                    continue;
                }
                if old == new {
                    out.failed += 1;
                } else {
                    out.ok += 1;
                }
            }
            if new_urls != *urls {
                out.changed.push((feedback_id.clone(), new_urls));
            }
        }
    }
    out
}

// ---- Storing a pull ------------------------------------------------------------

/// `StoreResult` of `src/lib/tokopedia/store.ts`.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    /// Distinct reviews received.
    seen_count: usize,
    /// New to the ledger.
    new_count: usize,
    /// New ones with text.
    with_body: usize,
    /// New ones without text.
    no_body: usize,
    /// Dropped for an invalid rating.
    discarded: usize,
    /// Photos copied to our bucket.
    foto_disalin: u32,
    /// Photos that failed to copy.
    foto_gagal: u32,
    /// Reviews whose photos wait for the next run.
    foto_tertunda: u32,
}

/// `storeReviews()`: normalise, drop invalid ratings, write the ledger, then copy photos.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `via` - As whom.
/// * `source` - The marketplace.
/// * `run_id` - The open run.
/// * `pulled` - Raw reviews (with `_productId`, `_shopifyHandle`).
///
/// # Returns
///
/// The counts.
///
/// # Errors
///
/// The reason when the new reviews could not be written.
async fn store_reviews(
    state: &AppState,
    via: &Via,
    source: &str,
    run_id: &str,
    pulled: &[Value],
) -> Result<Stored, String> {
    let pulled_at = iso_datetime(now_ms());

    // First occurrence of each id wins, in arrival order.
    let mut ids = HashSet::new();
    let fresh: Vec<Normalized> = pulled
        .iter()
        .filter_map(|raw| normalize(source, raw))
        .filter(|n| ids.insert(n.feedback_id.clone()))
        .collect();
    let usable: Vec<&Normalized> = fresh.iter().filter(|n| valid_rating(n)).collect();
    let rows: Vec<Value> = usable.iter().map(|n| to_row(source, n, &pulled_at)).collect();

    let (status, body) = step(
        state,
        via,
        "store",
        json!({ "source": source, "runId": run_id, "rows": rows }),
    )
    .await?;
    if !status.is_success() {
        return Err(body
            .get("detail")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_owned());
    }
    let new_ids: HashSet<&str> = body
        .get("newIds")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let new_ones: Vec<&&Normalized> = usable
        .iter()
        .filter(|n| new_ids.contains(n.feedback_id.as_str()))
        .collect();
    let with_body = new_ones.iter().filter(|n| !n.body.is_empty()).count();

    // Photos after the rows: a failed copy never costs a review.
    let with_photos: Vec<(String, Vec<String>)> = usable
        .iter()
        .filter(|n| n.picture_urls.iter().any(|u| !already_copied(u)))
        .map(|n| (n.feedback_id.clone(), n.picture_urls.clone()))
        .collect();
    let mut copied = Copied::default();
    if !with_photos.is_empty()
        && let Some(key) = state.config.service_role_key.clone()
    {
        let bucket = Bucket {
            base: state.config.supabase_url.clone(),
            key,
        };
        copied = copy_photos(&bucket, source, with_photos).await;
        if !copied.changed.is_empty() {
            let items: Vec<Value> = copied
                .changed
                .iter()
                .map(|(id, urls)| {
                    json!({ "feedbackId": id, "urls": urls, "allCopied": urls.iter().all(|u| already_copied(u)) })
                })
                .collect();
            if let Err(failure) = step(state, via, "photos", json!({ "source": source, "items": items })).await {
                tracing::warn!(%failure, "review photo links not updated; the next run retries");
            }
        }
    }

    Ok(Stored {
        seen_count: fresh.len(),
        new_count: new_ones.len(),
        with_body,
        no_body: new_ones.len() - with_body,
        discarded: fresh.len() - usable.len(),
        foto_disalin: copied.ok,
        foto_gagal: copied.failed,
        foto_tertunda: copied.skipped,
    })
}

/// Closes a run (errors are logged: the run row is bookkeeping).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `via` - As whom.
/// * `run_id` - The run.
/// * `fields` - `status`, counters, `error`.
async fn close_run(state: &AppState, via: &Via, run_id: &str, fields: Value) {
    let mut args = fields;
    if let Value::Object(map) = &mut args {
        map.insert("runId".to_owned(), Value::String(run_id.to_owned()));
    }
    match step(state, via, "close", args).await {
        Ok((status, _)) if status.is_success() => {}
        Ok((status, body)) => tracing::warn!(%status, %body, run_id, "review run not closed"),
        Err(failure) => tracing::warn!(%failure, run_id, "review run not closed"),
    }
}

// ---- Tokopedia ---------------------------------------------------------------

/// Why a pull stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PullError {
    /// The request never arrived (DNS, connection, TLS, timeout).
    Unreachable(String),
    /// Tokopedia answered with an HTTP error: stop for the day.
    Rejected(u16),
    /// The answer was not what the query expects (schema drift).
    Schema(String),
}

/// One page of reviews.
struct Page {
    /// Reviews of the product.
    total: u64,
    /// Another page follows.
    has_next: bool,
    /// The raw reviews.
    list: Vec<Value>,
}

/// A pull target: an active product.
#[derive(Debug, Clone)]
struct Target {
    /// Tokopedia product id.
    product_id: String,
    /// Shopify handle.
    shopify_handle: String,
    /// Product name.
    name: String,
}

/// Per-product summary for the screen.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PerProduct {
    /// Tokopedia product id.
    product_id: String,
    /// Product name.
    name: String,
    /// Reviews Tokopedia reports.
    total: u64,
    /// Reviews fetched.
    fetched: u64,
    /// Pages opened.
    pages: u32,
}

/// What a pull brought back.
struct Pulled {
    /// Raw reviews with `_productId`, `_shopifyHandle`, `_productName`.
    reviews: Vec<Value>,
    /// Requests sent.
    requests: u32,
    /// The budget ran out first.
    partial: bool,
    /// Per product.
    per_product: Vec<PerProduct>,
}

/// `fetchPage()`: one page, newest first, as a visitor's browser asks for it.
///
/// # Arguments
///
/// * `product_id` - Tokopedia product id.
/// * `page` - Page number from 1.
///
/// # Returns
///
/// The page.
///
/// # Errors
///
/// [`PullError`]: unreachable, rejected or schema.
async fn fetch_page(product_id: &str, page: u32) -> Result<Page, PullError> {
    let body = json!({
        "operationName": "productReviewList",
        "variables": {
            "productID": product_id, "page": page, "limit": PAGE_LIMIT,
            "sortBy": "create_time desc", "filterBy": "",
        },
        "query": QUERY,
    });
    let res = http()
        .post(GQL_URL)
        .header(header::ORIGIN, "https://www.tokopedia.com")
        .header(header::REFERER, "https://www.tokopedia.com/")
        .header(
            header::USER_AGENT,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        )
        .timeout(Duration::from_millis(FETCH_TIMEOUT_MS))
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            // Keep the cause: "error sending request" alone explains nothing.
            let mut parts = vec![e.to_string()];
            let mut cause = std::error::Error::source(&e);
            while let Some(c) = cause {
                parts.push(c.to_string());
                cause = c.source();
            }
            let prefix = if e.is_timeout() { "timeout 30s · " } else { "" };
            PullError::Unreachable(format!("{prefix}{}", parts.join(" · ")))
        })?;
    if !res.status().is_success() {
        return Err(PullError::Rejected(res.status().as_u16()));
    }
    let data = res.json::<Value>().await.unwrap_or(Value::Null);
    parse_page(&data)
}

/// Reads a review page answer.
///
/// # Arguments
///
/// * `data` - The JSON answer.
///
/// # Returns
///
/// The page.
///
/// # Errors
///
/// [`PullError::Schema`] with the GraphQL messages, or `empty_payload`.
fn parse_page(data: &Value) -> Result<Page, PullError> {
    if let Some(errors) = data.get("errors").and_then(Value::as_array)
        && !errors.is_empty()
    {
        let joined = errors
            .iter()
            .map(|e| e.get("message").and_then(Value::as_str).unwrap_or("?"))
            .collect::<Vec<_>>()
            .join("; ");
        return Err(PullError::Schema(cut(&joined, 300)));
    }
    let Some(result) = data
        .pointer("/data/productrevGetProductReviewList")
        .filter(|v| v.is_object())
    else {
        return Err(PullError::Schema("empty_payload".to_owned()));
    };
    Ok(Page {
        total: result.get("totalReviews").and_then(Value::as_u64).unwrap_or(0),
        has_next: truthy(result.get("hasNext")),
        list: result
            .get("list")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    })
}

/// A random human-like pause between requests (3–7 s).
async fn polite_pause() {
    let spread = PAUSE_MAX_MS - PAUSE_MIN_MS;
    let random = u64::try_from(uuid::Uuid::new_v4().as_u128() % u128::from(spread + 1)).unwrap_or(0);
    tokio::time::sleep(Duration::from_millis(PAUSE_MIN_MS + random)).await;
}

/// `pullReviews()`: sweep the products once, newest first, stopping early on known pages.
///
/// # Arguments
///
/// * `targets` - Active products.
/// * `seen` - Review ids the ledger already has.
///
/// # Returns
///
/// The reviews and the request log.
///
/// # Errors
///
/// [`PullError`] from the first failing request (no retry).
async fn pull_reviews(targets: &[Target], seen: &HashSet<String>) -> Result<Pulled, PullError> {
    let started = Instant::now();
    let budget = Duration::from_millis(PULL_BUDGET_MS);
    let mut out = Pulled {
        reviews: Vec::new(),
        requests: 0,
        partial: false,
        per_product: Vec::new(),
    };
    let mut first = true;
    for target in targets {
        if out.partial {
            break;
        }
        let (mut page, mut fetched, mut total) = (1u32, 0u64, 0u64);
        while page <= MAX_PAGES_PER_PRODUCT {
            // Checked before the pause and the request: never start what cannot finish.
            let worst = Duration::from_millis(if first { 0 } else { PAUSE_MAX_MS } + FETCH_TIMEOUT_MS);
            if started.elapsed() + worst > budget {
                out.partial = true;
                break;
            }
            if !first {
                polite_pause().await;
            }
            first = false;
            let result = fetch_page(&target.product_id, page).await?;
            out.requests += 1;
            total = result.total;
            let mut page_new = 0;
            let empty = result.list.is_empty();
            for mut raw in result.list {
                if !seen.contains(&js_string_or_empty(raw.get("feedbackID"))) {
                    page_new += 1;
                }
                if let Value::Object(fields) = &mut raw {
                    fields.insert("_productId".to_owned(), json!(target.product_id));
                    fields.insert("_shopifyHandle".to_owned(), json!(target.shopify_handle));
                    fields.insert("_productName".to_owned(), json!(target.name));
                }
                out.reviews.push(raw);
                fetched += 1;
            }
            if !result.has_next || empty {
                break;
            }
            if !seen.is_empty() && page_new == 0 {
                break; // early stop: the rest is already in the ledger
            }
            page += 1;
        }
        out.per_product.push(PerProduct {
            product_id: target.product_id.clone(),
            name: target.name.clone(),
            total,
            fetched,
            pages: page.min(MAX_PAGES_PER_PRODUCT),
        });
    }
    Ok(out)
}

// ---- User routes ---------------------------------------------------------------

/// `GET /api/tokopedia-reviews`: the whole screen.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.view`).
///
/// # Returns
///
/// `TokopediaState`, or `unauthorized` / `forbidden`.
async fn state_route(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    let args = json!({ "minIntervalHours": num_json(min_interval_hours()) });
    answer(&state, &caller, "reviews.state", &args).await
}

/// Runs a product-map change and answers `{ state }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.manage`).
/// * `op` - The operation.
/// * `args` - Its arguments.
/// * `created` - Answer 201 instead of 200.
///
/// # Returns
///
/// `{ state }`, or the operation's error.
async fn product_change(state: &AppState, caller: &Caller, op: &str, args: &Value, created: bool) -> Response {
    match run(state, caller, op, args).await {
        Ok((status, _)) if status.is_success() => {
            let code = if created { StatusCode::CREATED } else { StatusCode::OK };
            reply(code, json!({ "state": read_state(state, caller).await }))
        }
        Ok((status, body)) => reply(status, body),
        Err(failure) => fail(failure),
    }
}

/// `POST /api/tokopedia-reviews/products`: map a marketplace product to a Shopify handle.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.manage`).
/// * `body` - `{ source?, productId, shopifyHandle, name }`.
///
/// # Returns
///
/// 201 `{ state }`, or `invalid_product_id` / `invalid_handle` / `name_required` / `save_failed`.
async fn product_save(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    product_change(&state, &caller, "reviews.product_save", &lenient(&body), true).await
}

/// `PATCH /api/tokopedia-reviews/products`: change a mapping.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.manage`).
/// * `body` - `{ source?, productId, shopifyHandle?, name?, active? }`.
///
/// # Returns
///
/// `{ state }`, or an error code (`nothing_to_update`, …).
async fn product_patch(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    product_change(&state, &caller, "reviews.product_patch", &lenient(&body), false).await
}

/// `DELETE /api/tokopedia-reviews/products?source&productId`: refused while it has reviews.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.manage`).
/// * `query` - `source`, `productId`.
///
/// # Returns
///
/// `{ state }`, or `has_reviews` (409) / `query_failed` / `remove_failed`.
async fn product_remove(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let args = json!({
        "source": query.get("source"),
        "productId": query.get("productId").map_or("", |s| s.trim()),
    });
    product_change(&state, &caller, "reviews.product_remove", &args, false).await
}

/// `POST /api/tokopedia-reviews/export`: mark reviews as exported (first time only).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.view`).
/// * `body` - `{ feedbackIds }`.
///
/// # Returns
///
/// `{ marked }`, or `invalid_input` / `save_failed`.
async fn export_mark(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    answer(&state, &caller, "reviews.export_mark", &lenient(&body)).await
}

/// `DELETE /api/tokopedia-reviews/export`: undo the marks.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.view`).
/// * `body` - `{ feedbackIds }`.
///
/// # Returns
///
/// `{ ok: true }`, or `invalid_input` / `save_failed`.
async fn export_unmark(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    answer(&state, &caller, "reviews.export_unmark", &lenient(&body)).await
}

/// `POST /api/tokopedia-reviews/pull`: pull new Tokopedia reviews now.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`reviews.pull`; `force` needs `reviews.manage`).
/// * `body` - `{ force? }`.
///
/// # Returns
///
/// `{ outcome, …, state }` (200 also for a rejected or failed run, as in Next.js),
/// or 429 `{ error, nextPullAt, overridable }`, `no_products`, `run_start_failed`.
async fn pull_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if caller.0.is_none() {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if state.config.service_role_key.is_none() {
        // As in Next.js: the permission answers first, then the missing service key.
        if let Err(denied) = guard(&state, &caller, "reviews.pull").await {
            return denied;
        }
        return error(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    }
    let force = lenient(&body).get("force") == Some(&Value::Bool(true));
    // Detached: a request timeout must not cut a run between its writes.
    let task = tokio::spawn(pull_job(state, caller, force));
    match task.await {
        Ok((status, body)) => reply(status, body),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "unknown"),
    }
}

/// The pull itself: open the run, ask Tokopedia, store, close.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `force` - Pass a cooldown (needs `reviews.manage`; never a rejection).
///
/// # Returns
///
/// The status and body to answer with.
#[allow(clippy::too_many_lines, reason = "one piece, to compare with the Next.js route")]
async fn pull_job(state: AppState, caller: Caller, force: bool) -> (StatusCode, Value) {
    let via = Via::User(caller.clone());
    let args = json!({ "force": force, "minIntervalHours": num_json(min_interval_hours()) });
    let opened = match step(&state, &via, "start", args).await {
        Ok((status, body)) if status.is_success() => body,
        Ok(other) => return other,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "run_start_failed" }),
            );
        }
    };
    let run_id = opened
        .get("runId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let targets: Vec<Target> = opened
        .get("products")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|p| Target {
                    product_id: js_string_or_empty(p.get("productId")),
                    shopify_handle: js_string_or_empty(p.get("shopifyHandle")),
                    name: js_string_or_empty(p.get("name")),
                })
                .collect()
        })
        .unwrap_or_default();
    let seen: HashSet<String> = opened
        .get("seen")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().map(js_string).collect())
        .unwrap_or_default();

    let pulled = match pull_reviews(&targets, &seen).await {
        Ok(pulled) => pulled,
        Err(PullError::Unreachable(detail)) => {
            close_run(
                &state,
                &via,
                &run_id,
                json!({ "status": "unreachable", "error": detail }),
            )
            .await;
            let screen = read_state(&state, &caller).await;
            return (
                StatusCode::OK,
                json!({ "outcome": "unreachable", "detail": detail, "state": screen }),
            );
        }
        Err(PullError::Rejected(http_status)) => {
            let reason = if http_status == 0 {
                "network".to_owned()
            } else {
                format!("HTTP {http_status}")
            };
            close_run(&state, &via, &run_id, json!({ "status": "rejected", "error": reason })).await;
            let screen = read_state(&state, &caller).await;
            return (
                StatusCode::OK,
                json!({ "outcome": "rejected", "httpStatus": http_status, "state": screen }),
            );
        }
        Err(PullError::Schema(detail)) => {
            close_run(&state, &via, &run_id, json!({ "status": "failed", "error": detail })).await;
            let screen = read_state(&state, &caller).await;
            return (
                StatusCode::OK,
                json!({ "outcome": "failed", "detail": detail, "state": screen }),
            );
        }
    };

    let stored = match store_reviews(&state, &via, "tokopedia", &run_id, &pulled.reviews).await {
        Ok(stored) => stored,
        Err(detail) => {
            close_run(
                &state,
                &via,
                &run_id,
                json!({ "status": "failed", "error": cut(&detail, 300) }),
            )
            .await;
            let screen = read_state(&state, &caller).await;
            return (
                StatusCode::OK,
                json!({ "outcome": "failed", "detail": detail, "state": screen }),
            );
        }
    };

    let status = if pulled.partial { "partial" } else { "ok" };
    close_run(
        &state,
        &via,
        &run_id,
        json!({
            "status": status, "requests": pulled.requests, "reviewsSeen": stored.seen_count,
            "reviewsNew": stored.new_count, "withBody": stored.with_body, "noBody": stored.no_body,
        }),
    )
    .await;
    let screen = read_state(&state, &caller).await;
    (
        StatusCode::OK,
        json!({
            "outcome": status,
            "requests": pulled.requests,
            "newCount": stored.new_count,
            "withBody": stored.with_body,
            "noBody": stored.no_body,
            "perProduct": pulled.per_product,
            "state": screen,
        }),
    )
}

// ---- Machine routes ------------------------------------------------------------

/// The Bearer check of the laptop puller: the header must equal `Bearer <secret>`.
///
/// # Arguments
///
/// * `header` - The `Authorization` header, if any.
/// * `secret` - `TOKOPEDIA_INGEST_SECRET`, if set.
///
/// # Returns
///
/// `true` when the secret is set and the header matches it exactly.
fn bearer_ok(header: Option<&str>, secret: Option<&str>) -> bool {
    let (Some(header), Some(secret)) = (header, secret.filter(|s| !s.is_empty())) else {
        return false;
    };
    let expected = format!("Bearer {secret}");
    // Same answer as `===`, without leaking where the first difference is.
    header.len() == expected.len()
        && header
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// Whether a machine request carries the ingest secret.
///
/// # Arguments
///
/// * `headers` - Request headers.
///
/// # Returns
///
/// `true` when authorised.
fn authorized(headers: &HeaderMap) -> bool {
    let secret = std::env::var("TOKOPEDIA_INGEST_SECRET").ok();
    bearer_ok(
        headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()),
        secret.as_deref(),
    )
}

/// `POST /api/tokopedia-reviews/ingest`: the laptop puller's `start`, `finish` and `fail`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `headers` - Request headers (Bearer secret).
/// * `body` - `{ action, source?, … }`.
///
/// # Returns
///
/// `start` → `{ runId, products, seen }` or 429 `{ error, nextPullAt }`;
/// `finish` → `{ outcome, …counts }`; `fail` → `{ outcome }`; or an error code.
async fn ingest_route(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&headers) {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if state.config.service_role_key.is_none() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let source = source_of(body.get("source")).unwrap_or("tokopedia");
    let (status, answer) = match body.get("action").and_then(Value::as_str) {
        Some("start") => ingest_start(&state, &body, source).await,
        Some("finish") => {
            // Detached: a request timeout must not cut the store between its writes.
            match tokio::spawn(ingest_finish(state, body, source)).await {
                Ok(result) => result,
                Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "save_failed" })),
            }
        }
        Some("fail") => ingest_fail(&state, &body).await,
        _ => (StatusCode::BAD_REQUEST, json!({ "error": "invalid_input" })),
    };
    reply(status, answer)
}

/// Ingest `start`: gate, open the run, hand over the work list.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ action: "start", source?, force? }`.
/// * `source` - The marketplace.
///
/// # Returns
///
/// The status and body.
async fn ingest_start(state: &AppState, body: &Value, source: &str) -> (StatusCode, Value) {
    let args = json!({
        "action": "start", "source": source,
        "force": body.get("force") == Some(&Value::Bool(true)),
        "minIntervalHours": num_json(min_interval_hours()),
    });
    match job(state, &args).await {
        Ok((status, answer)) if status == StatusCode::TOO_MANY_REQUESTS => (
            status,
            json!({ "error": answer.get("error"), "nextPullAt": answer.get("nextPullAt") }),
        ),
        Ok(result) => result,
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "run_start_failed" }),
        ),
    }
}

/// Ingest `finish`: store what the puller brought, close the run.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ action: "finish", runId, requests, partial?, reviews }`.
/// * `source` - The marketplace.
///
/// # Returns
///
/// The status and body.
async fn ingest_finish(state: AppState, body: Value, source: &'static str) -> (StatusCode, Value) {
    if !truthy(body.get("runId")) {
        return (StatusCode::BAD_REQUEST, json!({ "error": "id_required" }));
    }
    let run_id = body.get("runId").map(js_string).unwrap_or_default();
    let empty = Vec::new();
    let reviews = body.get("reviews").and_then(Value::as_array).unwrap_or(&empty);
    if reviews.len() > MAX_INGEST_REVIEWS {
        return (StatusCode::BAD_REQUEST, json!({ "error": "too_many_pages" }));
    }
    let via = Via::Machine;
    let stored = match store_reviews(&state, &via, source, &run_id, reviews).await {
        Ok(stored) => stored,
        Err(detail) => {
            let fields = json!({ "source": source, "status": "failed", "error": cut(&detail, 300) });
            close_run(&state, &via, &run_id, fields).await;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "save_failed", "detail": detail }),
            );
        }
    };
    let status = if truthy(body.get("partial")) { "partial" } else { "ok" };
    let requests = js_number(body.get("requests"));
    let requests = if requests.is_finite() {
        num_json(requests.trunc())
    } else {
        json!(0)
    };
    let discarded = (stored.discarded > 0).then(|| format!("{} review dibuang (rating tidak sah)", stored.discarded));
    close_run(
        &state,
        &via,
        &run_id,
        json!({
            "source": source, "status": status, "requests": requests, "reviewsSeen": stored.seen_count,
            "reviewsNew": stored.new_count, "withBody": stored.with_body, "noBody": stored.no_body,
            "error": discarded,
        }),
    )
    .await;
    let mut answer = Map::new();
    answer.insert("outcome".to_owned(), json!(status));
    if let Ok(Value::Object(counts)) = serde_json::to_value(&stored) {
        answer.extend(counts);
    }
    (StatusCode::OK, Value::Object(answer))
}

/// Ingest `fail`: close the run honestly.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ action: "fail", runId, kind, detail? }`.
///
/// # Returns
///
/// The status and body.
async fn ingest_fail(state: &AppState, body: &Value) -> (StatusCode, Value) {
    if !truthy(body.get("runId")) {
        return (StatusCode::BAD_REQUEST, json!({ "error": "id_required" }));
    }
    let run_id = body.get("runId").map(js_string).unwrap_or_default();
    // Only an HTTP refusal from the marketplace is `rejected` (24 h, not overridable).
    let status = match body.get("kind").and_then(Value::as_str) {
        Some("rejected") => "rejected",
        Some("unreachable") => "unreachable",
        _ => "failed",
    };
    let detail = cut(&js_string_or_empty(body.get("detail")), 300);
    let fields = json!({ "status": status, "error": (!detail.is_empty()).then_some(detail) });
    close_run(state, &Via::Machine, &run_id, fields).await;
    (StatusCode::OK, json!({ "outcome": status }))
}

/// `norm()`: lower case, letters and digits only, single spaces.
///
/// # Arguments
///
/// * `s` - A title.
///
/// # Returns
///
/// The comparable form.
fn norm(s: &str) -> String {
    let lower = s.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut gap = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out
}

/// `tokens()`: the words of a title, three letters or more.
///
/// # Arguments
///
/// * `s` - A title.
///
/// # Returns
///
/// The set of words.
fn tokens(s: &str) -> HashSet<String> {
    norm(s).split(' ').filter(|w| w.len() >= 3).map(str::to_owned).collect()
}

/// `skor()`: the share of the Shopify title's words found in the marketplace title.
///
/// # Arguments
///
/// * `shopify_title` - Shopify product title.
/// * `market_title` - Marketplace product title.
///
/// # Returns
///
/// 0 to 1.
fn score(shopify_title: &str, market_title: &str) -> f64 {
    let a = tokens(shopify_title);
    if a.is_empty() {
        return 0.0;
    }
    let b = tokens(market_title);
    let same = a.iter().filter(|t| b.contains(*t)).count();
    // Word counts of a title are tiny; the conversion is exact.
    #[allow(clippy::cast_precision_loss, reason = "word counts are far below 2^52")]
    let share = same as f64 / a.len() as f64;
    share
}

/// The shop's active products (title, handle), up to ten pages.
///
/// # Returns
///
/// The catalogue.
///
/// # Errors
///
/// `shopify_not_configured` or `shopify_failed`.
async fn shopify_catalogue() -> Result<Vec<(String, String)>, &'static str> {
    let mut out = Vec::new();
    let mut cursor = Value::Null;
    for _ in 0..10 {
        let data = shopify_gql(
            "ADMIN_API_KEY",
            SHOPIFY_PRODUCTS,
            Some(&json!({ "c": cursor })),
            1,
            Duration::from_secs(20),
        )
        .await
        .map_err(|e| match e {
            GqlError::NotConfigured => "shopify_not_configured",
            _ => "shopify_failed",
        })?;
        let conn = data.get("products").cloned().unwrap_or(Value::Null);
        for edge in conn.get("edges").and_then(Value::as_array).into_iter().flatten() {
            if edge.pointer("/node/status").and_then(Value::as_str) == Some("ACTIVE") {
                out.push((
                    js_string_or_empty(edge.pointer("/node/title")),
                    js_string_or_empty(edge.pointer("/node/handle")),
                ));
            }
        }
        if !truthy(conn.pointer("/pageInfo/hasNextPage")) {
            break;
        }
        cursor = conn.pointer("/pageInfo/endCursor").cloned().unwrap_or(Value::Null);
    }
    Ok(out)
}

/// Rounds a score to two decimals (`Math.round(x * 100) / 100`).
///
/// # Arguments
///
/// * `x` - The score.
///
/// # Returns
///
/// The rounded score.
fn round2(x: f64) -> f64 {
    (x * 100.0 + 0.5).floor() / 100.0
}

/// `POST /api/tokopedia-reviews/products/discover`: register the products a puller found.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `headers` - Request headers (Bearer secret).
/// * `body` - `{ source?, products: [{ productId, name }] }`.
///
/// # Returns
///
/// `{ katalog, ditambahkan, aktif, hasil }`, or `no_products` / `too_many` /
/// `shopify_not_configured` (503) / `shopify_failed` (502) / `save_failed`.
async fn discover_route(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&headers) {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if state.config.service_role_key.is_none() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    }
    let body = lenient(&body);
    let source = source_of(body.get("source")).unwrap_or("shopee");
    let incoming: Vec<(String, String)> = body
        .get("products")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|p| {
            (
                js_string_or_empty(p.get("productId")).trim().to_owned(),
                js_string_or_empty(p.get("name")).trim().to_owned(),
            )
        })
        .filter(|(id, name)| !id.is_empty() && !name.is_empty() && valid_product_id(source, id))
        .collect();
    if incoming.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_products");
    }
    if incoming.len() > MAX_DISCOVER {
        return error(StatusCode::BAD_REQUEST, "too_many");
    }

    let catalogue = match shopify_catalogue().await {
        Ok(catalogue) => catalogue,
        Err(code) => {
            let status = if code == "shopify_not_configured" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::BAD_GATEWAY
            };
            return error(status, code);
        }
    };

    // Products already mapped are never touched: a corrected handle beats a guess.
    let existing: HashSet<String> = match job(&state, &json!({ "action": "products", "source": source })).await {
        Ok((_, body)) => body
            .get("ids")
            .and_then(Value::as_array)
            .map(|ids| ids.iter().map(js_string).collect())
            .unwrap_or_default(),
        Err(_) => HashSet::new(),
    };

    let mut results = Vec::new();
    let mut rows = Vec::new();
    for (product_id, name) in incoming {
        if existing.contains(&product_id) {
            results
                .push(json!({ "productId": product_id, "name": name, "handle": "", "skor": 0, "status": "sudah ada" }));
            continue;
        }
        let (mut best_handle, mut best) = (String::new(), 0.0_f64);
        for (title, handle) in &catalogue {
            let n = score(title, &name);
            if n > best {
                best = n;
                best_handle.clone_from(handle);
            }
        }
        // Below the threshold the product is still recorded, inactive, for a person to check.
        let sure = best >= MATCH_THRESHOLD;
        rows.push(json!({
            "source": source, "product_id": product_id, "name": name,
            "shopify_handle": if sure { best_handle.as_str() } else { "" }, "active": sure,
        }));
        results.push(json!({
            "productId": product_id, "name": name, "handle": best_handle,
            "skor": num_json(round2(best)), "status": if sure { "cocok" } else { "perlu diperiksa" },
        }));
    }

    if !rows.is_empty() {
        match job(&state, &json!({ "action": "discover", "rows": rows })).await {
            Ok((status, _)) if status.is_success() => {}
            Ok((status, body)) => return reply(status, body),
            Err(detail) => {
                return reply(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "save_failed", "detail": detail }),
                );
            }
        }
    }

    let active = rows
        .iter()
        .filter(|r| r.get("active") == Some(&Value::Bool(true)))
        .count();
    reply(
        StatusCode::OK,
        json!({ "katalog": catalogue.len(), "ditambahkan": rows.len(), "aktif": active, "hasil": results }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tokopedia reviews normalise as in `normalize.ts`.
    #[test]
    fn normalizes_tokopedia() {
        let raw = json!({
            "feedbackID": 98765, "message": "  bagus  ", "productRating": "5", "reviewCreateTime": "1765000000",
            "variantName": "", "isAnonymous": true, "user": { "fullName": " Ani " },
            "reviewResponse": { "message": "  " }, "imageAttachments": [{ "imageUrl": "https://a/1.jpg" }, { "imageUrl": null }],
            "_productId": "1234567", "_shopifyHandle": "serum",
        });
        let n = normalize("tokopedia", &raw).expect("normalised");
        assert_eq!(n.feedback_id, "98765");
        assert_eq!(n.body, "bagus");
        assert!((n.rating - 5.0).abs() < f64::EPSILON);
        assert!((n.created_unix - 1_765_000_000.0).abs() < f64::EPSILON);
        assert_eq!(n.reviewer_name, "Ani");
        assert!(n.is_anonymous);
        assert_eq!(n.variant_name, None);
        assert_eq!(n.reply, None);
        assert_eq!(n.picture_urls, vec!["https://a/1.jpg".to_owned()]);
        assert!(normalize("tokopedia", &json!({ "feedbackID": "1", "_productId": "1" })).is_none());
        assert!(normalize("tokopedia", &json!({ "_productId": "1", "_shopifyHandle": "h" })).is_none());
        assert!(normalize("tokopedia", &Value::Null).is_none());
        // A missing rating is NaN, never a default.
        let unrated = normalize(
            "tokopedia",
            &json!({ "feedbackID": "2", "_productId": "1", "_shopifyHandle": "h" }),
        );
        assert!(unrated.is_some_and(|n| n.rating.is_nan() && n.created_unix == 0.0));
    }

    /// Shopee reviews normalise as in `normalize.ts`, image hashes become CDN links.
    #[test]
    fn normalizes_shopee() {
        let raw = json!({
            "cmtid": "555", "rating_star": 4, "comment": "ok", "ctime": 1_765_000_000, "author_username": "u",
            "anonymous": false, "product_items": [{ "model_name": "Merah" }],
            "ItemRatingReply": { "comment": " makasih " }, "images": ["abc", "https://x/y.jpg", ""],
            "_productId": "123_4567", "_shopifyHandle": "lip",
        });
        let n = normalize("shopee", &raw).expect("normalised");
        assert_eq!(n.feedback_id, "555");
        assert_eq!(n.variant_name.as_deref(), Some("Merah"));
        assert_eq!(n.reply.as_deref(), Some("makasih"));
        assert_eq!(
            n.picture_urls,
            vec![format!("{SHOPEE_IMG}abc"), "https://x/y.jpg".to_owned()]
        );
        assert!(!n.is_anonymous);
    }

    /// Ratings must be whole stars from 1 to 5.
    #[test]
    fn rating_validation() {
        let mut n = normalize(
            "tokopedia",
            &json!({ "feedbackID": "1", "productRating": 3, "_productId": "1", "_shopifyHandle": "h" }),
        )
        .expect("normalised");
        assert!(valid_rating(&n));
        for bad in [0.0, 6.0, 4.5, f64::NAN, -1.0] {
            n.rating = bad;
            assert!(!valid_rating(&n), "{bad}");
        }
    }

    /// Ledger rows: review time, pulled-at fallback and photo expiry.
    #[test]
    fn rows_and_expiry() {
        let urls = vec![
            "https://p/a.jpg?x-expires=1797210000&sig=1".to_owned(),
            "https://p/b.jpg?a=1&x-expires=1797206400".to_owned(),
            "https://p/c.jpg".to_owned(),
        ];
        assert_eq!(pictures_expire_at(&urls), Some(1_797_206_400_000));
        assert_eq!(pictures_expire_at(&["https://p/c.jpg?x-expires=0".to_owned()]), None);
        let mut n = normalize(
            "tokopedia",
            &json!({ "feedbackID": "7", "productRating": 5, "reviewCreateTime": "1797206400",
                     "imageAttachments": [{ "imageUrl": urls[1] }], "_productId": "1234567", "_shopifyHandle": "h" }),
        )
        .expect("normalised");
        let row = to_row("tokopedia", &n, "2026-12-14T10:00:00.000Z");
        assert_eq!(row["review_at"], "2026-12-14T00:00:00.000Z");
        assert_eq!(row["pictures_expire_at"], "2026-12-14T00:00:00.000Z");
        assert_eq!(row["rating"], json!(5));
        assert_eq!(row["variant_name"], Value::Null);
        // Shopee links do not expire; no time means the pull time, never 1970.
        n.created_unix = 0.0;
        let row = to_row("shopee", &n, "2026-12-14T10:00:00.000Z");
        assert_eq!(row["review_at"], "2026-12-14T10:00:00.000Z");
        assert_eq!(row["pictures_expire_at"], Value::Null);
    }

    /// Product ids follow each source's shape.
    #[test]
    fn product_ids() {
        assert!(valid_product_id("tokopedia", " 1234567 "));
        assert!(!valid_product_id("tokopedia", "12345"));
        assert!(!valid_product_id("tokopedia", "123_4567"));
        assert!(valid_product_id("shopee", "123_4567"));
        assert!(!valid_product_id("shopee", "12_4567"));
        assert!(!valid_product_id("shopee", "1234567"));
        assert_eq!(source_of(Some(&json!("shopee"))), Some("shopee"));
        assert_eq!(source_of(Some(&json!("lazada"))), None);
    }

    /// Discovery scores count Shopify words found in the marketplace title.
    #[test]
    fn discovery_scores() {
        assert_eq!(norm("  BPOM ✅ Serum 270's!! "), "bpom serum 270 s");
        assert!((score("Treelogy Serum Vitamin", "SERUM VITAMIN C Treelogy BPOM GRATIS ONGKIR") - 1.0).abs() < 1e-9);
        assert!((score("Treelogy Night Cream", "Treelogy Serum") - 1.0 / 3.0).abs() < 1e-9);
        assert!(score("A B", "A B").abs() < f64::EPSILON);
        assert!((round2(2.0 / 3.0) - 0.67).abs() < 1e-9);
    }

    /// The ingest secret must match exactly and must be set.
    #[test]
    fn bearer_parsing() {
        assert!(bearer_ok(Some("Bearer s3cret"), Some("s3cret")));
        assert!(!bearer_ok(Some("Bearer s3cre"), Some("s3cret")));
        assert!(!bearer_ok(Some("bearer s3cret"), Some("s3cret")));
        assert!(!bearer_ok(None, Some("s3cret")));
        assert!(!bearer_ok(Some("Bearer "), Some("")));
        assert!(!bearer_ok(Some("Bearer x"), None));
    }

    /// Review pages parse; GraphQL errors and empty answers are schema errors.
    #[test]
    fn page_parsing() {
        let page = parse_page(&json!({ "data": { "productrevGetProductReviewList": {
            "totalReviews": 12, "hasNext": true, "list": [{ "feedbackID": "1" }] } } }))
        .expect("page");
        assert_eq!((page.total, page.has_next, page.list.len()), (12, true, 1));
        assert_eq!(
            parse_page(&json!({ "errors": [{ "message": "Invalid request schema received" }, {}] })).err(),
            Some(PullError::Schema("Invalid request schema received; ?".to_owned()))
        );
        assert_eq!(
            parse_page(&Value::Null).err(),
            Some(PullError::Schema("empty_payload".to_owned()))
        );
    }

    /// JavaScript coercions used by the ports.
    #[test]
    fn js_semantics() {
        assert_eq!(js_string(&json!(12)), "12");
        assert_eq!(js_string(&json!(1.5)), "1.5");
        assert!(js_number(None).is_nan());
        assert!(js_number(Some(&json!("x"))).is_nan());
        assert!(js_number(Some(&Value::Null)).abs() < f64::EPSILON);
        assert!(!truthy(Some(&json!(""))));
        assert!(truthy(Some(&json!("0"))));
        assert_eq!(num_json(168.0), json!(168));
        assert_eq!(num_json(1.5), json!(1.5));
        assert!(already_copied(
            "https://x.supabase.co/storage/v1/object/public/review-photos/tokopedia/1-0.jpg"
        ));
        assert_eq!(image_ext("image/jpg"), Some("jpg"));
        assert_eq!(image_ext("image/gif"), None);
    }
}
