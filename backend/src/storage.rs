//! Private file buckets, reached as the signed-in user.
//!
//! The browser never talks to Supabase Storage itself: the session lives in an
//! HTTP-only cookie it cannot read. Uploads and downloads therefore go through
//! the API, which forwards the caller's own access token, so the bucket's
//! storage policies decide exactly as they do for the Next.js app. No service
//! key is involved.
//!
//! ```text
//! POST /api/files/{bucket}          raw file body, Content-Type set   → {"path": "<employee>/<uuid>.<ext>"}
//! GET  /api/files/{bucket}/{*path}  302 to a short-lived signed URL (or to the sign-in page)
//! ```

use std::time::Duration;

use bytes::Bytes;
use serde::Deserialize;
use serde_json::json;

use crate::{config::Config, error::AppError};

/// Largest file accepted, in bytes (the Next.js app's client-side ceiling).
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;

/// How long a signed download link stays valid, in seconds.
const SIGNED_URL_SECONDS: u32 = 120;

/// A bucket the API may reach, and the file types it takes.
pub struct Bucket {
    /// Bucket id in Supabase Storage.
    pub id: &'static str,

    /// Accepted content types and the extension each is stored under.
    pub types: &'static [(&'static str, &'static str)],

    /// Which first-level folders the API writes and opens.
    pub folders: Folders,
}

/// The folder rule of a bucket, as the Next.js app used it (`prepareFileForBucket(bucket, folder, …)`).
pub enum Folders {
    /// A UUID: the employee (or record) the file belongs to.
    Uuid,

    /// One of these fixed names (e.g. `items` for inventory photos).
    Named(&'static [&'static str]),
}

/// Images and PDF.
const IMAGES_PDF: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("image/heic", "heic"),
    ("application/pdf", "pdf"),
];

/// Images only (profile photos).
const IMAGES: &[(&str, &str)] = &[("image/jpeg", "jpg"), ("image/png", "png"), ("image/webp", "webp")];

/// Images, PDF and office documents (the full list of the Next.js upload helper).
const DOCUMENTS: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("image/heic", "heic"),
    ("application/pdf", "pdf"),
    ("application/msword", "doc"),
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "docx",
    ),
    ("application/vnd.ms-excel", "xls"),
    (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsx",
    ),
    (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "pptx",
    ),
];

/// Buckets open to `/api/files`. The storage policies of each still decide who may write and read.
pub static BUCKETS: &[Bucket] = &[
    Bucket {
        id: "payment-files",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "leave-proofs",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "overtime-proofs",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "travel-files",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "letter-files",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "contract-docs",
        types: DOCUMENTS,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "ktp-photos",
        types: IMAGES_PDF,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "inventory-photos",
        types: IMAGES_PDF,
        folders: Folders::Named(&["items"]),
    },
    Bucket {
        id: "company-documents",
        types: DOCUMENTS,
        folders: Folders::Named(&["files"]),
    },
    Bucket {
        id: "avatars",
        types: IMAGES,
        folders: Folders::Uuid,
    },
    Bucket {
        id: "receipt-temp",
        types: &[("application/pdf", "pdf")],
        folders: Folders::Uuid,
    },
];

/// Looks a bucket up by id.
///
/// # Arguments
///
/// * `id` - Bucket id from the URL.
///
/// # Returns
///
/// The bucket, or `None` when the API does not serve it.
pub fn bucket(id: &str) -> Option<&'static Bucket> {
    BUCKETS.iter().find(|b| b.id == id)
}

impl Bucket {
    /// Extension a file of this content type is stored under.
    ///
    /// # Arguments
    ///
    /// * `content_type` - The request's `Content-Type`, parameters ignored.
    ///
    /// # Returns
    ///
    /// The extension, or `None` when the bucket does not take this type.
    pub fn extension(&self, content_type: &str) -> Option<&'static str> {
        let essence = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        self.types.iter().find(|(t, _)| *t == essence).map(|(_, ext)| *ext)
    }

    /// Whether `folder` is a first-level folder of this bucket.
    ///
    /// # Arguments
    ///
    /// * `folder` - Folder name.
    ///
    /// # Returns
    ///
    /// `true` when the bucket's rule allows it.
    pub fn valid_folder(&self, folder: &str) -> bool {
        match self.folders {
            Folders::Uuid => is_uuid(folder),
            Folders::Named(names) => names.contains(&folder),
        }
    }

    /// Whether `path` is a file name this API could have issued for this bucket.
    ///
    /// Paths are always `<folder>/<uuid>.<ext>` with a folder of the bucket's
    /// rule: nothing else (no `..`, no nested folders, no other bucket's files)
    /// is passed on to the storage server. `.jpeg` and `.bin` (files the
    /// Next.js app stored without a known type) are readable too.
    ///
    /// # Arguments
    ///
    /// * `path` - Object path from the URL.
    ///
    /// # Returns
    ///
    /// `true` when the path is well-formed.
    pub fn valid_path(&self, path: &str) -> bool {
        let Some((folder, file)) = path.split_once('/') else {
            return false;
        };
        let Some((stem, ext)) = file.rsplit_once('.') else {
            return false;
        };
        let ext = ext.to_ascii_lowercase();
        self.valid_folder(folder)
            && is_uuid(stem)
            && (self.types.iter().any(|(_, e)| *e == ext) || ext == "jpeg" || ext == "bin")
    }
}

