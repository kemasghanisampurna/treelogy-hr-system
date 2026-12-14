//! Pelanggan Eligible: `/api/eligible-customers`, `/bulk` and `/verify`.
//!
//! One grant goes, as in the Next.js app (`src/lib/eligible-customers/grant.ts`):
//!
//! 1. the customer exists in Shopify (find → create → tag `admin-created`),
//!    with the shop token `ADMIN_API_KEY`;
//! 2. the Combined Discount backend seeds the app database and the metafield
//!    (`POST {COMBINED_DISCOUNT_API_URL}/api/admin/customers`);
//! 3. the metafield `$app:combined-discount-state` is read back with the app's
//!    own token (`ADMIN_API_KEY_COMBINED_DISCOUNT`) as proof;
//! 4. the ledger row is upserted (`eligible.save`, as the caller under RLS).
//!
//! Outside calls stay here; every database step is one operation of 0106.

use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

use axum::{
    Extension, Router,
    extract::State,
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use bytes::Bytes;
use serde_json::{Map, Value, json};

use super::common::{GqlError, env, guard, http, iso_date, parse_iso_ms, shopify_configured, shopify_gql};
use crate::{
    compat::{reply, run},
    routes::Caller,
    state::AppState,
};

/// Tag marking customers created by an admin (filters, segments, re-grants).
const ADMIN_CREATED_TAG: &str = "admin-created";

/// Rows per bulk request (the screen sends its file in chunks of this size).
const MAX_BULK_ROWS: usize = 10;

/// Result code for a bulk row not started because the time budget ran out.
const OUT_OF_TIME: &str = "out_of_time";

/// Stop starting new bulk rows after this. Next.js allowed 240 s, but this API
/// ends every request after 30 s, so the budget leaves room for the last row.
const BULK_BUDGET: Duration = Duration::from_secs(15);

/// Limit of one Shopify Admin call (as in Next.js).
const SHOPIFY_TIMEOUT: Duration = Duration::from_secs(20);

/// Limit of the seeding call. Next.js waited 45 s; this API's 30 s request
/// limit would cut that off without an answer, so it gives up sooner.
const SEED_TIMEOUT: Duration = Duration::from_secs(20);

/// Limit of the metafield read (as in Next.js).
const METAFIELD_TIMEOUT: Duration = Duration::from_secs(15);

/// Direct lookup (primary storage, consistent at once, unlike the search index).
const BY_EMAIL: &str = "query CustomerByEmail($identifier: CustomerIdentifierInput!) {
  customerByIdentifier(identifier: $identifier) { id tags defaultEmailAddress { emailAddress } }
}";

/// Search-index lookup, the fallback.
const FIND: &str = "query FindCustomerByEmail($q: String!) {
  customers(first: 5, query: $q) {
    nodes { id tags defaultEmailAddress { emailAddress } }
  }
}";

/// Creates the customer.
const CREATE: &str = "mutation CreateEligibleCustomer($input: CustomerInput!) {
  customerCreate(input: $input) {
    customer { id tags defaultEmailAddress { emailAddress } }
    userErrors { field message }
  }
}";

/// Adds the missing tags.
const TAG: &str = "mutation TagEligibleCustomer($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) {
    node { id }
    userErrors { field message }
  }
}";

/// Reads the Combined Discount state metafield.
const READ_METAFIELD: &str = "query EligibleCustomerState($id: ID!, $namespace: String!, $key: String!) {
  customer(id: $id) {
    id
    metafield(namespace: $namespace, key: $key) { jsonValue compareDigest updatedAt }
  }
}";

/// The routes of Pelanggan Eligible.
///
/// # Returns
///
/// A router with `GET|POST /api/eligible-customers`, `POST /api/eligible-customers/bulk`
/// and `POST /api/eligible-customers/verify`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/eligible-customers", get(state_route).post(grant_route))
        .route("/api/eligible-customers/bulk", post(bulk_route))
        .route("/api/eligible-customers/verify", post(verify_route))
}

// ---- Values as JavaScript sees them ------------------------------------------

/// `String(v ?? "")` of JavaScript.
///
/// # Arguments
///
/// * `value` - Any JSON value (or nothing).
///
/// # Returns
///
/// Its string form; missing and `null` give `""`.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| js_string(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    }
}

/// JavaScript truthiness.
///
/// # Arguments
///
/// * `value` - Any JSON value (or nothing).
///
/// # Returns
///
/// `false` for missing, `null`, `false`, `0`, `NaN` and `""`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `Number(v)` when finite, else 0 (the `uses` rule of `cd-state.ts`).
///
/// # Arguments
///
/// * `value` - Any JSON value (or nothing).
///
/// # Returns
///
/// The number as JSON (whole numbers without a fraction, as `JSON.stringify`).
fn finite_number(value: Option<&Value>) -> Value {
    let number = match value {
        Some(Value::Null) => Some(0.0),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => {
            let s = s.trim();
            if s.is_empty() { Some(0.0) } else { s.parse::<f64>().ok() }
        }
        _ => None,
    };
    match number.filter(|f| f.is_finite()) {
        // Whole numbers inside the exactly representable range print as integers.
        #[allow(clippy::cast_possible_truncation, reason = "checked to be whole and within ±2^53")]
        Some(f) if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 => json!(f as i64),
        Some(f) => serde_json::Number::from_f64(f).map_or(json!(0), Value::Number),
        None => json!(0),
    }
}

