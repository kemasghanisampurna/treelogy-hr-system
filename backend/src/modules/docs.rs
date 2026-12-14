//! Perjalanan dinas, dokumen perusahaan, surat keluar, inventaris, at the
//! addresses and with the answers of the Next.js app.
//!
//! The components of these four pages are copied from the Next.js app
//! unchanged, so these routes keep the Next.js URLs, bodies, status codes and
//! error codes. Each one runs a `hris.*` function (migration 0105) as the
//! signed-in user; a reply may carry `_status`, used as the HTTP status and
//! removed from the body.
//!
//! ```text
//! POST   /api/travel           request a business trip     PATCH same: decide   PUT same: requester revises
//! GET    /api/travel/file      ?path=  302 to the supervisor's approval (travel-files)
//! POST   /api/documents        add a company document      PATCH same: edit     DELETE same: { id }
//! GET    /api/documents/file   ?path=&dl=  302 to the file (company-documents), `dl` forces a download name
//! POST   /api/letters          issue a letter number       PATCH same: archive  DELETE same: ?id=
//! GET    /api/letters/photo    ?path=  302 to the archived letter's photo (letter-files)
//! POST   /api/inventory        add an item                 PATCH same: edit     DELETE same: { id }
//! GET    /api/inventory/photo  ?path=  302 to an item photo (inventory-photos)
//! ```
//!
//! None of the Next.js file routes of this module used HMAC-signed links
//! (`src/lib/file-link.ts` serves only payment requests): every one of them
//! needs a session, and so do these.

use std::{collections::HashMap, fmt::Write as _};

use axum::{
    Extension, Router,
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::get,
};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::{
    compat::{answer, error, fail, open_signed, query_args, reply, run},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
    storage,
};

/// Operations of this module (migration 0105). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("travel.page", "select hris.travel_page()"),
    write("travel.create", "select hris.travel_create($1)"),
    write("travel.decide", "select hris.travel_decide($1)"),
    write("travel.revise", "select hris.travel_revise($1)"),
    read("documents.page", "select hris.documents_page()"),
    write("documents.create", "select hris.document_create($1)"),
    write("documents.update", "select hris.document_update($1)"),
    write("documents.delete", "select hris.document_delete($1)"),
    read("letters.page", "select hris.letters_page()"),
    write("letters.create", "select hris.letter_create($1)"),
    write("letters.archive", "select hris.letter_archive($1)"),
    write("letters.delete", "select hris.letter_delete($1)"),
    read("inventory.page", "select hris.inventory_page()"),
    write("inventory.create", "select hris.inventory_create($1)"),
    write("inventory.update", "select hris.inventory_update($1)"),
    write("inventory.delete", "select hris.inventory_delete($1)"),
];

/// Bucket of the supervisor's approval attached to a business trip.
const TRAVEL_FILES: &str = "travel-files";

/// Bucket of company documents.
const COMPANY_DOCUMENTS: &str = "company-documents";

/// Bucket of the photos of archived outgoing letters.
const LETTER_FILES: &str = "letter-files";

/// Bucket of inventory item photos.
const INVENTORY_PHOTOS: &str = "inventory-photos";

/// The routes of this module; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/travel",
            axum::routing::post(travel_create)
                .patch(travel_decide)
                .put(travel_revise),
        )
        .route("/api/travel/file", get(travel_file))
        .route(
            "/api/documents",
            axum::routing::post(document_create)
                .patch(document_update)
                .delete(document_delete),
        )
        .route("/api/documents/file", get(document_file))
        .route(
            "/api/letters",
            axum::routing::post(letter_create)
                .patch(letter_archive)
                .delete(letter_delete),
        )
        .route("/api/letters/photo", get(letter_photo))
        .route(
            "/api/inventory",
            axum::routing::post(inventory_create)
                .patch(inventory_update)
                .delete(inventory_delete),
        )
        .route("/api/inventory/photo", get(inventory_photo))
}

