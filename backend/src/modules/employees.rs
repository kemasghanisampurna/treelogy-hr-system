//! Karyawan (employees), kontrak (contracts, contracts/doc) and foto KTP (ktp/photo).
//!
//! The employees page reads one operation (`employees.page`). The route
//! handlers of the Next.js app are kept at their addresses, with the same
//! bodies, status codes and error codes, so the copied components
//! (`employees-view`, `contracts-card`) work unchanged. Each one runs `hris.*`
//! functions (migration 0103) as the caller, so row level security decides as
//! it did for the Next.js app; a reply may carry `_status`, used as the HTTP
//! status and removed from the body.
//!
//! ```text
//! POST   /api/employees       create (NIK, optional KTP scan, login account)
//! PATCH  /api/employees       update (optional KTP scan)
//! POST   /api/contracts       add a contract      PATCH same: edit    DELETE same: remove
//! GET    /api/contracts/doc   ?path=  302 to a short-lived link to a contract document
//! GET    /api/ktp/photo       ?path=  302 to a short-lived link to a KTP scan
//! ```
//!
//! Files sent inside the JSON body as data URLs (the KTP scan, and the
//! contract document of the Next.js fallback path) are stored here, under the
//! caller's own token: the bucket policies (HR uploads; HR or the employee
//! whose folder it is reads) decide. Creating an employee also creates the
//! login account with the Auth Admin API, as the Next.js app did with its
//! service-role client, after the insert (HR only, by RLS) succeeded; the
//! profile is then linked by a `SECURITY DEFINER` function that repeats that
//! check.

use std::collections::HashMap;

use axum::{
    Extension, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use base64::{
    Engine as _, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use bytes::Bytes;
use serde_json::{Map, Value, json};

use crate::{
    compat::{answer, error, fail, open_signed, reply, run},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
    storage,
};

/// Operations of this module (migration 0103). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("employees.page", "select hris.employees_page()"),
    write("employees.create", "select hris.employees_create($1)"),
    write("employees.update", "select hris.employees_update($1)"),
    write("employees.link_account", "select hris.employees_link_account($1)"),
    write("contracts.create", "select hris.contracts_create($1)"),
    read("contracts.owner", "select hris.contracts_owner($1)"),
    write("contracts.update", "select hris.contracts_update($1)"),
    write("contracts.delete", "select hris.contracts_delete($1)"),
];

/// Bucket of the signed contract documents.
const CONTRACT_DOCS: &str = "contract-docs";

/// Bucket of the KTP scans.
const KTP_PHOTOS: &str = "ktp-photos";

/// Largest KTP scan, in bytes (as the Next.js route).
const KTP_MAX_BYTES: usize = 5 * 1024 * 1024;

/// Largest contract document, in bytes (as the Next.js route).
const DOC_MAX_BYTES: usize = 10 * 1024 * 1024;

/// Content types a KTP scan may have, and the extension it is stored under.
const KTP_TYPES: &[(&str, &str)] = &[("image/jpeg", "jpg"), ("image/png", "png"), ("image/webp", "webp")];

/// Content types a contract document may have, and the extension it is stored under.
const DOC_TYPES: &[(&str, &str)] = &[
    ("application/pdf", "pdf"),
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
];

/// Contract types the Next.js route accepts.
const CONTRACT_TYPES: &[&str] = &["probation", "pkwt", "pkwtt", "magang", "harian", "parttime"];

/// Request body ceiling of `/api/employees`: a 5 MB scan as base64 plus the form.
const EMPLOYEE_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Request body ceiling of `/api/contracts`: a 10 MB document as base64 plus the form.
const CONTRACT_BODY_BYTES: usize = 14 * 1024 * 1024;

/// The routes of this module; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/employees",
            post(create_employee)
                .patch(update_employee)
                .layer(DefaultBodyLimit::max(EMPLOYEE_BODY_BYTES)),
        )
        .route(
            "/api/contracts",
            post(create_contract)
                .patch(update_contract)
                .delete(delete_contract)
                .layer(DefaultBodyLimit::max(CONTRACT_BODY_BYTES)),
        )
        .route("/api/contracts/doc", get(contract_doc))
        .route("/api/ktp/photo", get(ktp_photo))
}

