//! Supabase Auth Admin API, with the service-role key.
//!
//! Only for what row level security cannot express: creating an account,
//! setting someone else's password or e-mail, deleting an account, and
//! removing a storage object users have no delete right on. Callers
//! check the person's permission first (in SQL, as that person) and only then
//! use this. The key comes from `SUPABASE_SERVICE_ROLE_KEY` in
//! `/etc/treelogy-hris/api.env`; without it every call answers
//! [`AppError::AdminUnavailable`].

use std::time::Duration;

use reqwest::Method;
use serde_json::Value;

use crate::{config::Config, error::AppError};

/// Client for `<project>/auth/v1/admin`.
pub struct Admin {
    /// HTTP client.
    http: reqwest::Client,

    /// `<project>/auth/v1/admin`.
    base: String,

    /// `<project>/storage/v1/object`.
    storage: String,

    /// The service-role key, when configured.
    key: Option<String>,
}

impl Admin {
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
                .timeout(Duration::from_secs(15))
                .build()?,
            base: format!("{}/auth/v1/admin", config.supabase_url),
            storage: format!("{}/storage/v1/object", config.supabase_url),
            key: config.service_role_key.clone(),
        })
    }

    /// Whether the service-role key is configured.
    ///
    /// # Returns
    ///
    /// `true` when admin calls can be made.
    pub fn available(&self) -> bool {
        self.key.is_some()
    }

    /// Sends one Admin API request.
    ///
    /// # Arguments
    ///
    /// * `method` - HTTP method.
    /// * `path` - Path below `/auth/v1/admin`, e.g. `/users` or `/users/<id>`.
    /// * `body` - JSON body, if any.
    ///
    /// # Returns
    ///
    /// The JSON answer (`null` for an empty body).
    ///
    /// # Errors
    ///
    /// [`AppError::AdminUnavailable`] without a key; [`AppError::Rule`] carrying the
    /// Auth server's message (`msg`/`error_description`) for a 4xx answer, e.g. an
    /// e-mail already registered; [`AppError::AuthUpstream`] otherwise.
    pub async fn request(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value, AppError> {
        let key = self.key.as_deref().ok_or(AppError::AdminUnavailable)?;
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .header("apikey", key)
            .bearer_auth(key);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await.map_err(|error| {
            tracing::error!(%error, "auth admin did not answer");
            AppError::AuthUpstream
        })?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        let value: Value = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::Null)
        };
        if status.is_success() {
            return Ok(value);
        }
        if status.is_client_error() {
            let message = ["msg", "error_description", "message", "error"]
                .iter()
                .find_map(|k| value.get(*k).and_then(Value::as_str))
                .unwrap_or("auth_admin_rejected")
                .to_owned();
            return Err(AppError::Rule(message));
        }
        tracing::error!(%status, "auth admin failed");
        Err(AppError::AuthUpstream)
    }

    /// Removes storage objects with the service role (the Next.js app's
    /// `admin.storage.from(bucket).remove(paths)`).
    ///
    /// # Arguments
    ///
    /// * `bucket` - Bucket id.
    /// * `paths` - Object paths inside it.
    ///
    /// # Errors
    ///
    /// [`AppError::AdminUnavailable`] without a key; [`AppError::AuthUpstream`]
    /// when storage does not answer or refuses.
    pub async fn remove_objects(&self, bucket: &str, paths: &[String]) -> Result<(), AppError> {
        let key = self.key.as_deref().ok_or(AppError::AdminUnavailable)?;
        let response = self
            .http
            .delete(format!("{}/{bucket}", self.storage))
            .header("apikey", key)
            .bearer_auth(key)
            .json(&serde_json::json!({ "prefixes": paths }))
            .send()
            .await
            .map_err(|error| {
                tracing::error!(%error, "storage did not answer");
                AppError::AuthUpstream
            })?;
        if response.status().is_success() {
            Ok(())
        } else {
            tracing::error!(status = %response.status(), bucket, "storage remove refused");
            Err(AppError::AuthUpstream)
        }
    }

    /// Issues a link to a private storage object with the service role (the
    /// Next.js app's `admin.storage.from(bucket).createSignedUrl(path, seconds)`).
    ///
    /// # Arguments
    ///
    /// * `bucket` - Bucket id.
    /// * `path` - Object path inside it.
    /// * `seconds` - How long the link works.
    ///
    /// # Returns
    ///
    /// The absolute link, or `None` when storage has no such object.
    ///
    /// # Errors
    ///
    /// [`AppError::AdminUnavailable`] without a key; [`AppError::AuthUpstream`]
    /// when storage does not answer.
    pub async fn sign_object(&self, bucket: &str, path: &str, seconds: u32) -> Result<Option<String>, AppError> {
        let key = self.key.as_deref().ok_or(AppError::AdminUnavailable)?;
        let response = self
            .http
            .post(format!("{}/sign/{bucket}/{path}", self.storage))
            .header("apikey", key)
            .bearer_auth(key)
            .json(&serde_json::json!({ "expiresIn": seconds }))
            .send()
            .await
            .map_err(|error| {
                tracing::error!(%error, "storage did not answer");
                AppError::AuthUpstream
            })?;
        if response.status().is_client_error() {
            return Ok(None);
        }
        if !response.status().is_success() {
            tracing::error!(status = %response.status(), bucket, "storage signing refused");
            return Err(AppError::AuthUpstream);
        }
        let body: Value = response.json().await.map_err(|_| AppError::AuthUpstream)?;
        let signed = body
            .get("signedURL")
            .and_then(Value::as_str)
            .ok_or(AppError::AuthUpstream)?;
        // `storage` ends in `/object`; the signed path starts at `/object/sign/...`.
        let base = self.storage.trim_end_matches("/object");
        Ok(Some(format!("{base}{signed}")))
    }
}
