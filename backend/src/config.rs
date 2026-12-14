//! Runtime configuration, read once from the environment at start-up.

use std::{env, str::FromStr};

/// Everything the API needs to know about its surroundings.
#[derive(Debug, Clone)]
pub struct Config {
    /// Supavisor transaction pooler (port 6543), as the least-privileged `hris_app` role.
    pub database_url: String,

    /// Upper bound of pooled database connections held by this process.
    pub db_max_connections: u32,

    /// Connections kept open while idle, so a burst does not wait for TLS handshakes.
    pub db_min_connections: u32,

    /// Send each operation with the simple query protocol (one network round
    /// trip) instead of as a prepared statement (two). See [`crate::db`].
    pub db_single_round_trip: bool,

    /// Base URL of the Supabase project, without a trailing slash.
    pub supabase_url: String,

    /// Publishable API key, sent to Supabase Auth with every call.
    pub supabase_publishable_key: String,

    /// Address the HTTP server listens on (loopback: nginx sits in front).
    pub bind_addr: String,

    /// Whether session cookies carry `Secure`. Off only for plain-http local development.
    pub cookie_secure: bool,

    /// Run scheduled jobs (reminders, clean-ups) in this process.
    ///
    /// Off while the old deployment still runs them, so nothing is sent twice.
    pub jobs_enabled: bool,

    /// Public address of the web app, without a trailing slash: links in e-mails point here.
    pub public_url: String,

    /// Supabase service-role key. Only for the Auth Admin API (creating accounts,
    /// setting passwords) and scheduled jobs; never used for a user's request.
    /// Optional: without it those features answer `admin_unavailable`.
    pub service_role_key: Option<String>,
}

/// A missing or malformed environment variable.
#[derive(Debug, thiserror::Error)]
#[error("incomplete configuration: {0}")]
pub struct ConfigError(String);

/// Reads an environment variable that must be present and non-empty.
///
/// # Arguments
///
/// * `key` - Name of the environment variable.
///
/// # Returns
///
/// The trimmed value.
///
/// # Errors
///
/// Returns [`ConfigError`] when the variable is unset or blank.
fn required(key: &str) -> Result<String, ConfigError> {
    optional(key).ok_or_else(|| ConfigError(format!("{key} is not set (see backend/.env.example)")))
}

/// Reads an environment variable that may be absent.
///
/// # Arguments
///
/// * `key` - Name of the environment variable.
///
/// # Returns
///
/// The trimmed value, or `None` when unset or blank.
fn optional(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// Reads a boolean environment variable (`true`/`1` or `false`/`0`).
///
/// # Arguments
///
/// * `key` - Name of the environment variable.
/// * `default` - Value used when the variable is unset.
///
/// # Returns
///
/// The flag.
fn flag(key: &str, default: bool) -> bool {
    match optional(key).as_deref() {
        Some("true" | "1") => true,
        Some("false" | "0") => false,
        _ => default,
    }
}

/// Reads a numeric environment variable, falling back to a default.
///
/// # Arguments
///
/// * `key` - Name of the environment variable.
/// * `default` - Value used when the variable is unset.
///
/// # Returns
///
/// The parsed number, or `default`.
///
/// # Errors
///
/// Returns [`ConfigError`] when the variable is set but is not a number.
fn number<T: FromStr>(key: &str, default: T) -> Result<T, ConfigError> {
    match optional(key) {
        None => Ok(default),
        Some(raw) => raw.parse().map_err(|_| ConfigError(format!("{key} must be a number"))),
    }
}

impl Config {
    /// Builds the configuration from the process environment.
    ///
    /// # Returns
    ///
    /// The complete configuration.
    ///
    /// # Errors
    ///
    /// Returns [`ConfigError`] naming the first variable that is missing or malformed.
    pub fn from_env() -> Result<Self, ConfigError> {
        Ok(Self {
            database_url: required("DATABASE_URL")?,
            db_max_connections: number("DB_MAX_CONNECTIONS", 8)?,
            db_min_connections: number("DB_MIN_CONNECTIONS", 2)?,
            db_single_round_trip: flag("DB_SINGLE_ROUND_TRIP", false),
            supabase_url: required("SUPABASE_URL")?.trim_end_matches('/').to_owned(),
            supabase_publishable_key: required("SUPABASE_PUBLISHABLE_KEY")?,
            bind_addr: optional("BIND_ADDR").unwrap_or_else(|| "127.0.0.1:8788".to_owned()),
            cookie_secure: flag("COOKIE_SECURE", true),
            jobs_enabled: flag("JOBS_ENABLED", false),
            public_url: optional("PUBLIC_URL")
                .unwrap_or_else(|| "https://hris.treelogy-services.my.id".to_owned())
                .trim_end_matches('/')
                .to_owned(),
            service_role_key: optional("SUPABASE_SERVICE_ROLE_KEY"),
        })
    }
}