/// `str.trim().slice(0, 120)` of a name field.
///
/// # Arguments
///
/// * `value` - The field (or nothing).
///
/// # Returns
///
/// The trimmed name, at most 120 characters.
fn clean_name(value: Option<&Value>) -> String {
    js_string(value).trim().chars().take(120).collect()
}

// ---- Validation (src/lib/eligible-customers/validate.ts) ------------------------

/// `normalizeEmail()`: trimmed and lower-cased.
///
/// # Arguments
///
/// * `value` - The raw e-mail (or nothing).
///
/// # Returns
///
/// The normalised address.
fn normalize_email(value: Option<&Value>) -> String {
    js_string(value).trim().to_lowercase()
}

/// A character the e-mail pattern excludes from both parts (`[^\s@"'<>()]`).
///
/// # Arguments
///
/// * `c` - The character.
///
/// # Returns
///
/// `true` when it may not appear.
fn email_forbidden(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}' || matches!(c, '@' | '"' | '\'' | '<' | '>' | '(' | ')')
}

/// `isValidEmail()`: `/^[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z0-9-]{2,}$/i`, at most 254 long.
///
/// # Arguments
///
/// * `email` - The normalised address.
///
/// # Returns
///
/// Whether it is accepted.
fn is_valid_email(email: &str) -> bool {
    if email.encode_utf16().count() > 254 {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    if local.is_empty() || local.chars().any(email_forbidden) || domain.chars().any(email_forbidden) {
        return false;
    }
    // The top-level part may not hold a dot, so it starts after the last one.
    let Some((host, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !host.is_empty() && tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `isValidSeedDate()`: `YYYY-MM-DD` and a real calendar day.
///
/// # Arguments
///
/// * `s` - The date text.
///
/// # Returns
///
/// Whether it is accepted.
fn is_valid_seed_date(s: &str) -> bool {
    let bytes = s.as_bytes();
    let shape = bytes.len() == 10
        && bytes.iter().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                *b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    shape && parse_iso_ms(s).map(iso_date).as_deref() == Some(s)
}

/// Adds `tag` to `out` unless it is empty or already there (first one wins).
///
/// # Arguments
///
/// * `out` - The list being built.
/// * `seen` - What `out` already holds.
/// * `tag` - The candidate, already trimmed.
fn push_unique(out: &mut Vec<String>, seen: &mut HashSet<String>, tag: &str) {
    if !tag.is_empty() && seen.insert(tag.to_owned()) {
        out.push(tag.to_owned());
    }
}

/// `splitTags()`: an array, or text split on `,`, `;` and `|`; trimmed, unique.
///
/// # Arguments
///
/// * `value` - The raw tags (or nothing).
///
/// # Returns
///
/// The tags in their first order.
fn split_tags(value: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    match value {
        Some(Value::Array(items)) => {
            for item in items {
                push_unique(&mut out, &mut seen, js_string(Some(item)).trim());
            }
        }
        other => {
            for part in js_string(other).split([',', ';', '|']) {
                push_unique(&mut out, &mut seen, part.trim());
            }
        }
    }
    out
}

/// HTTP status of a failed single grant (`statusFor()` of the route).
///
/// # Arguments
///
/// * `code` - The error code.
///
/// # Returns
///
/// The status.
fn status_for(code: &str) -> StatusCode {
    match code {
        "email_required" | "invalid_email" | "invalid_date" => StatusCode::BAD_REQUEST,
        "shopify_user_error" => StatusCode::UNPROCESSABLE_ENTITY,
        "shopify_not_configured" => StatusCode::SERVICE_UNAVAILABLE,
        "save_failed" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_GATEWAY,
    }
}

/// HTTP status of a failed verification (the `/verify` route).
///
/// # Arguments
///
/// * `code` - The error code.
///
/// # Returns
///
/// 404, 503 or 502.
fn verify_status(code: &str) -> StatusCode {
    match code {
        "not_found" => StatusCode::NOT_FOUND,
        "verify_not_configured" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::BAD_GATEWAY,
    }
}

// ---- Readiness ------------------------------------------------------------------

/// `seedConfigured()`: the Combined Discount backend URL and secret are set.
///
/// # Returns
///
/// Whether eligibility can be seeded.
fn seed_configured() -> bool {
    env("COMBINED_DISCOUNT_API_URL").is_some() && env("COMBINED_DISCOUNT_ADMIN_SECRET").is_some()
}

/// `cdTokenConfigured()`: the metafield can be read back.
///
/// # Returns
///
/// Whether `STORE_NAME` and `ADMIN_API_KEY_COMBINED_DISCOUNT` are set.
fn cd_token_configured() -> bool {
    env("STORE_NAME").is_some() && env("ADMIN_API_KEY_COMBINED_DISCOUNT").is_some()
}

/// `storeHandle()`: the shop handle before `.myshopify.com`, for admin links.
///
/// # Returns
///
/// The handle, or `null`.
fn store_handle() -> Value {
    env("STORE_NAME").map_or(Value::Null, |s| json!(s.split('.').next().unwrap_or_default()))
}

// ---- Outcome of one grant ---------------------------------------------------------

/// `GrantResult` of the Next.js app.
#[derive(Debug, Clone, PartialEq)]
struct Outcome {
    /// The normalised e-mail.
    email: String,
    /// The ledger row, when the grant got that far.
    customer: Option<Value>,
    /// Error code, when it did not.
    error: Option<String>,
    /// Detail of the error, if any.
    detail: Option<String>,
}

impl Outcome {
    /// A failed grant.
    ///
    /// # Arguments
    ///
    /// * `email` - The e-mail.
    /// * `code` - Error code.
    /// * `detail` - Detail, if any.
    ///
    /// # Returns
    ///
    /// The outcome.
    fn failed(email: &str, code: &str, detail: Option<String>) -> Self {
        Self {
            email: email.to_owned(),
            customer: None,
            error: Some(code.to_owned()),
            detail,
        }
    }

    /// The JSON shape (`undefined` members left out, as `JSON.stringify`).
    ///
    /// # Returns
    ///
    /// `{ email, ok, customer?, error?, detail? }`.
    fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("email".into(), json!(self.email));
        out.insert("ok".into(), json!(self.error.is_none()));
        if let Some(customer) = &self.customer {
            out.insert("customer".into(), customer.clone());
        }
        if let Some(code) = &self.error {
            out.insert("error".into(), json!(code));
        }
        if let Some(detail) = &self.detail {
            out.insert("detail".into(), json!(detail));
        }
        Value::Object(out)
    }

    /// The error body of the single-row routes, `{ error, detail? }`.
    ///
    /// # Returns
    ///
    /// The body.
    fn error_body(&self) -> Value {
        let mut out = Map::new();
        out.insert("error".into(), json!(self.error.clone().unwrap_or_default()));
        if let Some(detail) = &self.detail {
            out.insert("detail".into(), json!(detail));
        }
        Value::Object(out)
    }
}

// ---- Shopify customer (src/lib/eligible-customers/shopify.ts) ---------------------

/// A Shopify step that failed (`ShopifyError`).
#[derive(Debug, Clone, PartialEq, Eq)]
struct ShopifyFail {
    /// Error code.
    code: &'static str,
    /// Shopify's messages, if any.
    detail: Option<String>,
}

impl From<GqlError> for ShopifyFail {
    /// The codes of this screen: access denied reads `shopify_forbidden_customers`.
    ///
    /// # Arguments
    ///
    /// * `e` - The GraphQL failure.
    ///
    /// # Returns
    ///
    /// The failure.
    fn from(e: GqlError) -> Self {
        match e {
            GqlError::NotConfigured => Self {
                code: "shopify_not_configured",
                detail: None,
            },
            GqlError::Forbidden(detail) => Self {
                code: "shopify_forbidden_customers",
                detail,
            },
            GqlError::Failed(detail) => Self {
                code: "shopify_error",
                detail,
            },
        }
    }
}

/// A customer as this screen needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ShopifyCustomer {
    /// GID.
    id: String,
    /// Lower-cased default e-mail.
    email: String,
    /// Tags.
    tags: Vec<String>,
}

/// One Admin call with the shop token (three tries when throttled).
///
/// # Arguments
///
/// * `query` - The GraphQL document.
/// * `variables` - Its variables.
///
/// # Returns
///
/// The `data` member.
///
/// # Errors
///
/// [`ShopifyFail`] with this screen's codes.
async fn gql(query: &str, variables: &Value) -> Result<Value, ShopifyFail> {
    shopify_gql("ADMIN_API_KEY", query, Some(variables), 3, SHOPIFY_TIMEOUT)
        .await
        .map_err(ShopifyFail::from)
}

/// `mapNode()`.
///
/// # Arguments
///
/// * `node` - A customer node.
///
/// # Returns
///
/// The customer.
fn map_node(node: &Value) -> ShopifyCustomer {
    ShopifyCustomer {
        id: js_string(node.get("id")),
        email: js_string(node.pointer("/defaultEmailAddress/emailAddress")).to_lowercase(),
        tags: node
            .get("tags")
            .and_then(Value::as_array)
            .map(|tags| tags.iter().map(|t| js_string(Some(t))).collect())
            .unwrap_or_default(),
    }
}

/// The `message`s of a `userErrors` list, joined with `"; "`.
///
/// # Arguments
///
/// * `errors` - The list.
///
/// # Returns
///
/// The joined messages (empty when none).
fn user_error_text(errors: &[Value]) -> String {
    errors
        .iter()
        .filter_map(|e| e.get("message").and_then(Value::as_str))
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
}

/// `findCustomerByEmail()`: the customer whose e-mail is exactly this one.
///
/// # Arguments
///
/// * `email` - The address.
///
/// # Returns
///
/// The customer, or `None`.
///
/// # Errors
///
/// A failed Shopify call.
async fn find_customer(email: &str) -> Result<Option<ShopifyCustomer>, ShopifyFail> {
    let target = email.trim().to_lowercase();
    let direct = gql(BY_EMAIL, &json!({ "identifier": { "emailAddress": target } })).await?;
    if let Some(node) = direct.get("customerByIdentifier").filter(|n| truthy(Some(n))) {
        return Ok(Some(map_node(node)));
    }
    let query = format!("email:\"{}\"", target.replace('"', ""));
    let data = gql(FIND, &json!({ "q": query })).await?;
    Ok(data
        .pointer("/customers/nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| nodes.iter().map(map_node).find(|c| c.email == target)))
}

/// `createCustomer()`; "already been taken" means it exists but no lookup saw
/// it yet, so it is looked up again (after 1, 2 and 3 s) before giving up.
///
/// # Arguments
///
/// * `email` - The address.
/// * `first_name` - First name (may be empty).
/// * `last_name` - Last name (may be empty).
/// * `tags` - Tags to set.
///
/// # Returns
///
/// The customer.
///
/// # Errors
///
/// `shopify_user_error` with Shopify's messages, or a failed call.
async fn create_customer(
    email: &str,
    first_name: &str,
    last_name: &str,
    tags: &[String],
) -> Result<ShopifyCustomer, ShopifyFail> {
    let mut input = Map::new();
    input.insert("email".into(), json!(email.trim().to_lowercase()));
    if !first_name.trim().is_empty() {
        input.insert("firstName".into(), json!(first_name.trim()));
    }
    if !last_name.trim().is_empty() {
        input.insert("lastName".into(), json!(last_name.trim()));
    }
    input.insert("tags".into(), json!(tags));
    let data = gql(CREATE, &json!({ "input": input })).await?;
    let payload = data.get("customerCreate").cloned().unwrap_or(Value::Null);
    let errors = payload
        .get("userErrors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    match payload.get("customer").filter(|c| truthy(Some(c))) {
        Some(customer) if errors.is_empty() => Ok(map_node(customer)),
        _ => {
            let taken = errors.iter().any(|e| {
                e.get("message")
                    .and_then(Value::as_str)
                    .is_some_and(|m| m.to_lowercase().contains("already been taken"))
            });
            if taken {
                for attempt in 1..=3_u64 {
                    tokio::time::sleep(Duration::from_millis(1000 * attempt)).await;
                    if let Some(found) = find_customer(email).await? {
                        return Ok(found);
                    }
                }
            }
            let detail = user_error_text(&errors);
            Err(ShopifyFail {
                code: "shopify_user_error",
                detail: (!detail.is_empty()).then_some(detail),
            })
        }
    }
}

/// `ensureTags()`: adds the wanted tags the customer lacks (no call when none).
///
/// # Arguments
///
/// * `customer` - The customer.
/// * `wanted` - Tags it must carry.
///
/// # Returns
///
/// Its tags afterwards.
///
/// # Errors
///
/// `shopify_user_error`, or a failed call.
async fn ensure_tags(customer: &ShopifyCustomer, wanted: &[String]) -> Result<Vec<String>, ShopifyFail> {
    let have: HashSet<String> = customer.tags.iter().map(|t| t.to_lowercase()).collect();
    let missing: Vec<String> = wanted
        .iter()
        .filter(|t| !t.is_empty() && !have.contains(&t.to_lowercase()))
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(customer.tags.clone());
    }
    let data = gql(TAG, &json!({ "id": customer.id, "tags": missing })).await?;
    let errors = data
        .pointer("/tagsAdd/userErrors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !errors.is_empty() {
        // Next.js passed the joined text even when it was empty.
        return Err(ShopifyFail {
            code: "shopify_user_error",
            detail: Some(user_error_text(&errors)),
        });
    }
    Ok(customer.tags.iter().cloned().chain(missing).collect())
}

/// `ensureShopifyCustomer()`: find, else create; the marker tag always set.
///
/// # Arguments
///
/// * `email` - The address.
/// * `first_name` - First name.
/// * `last_name` - Last name.
/// * `tags` - Extra tags.
///
/// # Returns
///
/// The customer (with its final tags) and whether it was created now.
///
/// # Errors
///
/// The failed Shopify step.
async fn ensure_customer(
    email: &str,
    first_name: &str,
    last_name: &str,
    tags: &[String],
) -> Result<(ShopifyCustomer, bool), ShopifyFail> {
    let tags = with_marker(tags);
    if let Some(existing) = find_customer(email).await? {
        let merged = ensure_tags(&existing, &tags).await?;
        return Ok((
            ShopifyCustomer {
                tags: merged,
                ..existing
            },
            false,
        ));
    }
    let created = create_customer(email, first_name, last_name, &tags).await?;
    Ok((created, true))
}

/// `[...new Set([ADMIN_CREATED_TAG, ...tags])]` with the tags trimmed.
///
/// # Arguments
///
/// * `tags` - The tags.
///
/// # Returns
///
/// The marker first, then the others, unique.
fn with_marker(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    push_unique(&mut out, &mut seen, ADMIN_CREATED_TAG);
    for tag in tags {
        push_unique(&mut out, &mut seen, tag.trim());
    }
    out
}

// ---- Seeding (src/lib/eligible-customers/seed.ts) ---------------------------------

/// What the Combined Discount backend answered.
#[derive(Debug, Clone, PartialEq)]
enum Seeded {
    /// Seeded.
    Ok {
        /// The customer GID the backend saw, if it gave one.
        customer_id: Option<String>,
        /// `seeded.firstPurchaseAt`.
        first_purchase_at: Option<String>,
        /// `seeded.campaigns` as `{ key, qualifiedAt }`.
        campaigns: Vec<Value>,
    },
    /// Not seeded: code and detail.
    Failed(String, Option<String>),
}

/// The error code of a refused seeding (table §3.2 of the flow document).
///
/// # Arguments
///
/// * `status` - HTTP status of the answer.
///
/// # Returns
///
/// `seed_unauthorized`, `seed_user_error`, `seed_no_campaign` or `seed_failed`.
fn seed_code(status: u16) -> &'static str {
    match status {
        401 => "seed_unauthorized",
        422 => "seed_user_error",
        409 => "seed_no_campaign",
        _ => "seed_failed",
    }
}

/// The detail of a refused seeding: `error`, else the `userErrors` messages,
/// else `message`, else `HTTP <status>`.
///
/// # Arguments
///
/// * `status` - HTTP status.
/// * `body` - The answer (`null` when it was not JSON).
///
/// # Returns
///
/// The detail.
fn seed_detail(status: u16, body: &Value) -> String {
    let detail = if let Some(error) = body.get("error").and_then(Value::as_str) {
        error.to_owned()
    } else if let Some(errors) = body.get("userErrors").and_then(Value::as_array) {
        user_error_text(errors)
    } else {
        body.get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    if detail.is_empty() {
        format!("HTTP {status}")
    } else {
        detail
    }
}

/// The successful seeding answer.
///
/// # Arguments
///
/// * `body` - `{ customerId, created, seeded: { firstPurchaseAt, campaigns } }`.
///
/// # Returns
///
/// [`Seeded::Ok`].
fn seed_ok(body: &Value) -> Seeded {
    let seeded = body
        .get("seeded")
        .filter(|s| truthy(Some(s)))
        .cloned()
        .unwrap_or(Value::Null);
    let campaigns = seeded
        .get("campaigns")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter(|c| c.get("key").is_some_and(Value::is_string))
                .map(|c| json!({ "key": js_string(c.get("key")), "qualifiedAt": js_string(c.get("qualifiedAt")) }))
                .collect()
        })
        .unwrap_or_default();
    Seeded::Ok {
        customer_id: body.get("customerId").and_then(Value::as_str).map(str::to_owned),
        first_purchase_at: seeded.get("firstPurchaseAt").and_then(Value::as_str).map(str::to_owned),
        campaigns,
    }
}

/// `seedEligibility()`: asks the Combined Discount backend to seed the customer.
///
/// # Arguments
///
/// * `body` - `{ email, customerId, firstName, lastName, tags, campaignKeys, seedDate }`.
///
/// # Returns
///
/// What happened (never an error: a failed seeding is recorded, not raised).
async fn seed_eligibility(body: &Value) -> Seeded {
    let (Some(base), Some(secret)) = (env("COMBINED_DISCOUNT_API_URL"), env("COMBINED_DISCOUNT_ADMIN_SECRET")) else {
        return Seeded::Failed("seed_not_configured".into(), None);
    };
    let url = format!("{}/api/admin/customers", base.trim_end_matches('/'));
    let Ok(response) = http()
        .post(url)
        .header("X-Admin-Secret", secret)
        .timeout(SEED_TIMEOUT)
        .json(body)
        .send()
        .await
    else {
        return Seeded::Failed("seed_unreachable".into(), None);
    };
    let status = response.status();
    let answer = response.json::<Value>().await.unwrap_or(Value::Null);
    if status.is_success() {
        seed_ok(&answer)
    } else {
        Seeded::Failed(
            seed_code(status.as_u16()).into(),
            Some(seed_detail(status.as_u16(), &answer)),
        )
    }
}

// ---- Metafield read (src/lib/eligible-customers/cd-state.ts) ----------------------

/// The metafield answer mapped to `MetafieldState`.
///
/// # Arguments
///
/// * `customer` - `data.customer` of the answer.
///
/// # Returns
///
/// `{ exists, firstPurchaseAt, campaigns, updatedAt }`.
fn map_metafield(customer: &Value) -> Value {
    let Some(field) = customer.get("metafield").filter(|m| truthy(Some(m))) else {
        return json!({ "exists": false, "firstPurchaseAt": null, "campaigns": [], "updatedAt": null });
    };
    let value = field.get("jsonValue").cloned().unwrap_or(Value::Null);
    let campaigns: Vec<Value> = value
        .get("campaigns")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter(|c| c.get("key").is_some_and(Value::is_string))
                .map(|c| {
                    json!({
                        "key": js_string(c.get("key")),
                        "qualifiedAt": c.get("qualifiedAt").filter(|q| q.is_string()).cloned().unwrap_or(Value::Null),
                        "uses": finite_number(c.get("uses")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "exists": true,
        "firstPurchaseAt": value.get("firstPurchaseAt").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "campaigns": campaigns,
        "updatedAt": field.get("updatedAt").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
    })
}

/// `readCustomerStateMetafield()`: what the checkout Function really sees.
///
/// # Arguments
///
/// * `customer_gid` - The customer.
///
/// # Returns
///
/// The state, or `None` when it could not be read (not "empty").
async fn read_metafield(customer_gid: &str) -> Option<Value> {
    let (store, token) = (env("STORE_NAME")?, env("ADMIN_API_KEY_COMBINED_DISCOUNT")?);
    if customer_gid.is_empty() {
        return None;
    }
    let url = format!(
        "https://{store}/admin/api/{}/graphql.json",
        super::common::SHOPIFY_API_VERSION
    );
    let body = json!({
        "query": READ_METAFIELD,
        "variables": { "id": customer_gid, "namespace": "$app", "key": "combined-discount-state" },
    });
    let response = http()
        .post(url)
        .header("X-Shopify-Access-Token", token)
        .timeout(METAFIELD_TIMEOUT)
        .json(&body)
        .send()
        .await
        .ok()?;
    let answer = response.json::<Value>().await.ok()?;
    if answer.get("errors").is_some() {
        return None;
    }
    let customer = answer.pointer("/data/customer").filter(|c| truthy(Some(c)))?;
    Some(map_metafield(customer))
}

// ---- Grant and verify ---------------------------------------------------------------

/// Runs an operation and returns its body, or the error code and detail it gave.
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
/// The body.
///
/// # Errors
///
/// `(code, detail)`; a database failure reads `save_failed`.
async fn op(state: &AppState, caller: &Caller, op: &str, args: &Value) -> Result<Value, (String, Option<String>)> {
    match run(state, caller, op, args).await {
        Ok((status, body)) if status.is_success() => Ok(body),
        Ok((_, body)) => Err((
            body.get("error")
                .and_then(Value::as_str)
                .unwrap_or("save_failed")
                .to_owned(),
            body.get("detail").and_then(Value::as_str).map(str::to_owned),
        )),
        Err(failure) => Err(("save_failed".to_owned(), Some(failure.to_string()))),
    }
}

/// `grantOne()`: one grant from start to ledger (form, import row, retry button).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (the ledger is written as them).
/// * `input` - `GrantInput`.
///
/// # Returns
///
/// The outcome; seeding failures live in `customer.seedStatus`, not here.
async fn grant_one(state: &AppState, caller: &Caller, input: &Value) -> Outcome {
    let email = normalize_email(input.get("email"));
    if email.is_empty() {
        return Outcome::failed(&email, "email_required", None);
    }
    if !is_valid_email(&email) {
        return Outcome::failed(&email, "invalid_email", None);
    }
    let seed_date = Some(js_string(input.get("seedDate")).trim().to_owned()).filter(|s| !s.is_empty());
    if seed_date.as_deref().is_some_and(|d| !is_valid_seed_date(d)) {
        return Outcome::failed(&email, "invalid_date", None);
    }
    if !shopify_configured() {
        return Outcome::failed(&email, "shopify_not_configured", None);
    }

    let first_name = clean_name(input.get("firstName"));
    let last_name = clean_name(input.get("lastName"));
    let tags = split_tags(input.get("tags"));
    let source = if input.get("source").and_then(Value::as_str) == Some("import") {
        "import"
    } else {
        "manual"
    };

    // 1. The customer in Shopify. A failure is still written to the ledger, so
    //    "retry what is not eligible yet" knows about it.
    let (customer, created) = match ensure_customer(&email, &first_name, &last_name, &tags).await {
        Ok(found) => found,
        Err(fail) => {
            let record = json!({
                "email": email, "firstName": first_name, "lastName": last_name, "source": source,
                "code": fail.code, "detail": fail.detail,
            });
            // Best effort, as in Next.js.
            let _ = run(state, caller, "eligible.record_failure", &record).await;
            return Outcome::failed(&email, fail.code, fail.detail);
        }
    };
    let mut shopify_id = customer.id.clone();

    // 2. Seeding eligibility.
    let mut save = json!({
        "seedStatus": "pending", "seedError": null, "seedErrorDetail": null,
        "seedFirstPurchaseAt": null, "seedCampaigns": [],
    });
    if seed_configured() {
        let keys = input.get("campaignKeys").filter(|k| match k {
            Value::Array(list) => !list.is_empty(),
            Value::String(s) => !s.is_empty(),
            _ => false,
        });
        let request = json!({
            "email": email,
            "customerId": shopify_id,
            "firstName": Some(&first_name).filter(|s| !s.is_empty()),
            "lastName": Some(&last_name).filter(|s| !s.is_empty()),
            "tags": with_marker(&tags),
            "campaignKeys": keys,
            "seedDate": seed_date,
        });
        match seed_eligibility(&request).await {
            Seeded::Ok {
                customer_id,
                first_purchase_at,
                campaigns,
            } => {
                save["seedStatus"] = json!("seeded");
                save["seedFirstPurchaseAt"] = json!(first_purchase_at);
                save["seedCampaigns"] = json!(campaigns);
                // The backend may know the id first (a merge in Shopify): trust it.
                if let Some(id) = customer_id.filter(|id| !id.is_empty()) {
                    shopify_id = id;
                }
            }
            Seeded::Failed(code, detail) => {
                save["seedStatus"] = json!("failed");
                save["seedError"] = json!(code);
                save["seedErrorDetail"] = json!(detail);
            }
        }
    } else {
        save["seedError"] = json!("seed_not_configured");
    }

    // 2b. Proof: what the metafield really holds (a failed read is no failure).
    let metafield = if cd_token_configured() {
        read_metafield(&shopify_id).await
    } else {
        None
    };

    // 3. The ledger.
    save["email"] = json!(email);
    save["shopifyCustomerId"] = json!(shopify_id);
    save["firstName"] = json!(first_name);
    save["lastName"] = json!(last_name);
    save["tags"] = json!(customer.tags);
    save["created"] = json!(created);
    save["seedDate"] = json!(seed_date);
    save["source"] = json!(source);
    save["metafield"] = metafield.unwrap_or(Value::Null);
    match op(state, caller, "eligible.save", &save).await {
        Ok(body) => Outcome {
            email,
            customer: body.get("customer").cloned(),
            error: None,
            detail: None,
        },
        Err((_, detail)) => Outcome::failed(&email, "save_failed", detail),
    }
}

/// `verifyOne()`: reads the metafield again and stores it in the ledger.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `raw_email` - The e-mail as sent.
///
/// # Returns
///
/// The outcome.
async fn verify_one(state: &AppState, caller: &Caller, raw_email: Option<&Value>) -> Outcome {
    let email = normalize_email(raw_email);
    if !cd_token_configured() {
        return Outcome::failed(&email, "verify_not_configured", None);
    }
    let row = match op(state, caller, "eligible.get", &json!({ "email": email })).await {
        Ok(body) => body.get("customer").cloned().unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };
    if row.is_null() {
        return Outcome::failed(&email, "not_found", None);
    }
    let Some(gid) = row
        .get("shopifyCustomerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Outcome::failed(&email, "verify_no_customer", None);
    };
    let Some(metafield) = read_metafield(gid).await else {
        return Outcome::failed(&email, "verify_failed", None);
    };
    match op(
        state,
        caller,
        "eligible.set_verified",
        &json!({ "email": email, "metafield": metafield }),
    )
    .await
    {
        Ok(body) => Outcome {
            email,
            customer: body.get("customer").cloned(),
            error: None,
            detail: None,
        },
        Err((_, detail)) => Outcome::failed(&email, "save_failed", detail),
    }
}

/// `readState()`: the ledger plus the readiness of the three credentials.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (the ledger is read under RLS).
///
/// # Returns
///
/// `EligibleState`.
async fn read_state(state: &AppState, caller: &Caller) -> Value {
    let customers = match run(state, caller, "eligible.state", &json!({})).await {
        Ok((status, body)) if status.is_success() => body.get("customers").cloned().unwrap_or_else(|| json!([])),
        _ => json!([]),
    };
    json!({
        "customers": customers,
        "shopifyReady": shopify_configured(),
        "seedReady": seed_configured(),
        "verifyReady": cd_token_configured(),
        "storeHandle": store_handle(),
    })
}

// ---- Routes ---------------------------------------------------------------------------

/// `GET /api/eligible-customers` (`customers.view`): `{ state }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// The screen state, or 401/403.
async fn state_route(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    if let Err(denied) = guard(&state, &caller, "customers.view").await {
        return denied;
    }
    reply(StatusCode::OK, json!({ "state": read_state(&state, &caller).await }))
}

/// `POST /api/eligible-customers` (`customers.grant`): one grant (form or retry).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `GrantInput`.
///
/// # Returns
///
/// 201 `{ customer, state }`, or `{ error, detail? }` with the status of `statusFor()`.
async fn grant_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = guard(&state, &caller, "customers.grant").await {
        return denied;
    }
    let Ok(input @ (Value::Object(_) | Value::Array(_))) = serde_json::from_slice::<Value>(&body) else {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "invalid_json" }));
    };
    let outcome = grant_one(&state, &caller, &input).await;
    if let Some(code) = &outcome.error {
        return reply(status_for(code), outcome.error_body());
    }
    reply(
        StatusCode::CREATED,
        json!({ "customer": outcome.customer, "state": read_state(&state, &caller).await }),
    )
}