/// Parses a request body the way the Next.js routes did (`await req.json()`).
///
/// A JSON value that is not an object reads no fields, as `body.x` did.
///
/// # Arguments
///
/// * `body` - The raw request body.
///
/// # Returns
///
/// The fields, or `None` when the body is not JSON.
fn parse_body(body: &[u8]) -> Option<Map<String, Value>> {
    match serde_json::from_slice(body).ok()? {
        Value::Object(fields) => Some(fields),
        _ => Some(Map::new()),
    }
}

/// JavaScript truthiness of an optional JSON value (`if (body.x)`).
///
/// # Arguments
///
/// * `value` - The value, `None` when the key is absent.
///
/// # Returns
///
/// `false` for absent, `null`, `false`, `0` and `""`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A file sent as `data:<mime>;base64,<data>` (the Next.js `parseDataUrl`).
struct DataUrl {
    /// The declared content type.
    mime: String,

    /// The decoded content.
    bytes: Vec<u8>,
}

/// Decodes a data URL. Whitespace inside the base64 text is ignored and
/// padding is optional, as Node's `Buffer.from(…, "base64")` allowed.
///
/// # Arguments
///
/// * `value` - The JSON value holding the data URL.
///
/// # Returns
///
/// The file, or `None` when the value is not a base64 data URL.
fn parse_data_url(value: &Value) -> Option<DataUrl> {
    let (mime, data) = value.as_str()?.strip_prefix("data:")?.split_once(';')?;
    let data = data.strip_prefix("base64,")?;
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let bytes = engine.decode(compact).ok()?;
    Some(DataUrl {
        mime: mime.to_owned(),
        bytes,
    })
}

/// A data-URL file that passed its route's checks, ready to store.
struct Upload {
    /// Content type.
    mime: String,

    /// Extension it is stored under.
    ext: &'static str,

    /// Content.
    bytes: Bytes,
}