/// Bucket of the clock-in and clock-out selfies. Not served by `/api/files`: the
/// attendance routes write and open it, at paths the database chooses.
pub const SELFIES: &str = "attendance-selfies";

/// Largest selfie accepted, in bytes (the camera sends a 0.7-quality JPEG of a few dozen KB).
pub const MAX_SELFIE_BYTES: usize = 1024 * 1024;

/// Whether `path` is a selfie path the attendance module writes.
///
/// `<user uuid>/<YYYY-MM-DD>-<in|out>[-oor].jpg`, or the first version's
/// `<user uuid>/<epoch milliseconds>-<in|out>[-oor].jpg`.
///
/// # Arguments
///
/// * `path` - Object path from the request.
///
/// # Returns
///
/// `true` when the path is well-formed.
pub fn valid_selfie_path(path: &str) -> bool {
    let Some((folder, file)) = path.split_once('/') else {
        return false;
    };
    let Some(stem) = file.strip_suffix(".jpg") else {
        return false;
    };
    let stem = stem.strip_suffix("-oor").unwrap_or(stem);
    let Some((when, direction)) = stem.rsplit_once('-') else {
        return false;
    };
    let date = when.len() == 10
        && when
            .char_indices()
            .all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() });
    let epoch = (10..=16).contains(&when.len()) && when.bytes().all(|b| b.is_ascii_digit());
    is_uuid(folder) && (direction == "in" || direction == "out") && (date || epoch)
}

/// Whether `s` is a UUID in its usual hyphenated, lowercase-or-uppercase hex form.
///
/// # Arguments
///
/// * `s` - Text to check.
///
/// # Returns
///
/// `true` for `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` in hex.
fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// Client for Supabase Storage.
pub struct Storage {
    /// HTTP client (connection-pooled).
    http: reqwest::Client,

    /// Base URL of the storage API, `<project>/storage/v1`.
    base: String,

    /// Publishable key sent as `apikey`.
    api_key: String,
}

/// Answer of the signing endpoint.
#[derive(Deserialize)]
struct Signed {
    /// Path of the signed URL, relative to the storage API.
    #[serde(rename = "signedURL")]
    signed_url: String,
}