// ---- bodies -----------------------------------------------------------------

/// Parses a JSON body the way the Next.js routes did (`await req.json()` in a try).
///
/// # Arguments
///
/// * `body` - The raw request body.
///
/// # Returns
///
/// The value, or `None` when the body is not JSON.
fn parse(body: &Bytes) -> Option<Value> {
    serde_json::from_slice(body).ok()
}

/// Runs `op` with a strictly parsed JSON body: anything else is `400 invalid_json`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `op` - Operation name.
/// * `body` - The raw request body.
///
/// # Returns
///
/// The operation's answer, or `{ "error": "invalid_json" }`.
async fn strict(state: &AppState, caller: &Caller, op: &str, body: &Bytes) -> Response {
    match parse(body) {
        Some(args) => answer(state, caller, op, &args).await,
        None => error(StatusCode::BAD_REQUEST, "invalid_json"),
    }
}

/// Runs `op` with a leniently parsed JSON body (`req.json().catch(() => ({}))`).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `op` - Operation name.
/// * `body` - The raw request body; anything that is not JSON counts as `{}`.
///
/// # Returns
///
/// The status and the reply body, or the failure already rendered.
async fn lenient(state: &AppState, caller: &Caller, op: &str, body: &Bytes) -> Result<(StatusCode, Value), Response> {
    let args = parse(body).unwrap_or_else(|| Value::Object(Map::new()));
    run(state, caller, op, &args).await.map_err(fail)
}

// ---- perjalanan dinas ---------------------------------------------------------

/// `POST /api/travel`: a new business-trip request.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (for oneself; HR for anyone, by RLS).
/// * `body` - `{ employeeId, purpose, destination, departureDate, returnDate, transport, …, approvalPath, confirmed }`.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn travel_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "travel.create", &body).await
}

/// `PATCH /api/travel`: `{ id, action: approve | reject | reset | revise, reason? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`travel.approve`, `travel.finalize` or `employees.manage`).
/// * `body` - The decision.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn travel_decide(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "travel.decide", &body).await
}

/// `PUT /api/travel`: the requester fixes a pending or rejected request and sends it again.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (the requester).
/// * `body` - The create body plus `id`.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn travel_revise(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "travel.revise", &body).await
}

/// Query of the file routes.
#[derive(Deserialize)]
struct FileQuery {
    /// Object path inside the bucket.
    path: Option<String>,

    /// File name to download under (`/api/documents/file` only).
    dl: Option<String>,
}

/// Whether `path` is a path the travel-files bucket could hold.
///
/// # Arguments
///
/// * `path` - Object path.
///
/// # Returns
///
/// `true` when well-formed.
fn travel_path(path: &str) -> bool {
    storage::bucket(TRAVEL_FILES).is_some_and(|b| b.valid_path(path))
}

/// Whether `path` is a path the company-documents bucket could hold.
///
/// # Arguments
///
/// * `path` - Object path.
///
/// # Returns
///
/// `true` when well-formed.
fn document_path(path: &str) -> bool {
    storage::bucket(COMPANY_DOCUMENTS).is_some_and(|b| b.valid_path(path))
}

/// Whether `path` is a path the letter-files bucket could hold.
///
/// # Arguments
///
/// * `path` - Object path.
///
/// # Returns
///
/// `true` when well-formed.
fn letter_path(path: &str) -> bool {
    storage::bucket(LETTER_FILES).is_some_and(|b| b.valid_path(path))
}

/// Whether `path` is a path the inventory-photos bucket could hold.
///
/// # Arguments
///
/// * `path` - Object path.
///
/// # Returns
///
/// `true` when well-formed.
fn inventory_path(path: &str) -> bool {
    storage::bucket(INVENTORY_PHOTOS).is_some_and(|b| b.valid_path(path))
}