/// Checks a data-URL file against a route's types and size.
///
/// # Arguments
///
/// * `value` - The JSON value holding the data URL.
/// * `types` - Accepted content types and their extensions.
/// * `max_bytes` - Largest accepted size.
/// * `invalid` - Error code for an unreadable file or a refused type.
/// * `too_large` - Error code for a file over `max_bytes`.
///
/// # Returns
///
/// The file, or the 400 error code to answer with.
fn check_upload(
    value: &Value,
    types: &[(&str, &'static str)],
    max_bytes: usize,
    invalid: &'static str,
    too_large: &'static str,
) -> Result<Upload, &'static str> {
    let file = parse_data_url(value).ok_or(invalid)?;
    let ext = types
        .iter()
        .find(|(t, _)| *t == file.mime)
        .map(|(_, e)| *e)
        .ok_or(invalid)?;
    if file.bytes.len() > max_bytes {
        return Err(too_large);
    }
    Ok(Upload {
        mime: file.mime,
        ext,
        bytes: Bytes::from(file.bytes),
    })
}

/// Stores a checked file at `<folder>/<random uuid>.<ext>`, as the caller.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `bucket` - Bucket id.
/// * `folder` - The employee id the file belongs to.
/// * `file` - The file.
///
/// # Returns
///
/// The object path, or `None` when the folder is not an employee id or the bucket refused the file.
async fn store(state: &AppState, caller: &Caller, bucket: &str, folder: &str, file: Upload) -> Option<String> {
    let session = caller.0.as_ref()?;
    // Storage policies compare the folder with the employee id as text.
    let folder = uuid::Uuid::parse_str(folder).ok()?.hyphenated().to_string();
    let path = format!("{folder}/{}.{}", uuid::Uuid::new_v4(), file.ext);
    match state
        .storage
        .upload(&session.access_token, bucket, &path, &file.mime, file.bytes, false)
        .await
    {
        Ok(()) => Some(path),
        Err(failure) => {
            tracing::warn!(%failure, bucket, "file not stored");
            None
        }
    }
}

/// The Next.js `ensureAccount`: a login account for a new employee (initial
/// password = e-mail), linked to the employee with the default "Karyawan" role.
/// When the e-mail already has an account, that account is linked.
///
/// Best effort, as in the Next.js app: without the service-role key, or when
/// anything fails, the employee is still created and the answer says
/// `accountCreated: false`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR: the insert already succeeded under RLS).
/// * `employee_id` - The new employee.
/// * `email` - The employee's e-mail.
///
/// # Returns
///
/// `true` when an account is linked to the employee.
async fn ensure_account(state: &AppState, caller: &Caller, employee_id: &str, email: &str) -> bool {
    let mail = email.trim();
    if mail.is_empty() || !state.admin.available() {
        return false;
    }
    let account = json!({ "email": mail, "password": mail, "email_confirm": true });
    let user_id = match state
        .admin
        .request(reqwest::Method::POST, "/users", Some(&account))
        .await
    {
        Ok(user) => user.get("id").and_then(Value::as_str).map(str::to_owned),
        // Most likely the e-mail already has an account: the database looks it up.
        Err(failure) => {
            tracing::info!(%failure, "account not created; linking an existing one");
            None
        }
    };
    let args = json!({ "employeeId": employee_id, "userId": user_id });
    match run(state, caller, "employees.link_account", &args).await {
        Ok((status, body)) => status.is_success() && body.get("ok") == Some(&Value::Bool(true)),
        Err(failure) => {
            tracing::warn!(%failure, "account not linked");
            false
        }
    }
}

/// `POST /api/employees`: adds an employee.
///
/// The database checks and inserts (NIK `TRL-<team><seq>`, join date today in
/// WITA). A KTP scan (`ktpPhotoFile`, a data URL) is checked before the insert
/// and stored afterwards, since its folder is the new id; then the login
/// account is created.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The raw JSON body: the employee form, camelCase.
///
/// # Returns
///
/// `{ ok, employee, accountCreated }`, or one of the Next.js error codes:
/// `invalid_json`, `name_and_team_required`, `invalid_ktp_type`, `ktp_too_large` (400),
/// `unauthorized` (401), `forbidden_or_failed`, `ktp_upload_failed` (403), `email_exists` (409).
async fn create_employee(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(mut fields) = parse_body(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    // Set by this API only, after storing a scan.
    fields.remove("_ktpPhotoPath");
    let ktp_file = fields.remove("ktpPhotoFile");
    if !truthy(fields.get("name")) || !truthy(fields.get("team")) {
        return error(StatusCode::BAD_REQUEST, "name_and_team_required");
    }
    if caller.0.is_none() {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let ktp = match ktp_file.filter(|v| truthy(Some(v))) {
        Some(value) => match check_upload(&value, KTP_TYPES, KTP_MAX_BYTES, "invalid_ktp_type", "ktp_too_large") {
            Ok(file) => Some(file),
            Err(code) => return error(StatusCode::BAD_REQUEST, code),
        },
        None => None,
    };

    let (status, created) = match run(&state, &caller, "employees.create", &Value::Object(fields)).await {
        Ok(result) => result,
        Err(failure) => return fail(failure),
    };
    if !status.is_success() {
        return reply(status, created);
    }
    let mut employee = created.get("employee").cloned().unwrap_or(Value::Null);
    let id = employee
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();

    if let Some(file) = ktp {
        let Some(path) = store(&state, &caller, KTP_PHOTOS, &id, file).await else {
            return error(StatusCode::FORBIDDEN, "ktp_upload_failed");
        };
        let args = json!({ "id": id, "_ktpPhotoPath": path });
        if let Ok((status, updated)) = run(&state, &caller, "employees.update", &args).await
            && status.is_success()
            && let Some(saved) = updated.get("employee")
        {
            employee = saved.clone();
        }
    }

    let email = employee
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let account_created = ensure_account(&state, &caller, &id, &email).await;
    reply(
        StatusCode::OK,
        json!({ "ok": true, "employee": employee, "accountCreated": account_created }),
    )
}

/// `PATCH /api/employees`: updates an employee (only the fields sent).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The raw JSON body: `{ id, …fields, ktpPhotoFile? }`.
///
/// # Returns
///
/// `{ ok, employee }`, or one of the Next.js error codes: `invalid_json`, `id_required`,
/// `invalid_ktp_type`, `ktp_too_large`, `nothing_to_update` (400), `unauthorized` (401),
/// `forbidden_or_failed`, `ktp_upload_failed` (403), `email_exists` (409).
async fn update_employee(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(mut fields) = parse_body(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    fields.remove("_ktpPhotoPath");
    let ktp_file = fields.remove("ktpPhotoFile");
    if !truthy(fields.get("id")) {
        return error(StatusCode::BAD_REQUEST, "id_required");
    }
    if caller.0.is_none() {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if let Some(value) = ktp_file.filter(|v| truthy(Some(v))) {
        let file = match check_upload(&value, KTP_TYPES, KTP_MAX_BYTES, "invalid_ktp_type", "ktp_too_large") {
            Ok(file) => file,
            Err(code) => return error(StatusCode::BAD_REQUEST, code),
        };
        let id = fields.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        if uuid::Uuid::parse_str(&id).is_err() {
            // Not an employee id: the update could only fail.
            return error(StatusCode::FORBIDDEN, "forbidden_or_failed");
        }
        let Some(path) = store(&state, &caller, KTP_PHOTOS, &id, file).await else {
            return error(StatusCode::FORBIDDEN, "ktp_upload_failed");
        };
        fields.insert("_ktpPhotoPath".to_owned(), Value::String(path));
    }
    answer(&state, &caller, "employees.update", &Value::Object(fields)).await
}

/// Whether a JSON value is a `YYYY-MM-DD` string (the Next.js `ISO_DATE` test).
///
/// # Arguments
///
/// * `value` - The value.
///
/// # Returns
///
/// `true` for four digits, two digits and two digits joined by hyphens.
fn iso_date(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 10
            && s.char_indices()
                .all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() })
    })
}

/// The Next.js input checks of a contract body, run before a document is stored.
///
/// # Arguments
///
/// * `fields` - The body.
/// * `create` - `true` for `POST` (all fields required), `false` for `PATCH`.
///
/// # Returns
///
/// The 400 error code, or `None` when the body passes.
fn contract_input_error(fields: &Map<String, Value>, create: bool) -> Option<&'static str> {
    let known_type = |v: &Value| v.as_str().is_some_and(|t| CONTRACT_TYPES.contains(&t));
    if create {
        if !truthy(fields.get("employeeId")) {
            return Some("employee_required");
        }
        if !fields.get("type").is_some_and(known_type) {
            return Some("invalid_type");
        }
        if !fields.get("startDate").is_some_and(iso_date) {
            return Some("invalid_date");
        }
    } else {
        if !truthy(fields.get("id")) {
            return Some("id_required");
        }
        if fields.get("type").is_some_and(|v| !known_type(v)) {
            return Some("invalid_type");
        }
        if fields.get("startDate").is_some_and(|v| !iso_date(v)) {
            return Some("invalid_date");
        }
    }
    if truthy(fields.get("endDate")) && !fields.get("endDate").is_some_and(iso_date) {
        return Some("invalid_date");
    }
    None
}