/// `POST /api/eligible-customers/bulk` (`customers.grant`): one chunk of ≤10 rows.
///
/// Rows run in order; once the time budget is spent the rest answer
/// `out_of_time` and the screen sends them again.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ rows: GrantInput[] }`.
///
/// # Returns
///
/// `{ results, state }`, or 400 `no_rows` / `too_many_rows`.
async fn bulk_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = guard(&state, &caller, "customers.grant").await {
        return denied;
    }
    let body = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
    let rows = body.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
    if rows.is_empty() {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "no_rows" }));
    }
    if rows.len() > MAX_BULK_ROWS {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "too_many_rows" }));
    }
    let started = Instant::now();
    let mut results = Vec::with_capacity(rows.len());
    for row in rows {
        if started.elapsed() > BULK_BUDGET {
            results.push(Outcome::failed(&js_string(row.get("email")), OUT_OF_TIME, None).to_json());
            continue;
        }
        let mut row = match row {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        if row.get("source").is_none_or(Value::is_null) {
            row.insert("source".into(), json!("import"));
        }
        results.push(grant_one(&state, &caller, &Value::Object(row)).await.to_json());
    }
    reply(
        StatusCode::OK,
        json!({ "results": results, "state": read_state(&state, &caller).await }),
    )
}

/// `POST /api/eligible-customers/verify` (`customers.grant`): reads the metafield again.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ email }`.
///
/// # Returns
///
/// `{ customer, state }`; 400 `email_required`, 404 `not_found`,
/// 503 `verify_not_configured`, else 502.
async fn verify_route(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    if let Err(denied) = guard(&state, &caller, "customers.grant").await {
        return denied;
    }
    let body = serde_json::from_slice::<Value>(&body).unwrap_or_else(|_| json!({}));
    let email = body.get("email");
    if !truthy(email) {
        return reply(StatusCode::BAD_REQUEST, json!({ "error": "email_required" }));
    }
    let outcome = verify_one(&state, &caller, email).await;
    if let Some(code) = &outcome.error {
        return reply(verify_status(code), outcome.error_body());
    }
    reply(
        StatusCode::OK,
        json!({ "customer": outcome.customer, "state": read_state(&state, &caller).await }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The e-mail pattern of `validate.ts`.
    #[test]
    fn emails() {
        assert!(is_valid_email("a@b.co"));
        assert!(is_valid_email("first.last+x@mail.example.com"));
        assert!(is_valid_email("x@sub.domain-1.id"));
        assert!(!is_valid_email("a@b.c"));
        assert!(!is_valid_email("ab.co"));
        assert!(!is_valid_email("a@b@c.co"));
        assert!(!is_valid_email("a b@c.co"));
        assert!(!is_valid_email("\"a\"@c.co"));
        assert!(!is_valid_email("a@c.c_o"));
        assert!(!is_valid_email("@c.co"));
        assert!(!is_valid_email(&format!("{}@b.co", "a".repeat(250))));
        assert_eq!(normalize_email(Some(&json!("  Foo@Bar.COM "))), "foo@bar.com");
        assert_eq!(normalize_email(None), "");
        assert_eq!(normalize_email(Some(&json!(12))), "12");
    }

    /// The part before the top-level domain may not be empty (JavaScript backtracking).
    #[test]
    fn email_dot_host() {
        // "a@.co": the domain part must match `[^…]+\.` — "." has no character
        // before the last dot, so JavaScript rejects it too.
        assert!(!is_valid_email("a@.co"));
        // "a@..co": "." then ".co" — JavaScript accepts it.
        assert!(is_valid_email("a@..co"));
    }

    /// Seed dates are real `YYYY-MM-DD` days.
    #[test]
    fn seed_dates() {
        assert!(is_valid_seed_date("2026-12-14"));
        assert!(is_valid_seed_date("2024-02-29"));
        assert!(!is_valid_seed_date("2026-02-29"));
        assert!(!is_valid_seed_date("2026-13-01"));
        assert!(!is_valid_seed_date("2026-1-01"));
        assert!(!is_valid_seed_date("14/12/2026"));
        assert!(!is_valid_seed_date("2026-12-14T00:00:00Z"));
    }

    /// Tags split on `,` `;` `|`, trimmed and unique; arrays kept in order.
    #[test]
    fn tags() {
        assert_eq!(
            split_tags(Some(&json!("vip, admin-created ;lain|vip"))),
            ["vip", "admin-created", "lain"]
        );
        assert_eq!(split_tags(Some(&json!([" a ", "b", "a", ""]))), ["a", "b"]);
        assert!(split_tags(None).is_empty());
        assert_eq!(
            with_marker(&["vip".into(), "admin-created".into()]),
            ["admin-created", "vip"]
        );
    }

    /// HTTP statuses of the single grant and the verify route.
    #[test]
    fn statuses() {
        assert_eq!(status_for("invalid_email"), StatusCode::BAD_REQUEST);
        assert_eq!(status_for("invalid_date"), StatusCode::BAD_REQUEST);
        assert_eq!(status_for("shopify_user_error"), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(status_for("shopify_not_configured"), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(status_for("shopify_forbidden_customers"), StatusCode::BAD_GATEWAY);
        assert_eq!(status_for("save_failed"), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(status_for("shopify_error"), StatusCode::BAD_GATEWAY);
        assert_eq!(verify_status("not_found"), StatusCode::NOT_FOUND);
        assert_eq!(verify_status("verify_not_configured"), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(verify_status("save_failed"), StatusCode::BAD_GATEWAY);
        assert_eq!(
            ShopifyFail::from(GqlError::Forbidden(Some("x".into()))).code,
            "shopify_forbidden_customers"
        );
    }

    /// Seeding errors and answers as `seed.ts` reads them.
    #[test]
    fn seeding() {
        assert_eq!(seed_code(401), "seed_unauthorized");
        assert_eq!(seed_code(422), "seed_user_error");
        assert_eq!(seed_code(409), "seed_no_campaign");
        assert_eq!(seed_code(500), "seed_failed");
        assert_eq!(seed_detail(500, &json!({ "error": "boom" })), "boom");
        assert_eq!(
            seed_detail(422, &json!({ "userErrors": [{ "message": "a" }, { "message": "b" }] })),
            "a; b"
        );
        assert_eq!(seed_detail(422, &json!({ "userErrors": [] })), "HTTP 422");
        assert_eq!(seed_detail(500, &json!({ "message": "m" })), "m");
        assert_eq!(seed_detail(502, &Value::Null), "HTTP 502");
        let ok = seed_ok(&json!({
            "customerId": "gid://shopify/Customer/9",
            "seeded": { "firstPurchaseAt": "2000-01-01", "campaigns": [{ "key": "k", "qualifiedAt": 5 }, { "key": 1 }] }
        }));
        assert_eq!(
            ok,
            Seeded::Ok {
                customer_id: Some("gid://shopify/Customer/9".into()),
                first_purchase_at: Some("2000-01-01".into()),
                campaigns: vec![json!({ "key": "k", "qualifiedAt": "5" })],
            }
        );
    }

    /// Names are trimmed and cut at 120 characters.
    #[test]
    fn names() {
        assert_eq!(clean_name(Some(&json!("  Budi  "))), "Budi");
        assert_eq!(clean_name(None), "");
        assert_eq!(clean_name(Some(&json!("x".repeat(130)))).len(), 120);
    }

    /// The metafield read maps like `cd-state.ts`.
    #[test]
    fn metafield() {
        assert_eq!(
            map_metafield(&json!({ "metafield": null })),
            json!({ "exists": false, "firstPurchaseAt": null, "campaigns": [], "updatedAt": null })
        );
        let state = map_metafield(&json!({ "metafield": {
            "jsonValue": { "firstPurchaseAt": "2000-01-01", "campaigns": [
                { "key": "a", "qualifiedAt": "2026-01-01", "uses": "2" },
                { "key": "b", "uses": "x" },
                { "key": "c", "uses": 1.5 },
                { "nokey": true }
            ] },
            "updatedAt": "2026-12-01T00:00:00Z"
        } }));
        assert_eq!(
            state,
            json!({
                "exists": true,
                "firstPurchaseAt": "2000-01-01",
                "campaigns": [
                    { "key": "a", "qualifiedAt": "2026-01-01", "uses": 2 },
                    { "key": "b", "qualifiedAt": null, "uses": 0 },
                    { "key": "c", "qualifiedAt": null, "uses": 1.5 }
                ],
                "updatedAt": "2026-12-01T00:00:00Z"
            })
        );
    }

    /// Results leave out what JavaScript would leave `undefined`.
    #[test]
    fn outcome_shape() {
        let out = Outcome::failed("a@b.co", OUT_OF_TIME, None);
        assert_eq!(
            out.to_json(),
            json!({ "email": "a@b.co", "ok": false, "error": "out_of_time" })
        );
        assert_eq!(out.error_body(), json!({ "error": "out_of_time" }));
        assert!(truthy(Some(&json!("x"))));
        assert!(!truthy(Some(&json!(""))));
        assert!(!truthy(Some(&json!(0))));
    }
}