/// `GET /api/travel/file?path=`: opens a supervisor's approval.
///
/// Storage policies decide: HR, `travel.approve` holders and the owner of the folder.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - The path.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn travel_file(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<FileQuery>,
) -> Response {
    open_signed(&state, &caller, TRAVEL_FILES, query.path.as_deref(), travel_path).await
}

// ---- dokumen perusahaan -------------------------------------------------------

/// `POST /api/documents`: `{ name, category, docNumber?, issueDate?, expiryDate?, filePath?, note? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`documents.manage` or HR, by RLS).
/// * `body` - The document.
///
/// # Returns
///
/// `{ ok, doc }`, or an error code.
async fn document_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "documents.create", &body).await
}

/// `PATCH /api/documents`: `{ id, …fields to change }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`documents.manage` or HR, by RLS).
/// * `body` - The changes.
///
/// # Returns
///
/// `{ ok, doc }`, or an error code.
async fn document_update(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "documents.update", &body).await
}

/// `DELETE /api/documents`: `{ id }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`documents.manage` or HR, by RLS).
/// * `body` - The id.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn document_delete(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    strict(&state, &caller, "documents.delete", &body).await
}

/// Percent-encodes a query value as JavaScript's `encodeURIComponent` does.
///
/// # Arguments
///
/// * `value` - The text.
///
/// # Returns
///
/// The encoded text.
fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// `GET /api/documents/file?path=&dl=`: opens a company document.
///
/// Storage policies decide (`documents.view`/`documents.manage` or HR). With
/// `dl`, the storage server is asked to send the file as a download under that
/// human name instead of its UUID (Supabase's `download` parameter).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - The path and the optional download name.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn document_file(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<FileQuery>,
) -> Response {
    let Some(name) = query.dl.filter(|d| !d.is_empty()) else {
        return open_signed(&state, &caller, COMPANY_DOCUMENTS, query.path.as_deref(), document_path).await;
    };
    let Some(path) = query.path.filter(|p| !p.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "missing_path");
    };
    let Some(session) = caller.0.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !document_path(&path) {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    match state
        .storage
        .sign(&session.access_token, COMPANY_DOCUMENTS, &path)
        .await
    {
        Ok(Some(url)) => {
            let joiner = if url.contains('?') { '&' } else { '?' };
            let target = format!("{url}{joiner}download={}", encode_component(&name));
            let mut response = Redirect::temporary(&target).into_response();
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
            response
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    }
}

// ---- surat keluar ---------------------------------------------------------------

/// `POST /api/letters`: `{ department }` → `201 { letter }` with its new number.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`letters.manage` or `employees.manage`).
/// * `body` - The department.
///
/// # Returns
///
/// `{ letter }`, or an error code.
async fn letter_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match lenient(&state, &caller, "letters.create", &body).await {
        Ok((status, body)) => reply(status, body),
        Err(response) => response,
    }
}

/// `PATCH /api/letters`: archive a letter, `{ id, title, photoPath? }`.
///
/// The photo was uploaded to `letter-files/<letter id>/` beforehand. A
/// replaced photo (reported by the database as `_replaced`) is removed with
/// the service role, as the Next.js app did; users have no delete right on
/// this bucket. A failed removal never fails the archive.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`letters.manage` or `employees.manage`).
/// * `body` - The archive data.
///
/// # Returns
///
/// `{ letter }`, or an error code.
async fn letter_archive(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match lenient(&state, &caller, "letters.archive", &body).await {
        Ok((status, mut body)) => {
            if let Some(Value::String(old)) = body.as_object_mut().and_then(|fields| fields.remove("_replaced"))
                && let Err(failure) = state
                    .admin
                    .remove_objects(LETTER_FILES, std::slice::from_ref(&old))
                    .await
            {
                tracing::warn!(path = %old, %failure, "replaced letter photo left in letter-files");
            }
            reply(status, body)
        }
        Err(response) => response,
    }
}

/// `DELETE /api/letters?id=`: cancel a wrongly issued number (never reused).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`letters.manage` or `employees.manage`).
/// * `query` - `id`.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn letter_delete(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    answer(&state, &caller, "letters.delete", &query_args(query)).await
}