/// Stores the `docFile` of a contract body (when no `docPath` came with it)
/// and replaces it with its `docPath`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `fields` - The body; `docFile` is removed.
/// * `create` - `true` for `POST`, `false` for `PATCH`.
///
/// # Returns
///
/// `None` to go on, or the response to answer with.
async fn take_doc_file(
    state: &AppState,
    caller: &Caller,
    fields: &mut Map<String, Value>,
    create: bool,
) -> Option<Response> {
    let doc_file = fields.remove("docFile");
    if truthy(fields.get("docPath")) {
        return None;
    }
    let value = doc_file.filter(|v| truthy(Some(v)))?;
    if let Some(code) = contract_input_error(fields, create) {
        return Some(error(StatusCode::BAD_REQUEST, code));
    }
    if caller.0.is_none() {
        return Some(error(StatusCode::UNAUTHORIZED, "unauthorized"));
    }
    // The storage path is keyed by employee: the body's, or the existing row's.
    let employee = if create {
        fields
            .get("employeeId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    } else {
        let args = json!({ "id": fields.get("id") });
        match run(state, caller, "contracts.owner", &args).await {
            Ok((status, body)) if status.is_success() => body
                .get("employeeId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            Ok((status, body)) => return Some(reply(status, body)),
            Err(failure) => return Some(fail(failure)),
        }
    };
    let file = match check_upload(&value, DOC_TYPES, DOC_MAX_BYTES, "invalid_doc_type", "doc_too_large") {
        Ok(file) => file,
        Err(code) => return Some(error(StatusCode::BAD_REQUEST, code)),
    };
    if uuid::Uuid::parse_str(&employee).is_err() {
        // Not an employee id: the insert could only fail.
        return Some(error(StatusCode::FORBIDDEN, "forbidden_or_failed"));
    }
    let Some(path) = store(state, caller, CONTRACT_DOCS, &employee, file).await else {
        return Some(error(StatusCode::FORBIDDEN, "doc_upload_failed"));
    };
    fields.insert("docPath".to_owned(), Value::String(path));
    None
}

/// `POST /api/contracts`: adds a contract to an employee's history.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The raw JSON body: `{ employeeId, type, startDate, endDate?, status?, note?, docPath? | docFile? }`.
///
/// # Returns
///
/// `{ ok, contract }`, or one of the Next.js error codes: `invalid_json`, `employee_required`,
/// `invalid_type`, `invalid_date`, `invalid_path`, `invalid_doc_type`, `doc_too_large` (400),
/// `unauthorized` (401), `forbidden_or_failed`, `doc_upload_failed` (403).
async fn create_contract(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(mut fields) = parse_body(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    if let Some(response) = take_doc_file(&state, &caller, &mut fields, true).await {
        return response;
    }
    answer(&state, &caller, "contracts.create", &Value::Object(fields)).await
}

/// `PATCH /api/contracts`: edits a contract (only the fields sent).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The raw JSON body: `{ id, type?, startDate?, endDate?, status?, note?, docPath? | docFile? }`.
///
/// # Returns
///
/// `{ ok, contract }`, or one of the Next.js error codes: `invalid_json`, `id_required`,
/// `invalid_type`, `invalid_date`, `invalid_path`, `invalid_doc_type`, `doc_too_large`,
/// `nothing_to_update` (400), `unauthorized` (401), `forbidden_or_failed`, `doc_upload_failed` (403).
async fn update_contract(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(mut fields) = parse_body(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    if let Some(response) = take_doc_file(&state, &caller, &mut fields, false).await {
        return response;
    }
    answer(&state, &caller, "contracts.update", &Value::Object(fields)).await
}

/// `DELETE /api/contracts`: removes a contract.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The raw JSON body: `{ id }`.
///
/// # Returns
///
/// `{ ok }`, or one of the Next.js error codes: `invalid_json`, `id_required` (400),
/// `unauthorized` (401), `forbidden_or_failed` (403).
async fn delete_contract(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(fields) = parse_body(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    answer(&state, &caller, "contracts.delete", &Value::Object(fields)).await
}

/// Whether `path` could be a contract document (`<employee uuid>/<uuid>.<ext>`).
///
/// # Arguments
///
/// * `path` - Object path from the query string.
///
/// # Returns
///
/// `true` when well-formed.
fn valid_contract_doc(path: &str) -> bool {
    storage::bucket(CONTRACT_DOCS).is_some_and(|b| b.valid_path(path))
}

/// Whether `path` could be a KTP scan (`<employee uuid>/<uuid>.<ext>`).
///
/// # Arguments
///
/// * `path` - Object path from the query string.
///
/// # Returns
///
/// `true` when well-formed.
fn valid_ktp_photo(path: &str) -> bool {
    storage::bucket(KTP_PHOTOS).is_some_and(|b| b.valid_path(path))
}

/// `GET /api/contracts/doc?path=`: opens a signed contract document.
///
/// The bucket's storage policies decide, under the caller's own token: HR, or
/// the employee whose folder it is.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - `path`.
///
/// # Returns
///
/// A redirect to a short-lived link, or `{ error: "missing_path" | "unauthorized" | "not_found" }`.
async fn contract_doc(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    open_signed(
        &state,
        &caller,
        CONTRACT_DOCS,
        query.get("path").map(String::as_str),
        valid_contract_doc,
    )
    .await
}

/// `GET /api/ktp/photo?path=`: opens a KTP scan.
///
/// KTP scans are sensitive: the bucket's storage policies decide, under the
/// caller's own token, exactly as in the Next.js app (HR, or the employee whose
/// folder it is). Nothing else is served.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - `path`.
///
/// # Returns
///
/// A redirect to a short-lived link, or `{ error: "missing_path" | "unauthorized" | "not_found" }`.
async fn ktp_photo(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    open_signed(
        &state,
        &caller,
        KTP_PHOTOS,
        query.get("path").map(String::as_str),
        valid_ktp_photo,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every page and route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("employees.page", false),
            ("employees.create", true),
            ("employees.update", true),
            ("employees.link_account", true),
            ("contracts.create", true),
            ("contracts.owner", false),
            ("contracts.update", true),
            ("contracts.delete", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// Data URLs are decoded as Node did; type and size are checked per route.
    #[test]
    fn data_urls_are_checked() {
        let jpeg = json!("data:image/jpeg;base64,/9j/\n4AA");
        let file = check_upload(&jpeg, KTP_TYPES, KTP_MAX_BYTES, "bad", "big").expect("jpeg");
        assert_eq!(
            (file.ext, &file.bytes[..]),
            ("jpg", &[0xff, 0xd8, 0xff, 0xe0, 0x00][..])
        );
        let pdf = json!("data:application/pdf;base64,JVBERi0=");
        assert_eq!(
            check_upload(&pdf, KTP_TYPES, KTP_MAX_BYTES, "bad", "big").err(),
            Some("bad")
        );
        assert!(check_upload(&pdf, DOC_TYPES, DOC_MAX_BYTES, "bad", "big").is_ok());
        assert_eq!(check_upload(&jpeg, KTP_TYPES, 2, "bad", "big").err(), Some("big"));
        for broken in [json!("image/jpeg;base64,AAAA"), json!("data:image/jpeg,AAAA"), json!(7)] {
            assert_eq!(
                check_upload(&broken, KTP_TYPES, KTP_MAX_BYTES, "bad", "big").err(),
                Some("bad")
            );
        }
    }

    /// Contract bodies fail the same checks, in the same order, as the Next.js route.
    #[test]
    fn contract_inputs_are_checked() {
        let body = |v: Value| v.as_object().cloned().expect("object");
        let ok = body(json!({ "employeeId": "e", "type": "pkwt", "startDate": "2026-01-01", "endDate": "" }));
        assert_eq!(contract_input_error(&ok, true), None);
        assert_eq!(contract_input_error(&body(json!({})), true), Some("employee_required"));
        assert_eq!(
            contract_input_error(&body(json!({ "employeeId": "e", "type": "x" })), true),
            Some("invalid_type")
        );
        assert_eq!(
            contract_input_error(
                &body(json!({ "employeeId": "e", "type": "pkwt", "startDate": "2026-1-01" })),
                true
            ),
            Some("invalid_date")
        );
        assert_eq!(
            contract_input_error(&body(json!({ "status": "ended" })), false),
            Some("id_required")
        );
        assert_eq!(
            contract_input_error(&body(json!({ "id": "c", "startDate": null })), false),
            Some("invalid_date")
        );
        assert_eq!(
            contract_input_error(&body(json!({ "id": "c", "note": "x" })), false),
            None
        );
    }

    /// JavaScript truthiness.
    #[test]
    fn truthiness_follows_javascript() {
        for (value, expected) in [
            (None, false),
            (Some(json!(null)), false),
            (Some(json!("")), false),
            (Some(json!(0)), false),
            (Some(json!(false)), false),
            (Some(json!("x")), true),
            (Some(json!(1)), true),
            (Some(json!([])), true),
        ] {
            assert_eq!(truthy(value.as_ref()), expected, "{value:?}");
        }
    }
}
