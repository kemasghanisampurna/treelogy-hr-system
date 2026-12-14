//! E-mail over SMTP, as `src/lib/email.ts` (nodemailer) of the Next.js app.
//!
//! The same environment variables: `SMTP_HOST`, `SMTP_PORT` (default 465),
//! `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` (default
//! `Treelogy Workspace <SMTP_USER>`). Port 465 uses implicit TLS; any other
//! port upgrades with STARTTLS when the server offers it, as nodemailer's
//! `secure: PORT === 465`.

use std::{str::FromStr, sync::OnceLock};

use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, MultiPart},
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
    },
};

/// SMTP settings read once from the environment.
struct Smtp {
    /// The transport (connection settings and credentials).
    transport: AsyncSmtpTransport<Tokio1Executor>,
    /// The sender.
    from: Mailbox,
}

/// The configured SMTP server, built on first use.
static SMTP: OnceLock<Option<Smtp>> = OnceLock::new();

/// A non-empty environment variable.
///
/// # Arguments
///
/// * `name` - Its name.
///
/// # Returns
///
/// The value, or `None` when unset or empty.
pub(super) fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// Builds the transport from the environment.
///
/// # Returns
///
/// The SMTP settings, or `None` when host, user or password is missing or invalid.
fn build() -> Option<Smtp> {
    let host = env("SMTP_HOST")?;
    let user = env("SMTP_USER")?;
    let pass = env("SMTP_PASS")?;
    let port = env("SMTP_PORT").and_then(|p| p.parse::<u16>().ok()).unwrap_or(465);
    let from_text = env("SMTP_FROM").unwrap_or_else(|| format!("Treelogy Workspace <{user}>"));
    let from = match Mailbox::from_str(&from_text) {
        Ok(from) => from,
        Err(error) => {
            tracing::error!(%error, "SMTP_FROM is not a valid address");
            return None;
        }
    };
    let tls = match TlsParameters::new(host.clone()) {
        Ok(tls) => tls,
        Err(error) => {
            tracing::error!(%error, "SMTP TLS settings could not be built");
            return None;
        }
    };
    let tls = if port == 465 {
        Tls::Wrapper(tls)
    } else {
        Tls::Opportunistic(tls)
    };
    let transport = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host)
        .port(port)
        .tls(tls)
        .credentials(Credentials::new(user, pass))
        .timeout(Some(std::time::Duration::from_secs(20)))
        .build();
    Some(Smtp { transport, from })
}

/// The SMTP settings, when configured.
///
/// # Returns
///
/// The settings, or `None`.
fn smtp() -> Option<&'static Smtp> {
    SMTP.get_or_init(build).as_ref()
}

/// Whether e-mail can be sent (`isSmtpConfigured`).
///
/// # Returns
///
/// `true` when host, user and password are set.
pub(super) fn configured() -> bool {
    smtp().is_some()
}