impl Storage {
    /// Builds the client.
    ///
    /// # Arguments
    ///
    /// * `config` - Start-up configuration.
    ///
    /// # Returns
    ///
    /// The client.
    ///
    /// # Errors
    ///
    /// Returns the error when the HTTP client cannot be built.
    pub fn new(config: &Config) -> Result<Self, reqwest::Error> {
        Ok(Self {
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(4))
                // A 25 MB upload over the data-centre link takes a few seconds at most.
                .timeout(Duration::from_secs(25))
                .pool_idle_timeout(Duration::from_secs(30))
                .tcp_keepalive(Duration::from_secs(15))
                .build()?,
            base: format!("{}/storage/v1", config.supabase_url),
            api_key: config.supabase_publishable_key.clone(),
        })
    }

    /// Stores an object as the signed-in user.
    ///
    /// # Arguments
    ///
    /// * `token` - The caller's access token.
    /// * `bucket` - Bucket id.
    /// * `path` - Object path inside the bucket.
    /// * `content_type` - The file's content type.
    /// * `body` - File content.
    /// * `upsert` - Replace an object already at `path` (the bucket's policies must allow it).
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Forbidden`] when the bucket's policies refuse the upload and
    /// [`AppError::Unavailable`] when the storage server cannot be reached.
    pub async fn upload(
        &self,
        token: &str,
        bucket: &str,
        path: &str,
        content_type: &str,
        body: Bytes,
        upsert: bool,
    ) -> Result<(), AppError> {
        let response = self
            .http
            .post(format!("{}/object/{bucket}/{path}", self.base))
            .header("apikey", &self.api_key)
            .bearer_auth(token)
            .header("content-type", content_type)
            .header("x-upsert", if upsert { "true" } else { "false" })
            .header("cache-control", "max-age=3600")
            .body(body)
            .send()
            .await
            .map_err(|error| {
                tracing::error!(%error, "storage upload did not reach the server");
                AppError::Unavailable
            })?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let detail = response.text().await.unwrap_or_default();
        tracing::warn!(%status, %detail, bucket, "storage refused an upload");
        Err(if status.as_u16() == 413 {
            AppError::BadRequest("file_too_large".to_owned())
        } else if status.is_client_error() {
            AppError::Forbidden("upload_failed".to_owned())
        } else {
            AppError::Unavailable
        })
    }

    /// Issues a short-lived download link, if the caller may read the object.
    ///
    /// # Arguments
    ///
    /// * `token` - The caller's access token.
    /// * `bucket` - Bucket id.
    /// * `path` - Object path inside the bucket.
    ///
    /// # Returns
    ///
    /// The absolute signed URL, or `None` when the object does not exist or the
    /// caller may not read it (the storage server does not tell the two apart).
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Unavailable`] when the storage server cannot be reached.
    pub async fn sign(&self, token: &str, bucket: &str, path: &str) -> Result<Option<String>, AppError> {
        let response = self
            .http
            .post(format!("{}/object/sign/{bucket}/{path}", self.base))
            .header("apikey", &self.api_key)
            .bearer_auth(token)
            .json(&json!({ "expiresIn": SIGNED_URL_SECONDS }))
            .send()
            .await
            .map_err(|error| {
                tracing::error!(%error, "storage signing did not reach the server");
                AppError::Unavailable
            })?;
        let status = response.status();
        if status.is_client_error() {
            return Ok(None);
        }
        if !status.is_success() {
            tracing::warn!(%status, bucket, "storage signing failed");
            return Err(AppError::Unavailable);
        }
        let signed: Signed = response.json().await.map_err(|_| AppError::Unavailable)?;
        Ok(Some(format!("{}{}", self.base, signed.signed_url)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only issued-looking paths reach the storage server.
    #[test]
    fn paths_are_checked() {
        let b = bucket("payment-files").expect("bucket");
        let ok = "5d1e9f5d-d7b9-4249-8fc6-c94065956176/0b6f5c1e-2a8f-4c55-9d0e-1f2a3b4c5d6e.pdf";
        assert!(b.valid_path(ok));
        assert!(b.valid_path(&ok.replace(".pdf", ".JPEG")));
        assert!(!b.valid_path(&ok.replace(".pdf", ".exe")));
        assert!(!b.valid_path("../secret.pdf"));
        assert!(!b.valid_path("5d1e9f5d-d7b9-4249-8fc6-c94065956176/../x.pdf"));
        assert!(!b.valid_path(&format!("{ok}/more.pdf")));
        assert!(bucket("attendance-selfies").is_none());
        let items = bucket("inventory-photos").expect("bucket");
        assert!(items.valid_path("items/0b6f5c1e-2a8f-4c55-9d0e-1f2a3b4c5d6e.webp"));
        assert!(!items.valid_path(ok));
    }

    /// Selfie paths: the current and the first naming, nothing else.
    #[test]
    fn selfie_paths_are_checked() {
        let user = "24220947-6b5b-49bb-ba13-bf07f9ce17d5";
        assert!(valid_selfie_path(&format!("{user}/2026-12-14-in.jpg")));
        assert!(valid_selfie_path(&format!("{user}/2026-12-14-out-oor.jpg")));
        assert!(valid_selfie_path(&format!("{user}/1781056654192-in.jpg")));
        assert!(!valid_selfie_path(&format!("{user}/2026-12-14-up.jpg")));
        assert!(!valid_selfie_path(&format!("{user}/../2026-12-14-in.jpg")));
        assert!(!valid_selfie_path(&format!("{user}/2026-12-14-in.png")));
        assert!(!valid_selfie_path("2026-12-14-in.jpg"));
        assert!(!valid_selfie_path(&format!("{user}/x/2026-12-14-in.jpg")));
    }

    /// The content type picks the extension; parameters and case do not matter.
    #[test]
    fn content_types_map_to_extensions() {
        let b = bucket("payment-files").expect("bucket");
        assert_eq!(b.extension("Image/JPEG"), Some("jpg"));
        assert_eq!(b.extension("application/pdf; charset=binary"), Some("pdf"));
        assert_eq!(b.extension("text/html"), None);
    }
}