/// `GET /api/letters/photo?path=`: opens an archived letter's photo.
///
/// Storage policies decide (`letters.view`/`letters.manage`, HR, field teams).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - The path.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn letter_photo(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<FileQuery>,
) -> Response {
    open_signed(&state, &caller, LETTER_FILES, query.path.as_deref(), letter_path).await
}

// ---- inventaris -------------------------------------------------------------------

/// `POST /api/inventory`: `{ company, category, name?, … }`; the database makes the asset code.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`inventory.manage` or HR, by RLS).
/// * `body` - The item.
///
/// # Returns
///
/// `{ ok, item }`, or an error code.
async fn inventory_create(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    body: Bytes,
) -> Response {
    strict(&state, &caller, "inventory.create", &body).await
}

/// `PATCH /api/inventory`: `{ id, …fields to change }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`inventory.manage` or HR, by RLS).
/// * `body` - The changes.
///
/// # Returns
///
/// `{ ok, item }`, or an error code.
async fn inventory_update(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    body: Bytes,
) -> Response {
    strict(&state, &caller, "inventory.update", &body).await
}

/// `DELETE /api/inventory`: `{ id }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`inventory.manage` or HR, by RLS).
/// * `body` - The id.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn inventory_delete(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    body: Bytes,
) -> Response {
    strict(&state, &caller, "inventory.delete", &body).await
}

/// `GET /api/inventory/photo?path=`: opens an item photo (any signed-in user, by storage policy).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - The path.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn inventory_photo(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<FileQuery>,
) -> Response {
    open_signed(&state, &caller, INVENTORY_PHOTOS, query.path.as_deref(), inventory_path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The routes build: no address is registered twice for one method.
    #[test]
    fn routes_build() {
        let _ = routes();
    }

    /// Every route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("travel.page", false),
            ("travel.create", true),
            ("travel.decide", true),
            ("travel.revise", true),
            ("documents.page", false),
            ("documents.create", true),
            ("documents.update", true),
            ("documents.delete", true),
            ("letters.page", false),
            ("letters.create", true),
            ("letters.archive", true),
            ("letters.delete", true),
            ("inventory.page", false),
            ("inventory.create", true),
            ("inventory.update", true),
            ("inventory.delete", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// Each file route checks paths against its own bucket's folder rule.
    #[test]
    fn file_paths_follow_each_bucket() {
        let file = "0b6f5c1e-2a8f-4c55-9d0e-1f2a3b4c5d6e";
        let owner = "5d1e9f5d-d7b9-4249-8fc6-c94065956176";
        assert!(travel_path(&format!("{owner}/{file}.pdf")));
        assert!(!travel_path(&format!("items/{file}.pdf")));
        assert!(letter_path(&format!("{owner}/{file}.webp")));
        assert!(inventory_path(&format!("items/{file}.webp")));
        assert!(!inventory_path(&format!("{owner}/{file}.webp")));
        assert!(document_path(&format!("files/{file}.docx")));
        assert!(!document_path(&format!("files/../{file}.docx")));
    }

    /// Download names are encoded as the browser's `encodeURIComponent` does.
    #[test]
    fn download_names_are_encoded() {
        assert_eq!(encode_component("Akta (2020).pdf"), "Akta%20(2020).pdf");
        assert_eq!(encode_component("SIUP & NIB/1"), "SIUP%20%26%20NIB%2F1");
        assert_eq!(encode_component("é"), "%C3%A9");
    }

    /// Bodies that are not JSON are told apart from JSON ones.
    #[test]
    fn bodies_are_parsed() {
        assert!(parse(&Bytes::from_static(b"{\"id\":\"x\"}")).is_some());
        assert!(parse(&Bytes::from_static(b"not json")).is_none());
        assert!(parse(&Bytes::new()).is_none());
    }
}