/// Sends one e-mail with an HTML body and a plain-text alternative.
///
/// # Arguments
///
/// * `to` - Recipient address.
/// * `subject` - Subject line.
/// * `html` - HTML body.
/// * `text` - Plain-text body.
///
/// # Errors
///
/// A message when SMTP is not configured, the address is invalid or the server refuses.
pub(super) async fn send(to: &str, subject: &str, html: String, text: String) -> Result<(), String> {
    let smtp = smtp().ok_or_else(|| "smtp_not_configured".to_owned())?;
    let to = Mailbox::from_str(to).map_err(|e| e.to_string())?;
    let message = Message::builder()
        .from(smtp.from.clone())
        .to(to)
        .subject(subject)
        .multipart(MultiPart::alternative_plain_html(text, html))
        .map_err(|e| e.to_string())?;
    smtp.transport
        .send(message)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The shared branded HTML shell of every Treelogy e-mail (`brandedEmail()`).
///
/// # Arguments
///
/// * `heading` - Heading.
/// * `intro` - Small line under the brand, if any.
/// * `message` - Body paragraph (HTML allowed, as in Next.js).
/// * `cta` - Button label and URL, if any.
///
/// # Returns
///
/// The HTML body.
pub(super) fn branded(heading: &str, intro: Option<&str>, message: &str, cta: Option<(&str, &str)>) -> String {
    let cta = cta.map_or_else(String::new, |(label, url)| {
        format!(
            r#"<a href="{url}" style="display:inline-block;margin-top:18px;background:#2f5a2f;color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 20px;border-radius:12px">{label}</a>"#
        )
    });
    let intro = intro.map_or_else(String::new, |intro| {
        format!(r#"<p style="margin:0 0 20px;color:#6b7280;font-size:14px">{intro}</p>"#)
    });
    format!(
        r#"
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2421">
    <h2 style="margin:0 0 4px;font-size:20px;color:#2f5a2f">Treelogy Workspace</h2>
    {intro}
    <h3 style="margin:0 0 10px;font-size:16px">{heading}</h3>
    <p style="margin:0;font-size:14px;line-height:1.6;color:#374151">{message}</p>
    {cta}
    <p style="margin:24px 0 0;color:#9ca3af;font-size:12px">© Treelogy · Premium Organic Moringa</p>
  </div>"#
    )
}

/// Sends the password-reset code (`sendOtpEmail()`).
///
/// # Arguments
///
/// * `to` - The account's address.
/// * `code` - The six-digit code.
///
/// # Errors
///
/// A message when the e-mail could not be sent.
pub(super) async fn send_otp(to: &str, code: &str) -> Result<(), String> {
    let html = format!(
        r#"
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2421">
    <h2 style="margin:0 0 4px;font-size:20px;color:#2f5a2f">Treelogy Workspace</h2>
    <p style="margin:0 0 20px;color:#6b7280;font-size:14px">Reset kata sandi akunmu</p>
    <p style="margin:0 0 12px;font-size:14px">Gunakan kode verifikasi berikut:</p>
    <div style="font-size:34px;font-weight:700;letter-spacing:10px;background:#eef3ee;border-radius:14px;padding:18px 0;text-align:center;color:#2f5a2f">{code}</div>
    <p style="margin:18px 0 0;color:#6b7280;font-size:13px">Kode berlaku 10 menit. Abaikan email ini jika kamu tidak meminta reset kata sandi.</p>
    <p style="margin:24px 0 0;color:#9ca3af;font-size:12px">© Treelogy · Premium Organic Moringa</p>
  </div>"#
    );
    let text = format!(
        "Kode verifikasi reset kata sandi Treelogy Workspace: {code}\nBerlaku 10 menit. Abaikan jika kamu tidak meminta reset."
    );
    send(
        to,
        &format!("Kode reset kata sandi Treelogy Workspace: {code}"),
        html,
        text,
    )
    .await
}

/// The app's public origin for links in e-mails (`appOrigin()`): `APP_ORIGIN`, else `PUBLIC_URL`.
///
/// # Arguments
///
/// * `public_url` - The configured public URL of this deployment.
///
/// # Returns
///
/// The origin without a trailing slash.
pub(super) fn app_origin(public_url: &str) -> String {
    env("APP_ORIGIN")
        .unwrap_or_else(|| public_url.to_owned())
        .trim_end_matches('/')
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The branded shell keeps the Next.js markup, with and without a button.
    #[test]
    fn branded_shell() {
        let with = branded(
            "Judul",
            Some("Pengingat kontrak"),
            "Isi",
            Some(("Buka", "https://x/employees")),
        );
        assert!(with.contains(r#"<p style="margin:0 0 20px;color:#6b7280;font-size:14px">Pengingat kontrak</p>"#));
        assert!(with.contains(r#"<a href="https://x/employees""#));
        let without = branded("Judul", None, "Isi", None);
        assert!(!without.contains("<a "));
        assert!(!without.contains("Pengingat"));
    }
}
