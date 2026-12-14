//! Shared application state and the one function every data request goes through.

use std::{sync::Arc, time::Duration};

use bytes::Bytes;
use moka::future::Cache;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    admin::Admin,
    auth::{Auth, Session},
    config::Config,
    db::Db,
    error::AppError,
    ops::{self, Op},
    storage::Storage,
};

/// How long a user's profile is trusted before the database is asked again.
///
/// The profile only drives what the screens show (menus, buttons); every read
/// and write is still checked by row level security in the database, so a
/// role change takes effect there immediately and here within this window.
const PROFILE_TTL: Duration = Duration::from_secs(30);

/// State shared by all requests.
pub struct Inner {
    /// Start-up configuration.
    pub config: Config,

    /// Database access.
    pub db: Db,

    /// Session verification and the Supabase Auth client.
    pub auth: Auth,

    /// Private file buckets, reached as the caller.
    pub storage: Storage,

    /// Auth Admin API (service-role key; optional, see [`crate::admin`]).
    #[allow(dead_code, reason = "infrastructure for modules being ported; remove once used")]
    pub admin: Admin,

    /// The `me` operation per user, briefly: it is read on every page.
    profiles: Cache<Uuid, Bytes>,
}

/// Cheaply clonable handle to the shared state.
pub type AppState = Arc<Inner>;

impl Inner {
    /// Assembles the shared state.
    ///
    /// # Arguments
    ///
    /// * `config` - Start-up configuration.
    /// * `db` - Database access.
    /// * `auth` - Session verifier and auth client.
    /// * `storage` - Storage client.
    /// * `admin` - Auth Admin client.
    ///
    /// # Returns
    ///
    /// The state, with an empty profile cache.
    pub fn new(config: Config, db: Db, auth: Auth, storage: Storage, admin: Admin) -> Self {
        Self {
            profiles: Cache::builder().max_capacity(10_000).time_to_live(PROFILE_TTL).build(),
            config,
            db,
            auth,
            storage,
            admin,
        }
    }

    /// The caller's profile (the `me` operation), from memory when fresh.
    ///
    /// # Arguments
    ///
    /// * `session` - The verified caller.
    ///
    /// # Returns
    ///
    /// JSON with the caller's profile, role and permissions.
    ///
    /// # Errors
    ///
    /// Returns [`AppError`] when the database cannot be reached.
    pub async fn profile(&self, session: &Session) -> Result<Bytes, AppError> {
        if let Some(hit) = self.profiles.get(&session.user_id).await {
            return Ok(hit);
        }
        let op = ops::find("me").ok_or(AppError::Internal)?;
        let fresh = self.db.call(&session.claims(), op.sql, &Value::Null).await?;
        self.profiles.insert(session.user_id, fresh.clone()).await;
        Ok(fresh)
    }

    /// Runs one operation for the signed-in user.
    ///
    /// # Arguments
    ///
    /// * `session` - The verified caller.
    /// * `op` - The operation to run.
    /// * `args` - Its arguments.
    ///
    /// # Returns
    ///
    /// The operation's JSON result.
    ///
    /// # Errors
    ///
    /// Returns [`AppError`] for permission failures, broken business rules and database outages.
    pub async fn run(&self, session: &Session, op: &Op, args: &Value) -> Result<Bytes, AppError> {
        if op.name == "me" {
            return self.profile(session).await;
        }
        let result = self.db.call(&session.claims(), op.sql, args).await?;
        if op.write {
            // A write may change what the caller is allowed to see (roles, profile).
            self.profiles.invalidate(&session.user_id).await;
        }
        Ok(result)
    }
}
