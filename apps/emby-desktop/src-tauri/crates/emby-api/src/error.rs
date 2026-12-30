//! Error type shared by every `emby-api` call.
//!
//! Every failure carries an explicit semantic kind, so callers (the Tauri
//! command layer in particular) never have to re-inspect an HTTP status: 401
//! is [`ApiErrorKind::TokenExpired`], 403 is [`ApiErrorKind::Forbidden`], and
//! a permission problem is never reported as an expired session.
//!
//! Messages are meant to be shown in the UI: short, Chinese and free of
//! secrets. URLs included in messages are passed through [`redact_url`], which
//! removes the query string (where `api_key` lives) and URL credentials.

use std::fmt;

use crate::url::redact_url;

/// Semantic classification of an API failure.
///
/// This is the only thing callers should branch on; the HTTP status is already
/// folded into the kind (and into the message for diagnostics).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiErrorKind {
    /// HTTP 401: the token is no longer accepted and the session must be dropped.
    TokenExpired,
    /// HTTP 403: authenticated, but this user may not perform the operation.
    /// Deliberately *not* treated as an expired session.
    Forbidden,
    /// `AuthenticateByName` rejected the username/password (401/403 on login).
    /// Distinct from [`ApiErrorKind::TokenExpired`]: there is no session yet.
    InvalidCredentials,
    /// Bad caller input: empty id, invalid server URL, unknown event name.
    InvalidInput,
    /// Local persistence failed (session/device file/directory).
    Storage,
    /// Connection failure, timeout, DNS/TLS or a broken response body.
    Network,
    /// HTTP 5xx or a response the client cannot act on.
    Server,
    /// HTTP 404.
    NotFound,
    /// The response was not valid Emby JSON.
    Decode,
    /// PlaybackInfo returned no source the client can play without transcoding.
    NoPlayableSource,
}

/// Failure returned by every fallible `emby-api` operation.
#[derive(Debug, Clone)]
pub struct ApiError {
    kind: ApiErrorKind,
    message: String,
    /// HTTP status for failures that came from a response; `None` for local
    /// failures. Kept out of the message contract so callers can branch on an
    /// exact status (e.g. a filter endpoint that is not implemented).
    status: Option<u16>,
}

/// Convenience alias used across the crate.
pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn new(kind: ApiErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            status: None,
        }
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::InvalidInput, message)
    }

    pub fn storage(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::Storage, message)
    }

    pub fn network(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::Network, message)
    }

    pub fn invalid_credentials(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::InvalidCredentials, message)
    }

    pub fn decode(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::Decode, message)
    }

    pub fn no_playable_source(message: impl Into<String>) -> Self {
        Self::new(ApiErrorKind::NoPlayableSource, message)
    }

    /// Maps a non-success HTTP status to a readable, semantic error.
    ///
    /// `url` is only ever embedded after [`redact_url`], so a token that leaked
    /// into a query string cannot reach the frontend or a log line.
    pub fn http_status(status: u16, url: &str) -> Self {
        let target = redact_url(url);
        let error = match status {
            401 => Self::new(ApiErrorKind::TokenExpired, "登录已失效，请重新登录"),
            403 => Self::new(
                ApiErrorKind::Forbidden,
                format!("没有权限执行该操作（HTTP 403）：{target}"),
            ),
            404 => Self::new(
                ApiErrorKind::NotFound,
                format!("找不到请求的 Emby 资源（HTTP 404）：{target}"),
            ),
            500..=599 => Self::new(
                ApiErrorKind::Server,
                format!("Emby 服务器出错（HTTP {status}）：{target}"),
            ),
            _ => Self::new(
                ApiErrorKind::Server,
                format!("Emby 请求失败（HTTP {status}）：{target}"),
            ),
        };
        Self {
            status: Some(status),
            ..error
        }
    }

    pub fn kind(&self) -> ApiErrorKind {
        self.kind
    }

    /// HTTP status the server answered with, when the failure was one.
    pub(crate) fn status(&self) -> Option<u16> {
        self.status
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}
