//! Async Emby client.
//!
//! One shared [`reqwest::Client`] is passed into [`EmbyClient::new`] so all
//! commands reuse connections. Timeouts: 15 s for normal calls, 20 s for login,
//! 5 s for logout (a slow server must not delay a local sign-out).
//! Errors never contain the request body or the access token.

use std::fmt;
use std::time::Duration;

use bytes::Bytes;
use reqwest::{Client, Method, RequestBuilder};
use serde_json::json;

use crate::auth::{authorization_header, CLIENT_NAME, CLIENT_VERSION};
use crate::clean;
use crate::error::{ApiError, ApiErrorKind, ApiResult};
use crate::model::{
    chapters_from_raw, pick_playback_source, EmbyApplyRemoteSearchRequest, EmbyChapter,
    EmbyImageRequest, EmbyItem, EmbyItemsPage, EmbyItemsRequest, EmbyPlaybackRequest,
    EmbyPlaybackTarget, EmbyRemoteSearchRequest, EmbyReportRequest, EmbyView, RawAuthResponse,
    RawChapter, RawItem, RawItemsResponse, RawPlaybackInfo, RawPublicSystemInfo,
    DEFAULT_IMAGE_WIDTH,
};
use crate::report::{ReportBody, ReportEvent};
use crate::ticks::ticks_to_seconds;
use crate::url::{absolutize, build_url, redact_url, same_origin, with_api_key};

/// Timeout for normal API requests.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
/// Timeout for `POST /Users/AuthenticateByName`.
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(20);
/// Timeout for `POST /Sessions/Logout`: revoking the token must never keep the
/// UI waiting on a slow or unreachable server; the local session is dropped
/// regardless.
pub const LOGOUT_TIMEOUT: Duration = Duration::from_secs(5);

/// Fields requested for item lists/details. The frontend contract depends on
/// these (`userData`, `imageTags`, `primaryImageAspectRatio`, ...).
const ITEM_FIELDS: &str =
    "PrimaryImageAspectRatio,Overview,Genres,UserData,DateCreated";
/// Detail page: the list fields plus cast/crew, studios, taglines and the
/// streams (top level and per media source; servers differ).
const DETAIL_FIELDS: &str =
    "PrimaryImageAspectRatio,Overview,Genres,UserData,DateCreated,People,Studios,Taglines,MediaStreams,MediaSources,Chapters";

/// Builds the shared HTTP client. `tls` is a crate feature, so the same call
/// works for plain-http tests and for https in the desktop build.
pub fn default_http_client() -> ApiResult<Client> {
    Client::builder()
        // reqwest strips standard Authorization on cross-origin redirects, but
        // not the custom Emby headers. A 307/308 can also replay a login body.
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let origin = attempt.url().origin();
            if attempt.previous().first().is_some_and(|url| url.origin() == origin) {
                reqwest::redirect::Policy::default().redirect(attempt)
            } else {
                attempt.stop()
            }
        }))
        .timeout(DEFAULT_TIMEOUT)
        .user_agent(format!("{CLIENT_NAME}/{CLIENT_VERSION}"))
        .build()
        .map_err(|_| ApiError::invalid_input("无法初始化 HTTP 客户端"))
}

/// Result of a successful `AuthenticateByName` plus the resolved server name.
#[derive(Clone, PartialEq, Eq)]
pub struct LoginOutcome {
    pub access_token: String,
    pub user_id: String,
    pub user_name: String,
    pub server_name: String,
}

impl fmt::Debug for LoginOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginOutcome")
            .field("access_token", &"<redacted>")
            .field("user_id", &self.user_id)
            .field("user_name", &self.user_name)
            .field("server_name", &self.server_name)
            .finish()
    }
}

/// Thin wrapper over Emby endpoints. Cloneable; the underlying `reqwest::Client`
/// is shared.
#[derive(Clone)]
pub struct EmbyClient {
    http: Client,
    server_url: String,
    device_id: String,
    device_name: String,
    token: Option<String>,
}

impl fmt::Debug for EmbyClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EmbyClient")
            .field("server_url", &self.server_url)
            .field("device_id", &self.device_id)
            .field("device_name", &self.device_name)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

impl EmbyClient {
    /// Unauthenticated client (login, public system info).
    pub fn new(
        http: Client,
        server_url: impl Into<String>,
        device_id: impl Into<String>,
        device_name: impl Into<String>,
    ) -> Self {
        Self {
            http,
            server_url: server_url.into(),
            device_id: device_id.into(),
            device_name: device_name.into(),
            token: None,
        }
    }

    /// Authenticated client used for every request after `login`.
    pub fn with_token(
        http: Client,
        server_url: impl Into<String>,
        device_id: impl Into<String>,
        device_name: impl Into<String>,
        token: impl Into<String>,
    ) -> Self {
        Self {
            token: Some(token.into()),
            ..Self::new(http, server_url, device_id, device_name)
        }
    }

    /// Direct login. Username/password are only used for this request; the
    /// returned token is stored by the caller (never by this crate).
    pub async fn login(&self, username: &str, password: &str) -> ApiResult<LoginOutcome> {
        let username = username.trim();
        if username.is_empty() {
            return Err(ApiError::invalid_input("请输入用户名"));
        }

        let url = self.endpoint(&["Users", "AuthenticateByName"], &[])?;
        let payload = json!({ "Username": username, "Pw": password });
        let builder = self
            .request(Method::POST, &url)
            .timeout(LOGIN_TIMEOUT)
            .json(&payload);
        let body = self
            .send(builder, LOGIN_TIMEOUT, &url)
            .await
            .map_err(|err| match err.kind() {
                // Wrong credentials are a user error, not an expired session.
                ApiErrorKind::TokenExpired | ApiErrorKind::Forbidden => {
                    ApiError::invalid_credentials("用户名或密码错误，或该用户没有登录权限")
                }
                _ => err,
            })?;

        let auth: RawAuthResponse = parse_json(&body, "登录")?;
        let access_token = auth
            .access_token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                ApiError::decode("该地址不是有效的 Emby 服务器（登录响应缺少 AccessToken）")
            })?;
        let user = auth.user.unwrap_or_default();
        let user_id = user
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                ApiError::decode("该地址不是有效的 Emby 服务器（登录响应缺少 User.Id）")
            })?;
        let user_name = user
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| username.to_string());

        let server_name = auth
            .server_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);

        let server_name = match server_name {
            Some(name) => name,
            // /System/Info/Public is the only reliable source for the display
            // name; failure is not fatal, the host name is a fine fallback.
            None => self
                .fetch_server_name()
                .await
                .unwrap_or_else(|| host_of(&self.server_url)),
        };

        Ok(LoginOutcome {
            access_token,
            user_id,
            user_name,
            server_name,
        })
    }

    /// Checks that the stored token is still accepted for `user_id`.
    ///
    /// `GET /Users/{id}` is the only endpoint that both requires a valid token
    /// and is available to a normal user (Emby has no `/Users/Me`). Errors keep
    /// their semantic kind, so the caller can tell an expired token
    /// ([`ApiErrorKind::TokenExpired`]) from a permission problem
    /// ([`ApiErrorKind::Forbidden`]) or an unknown user
    /// ([`ApiErrorKind::NotFound`]) without looking at HTTP statuses.
    pub async fn current_user(&self, user_id: &str) -> ApiResult<()> {
        let _token = self.token()?;
        let user_id = required_user_id(user_id)?;
        let url = self.endpoint(&["Users", user_id], &[])?;
        self.send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await
            .map(|_body| ())
    }

    /// Revokes the access token server-side (`POST /Sessions/Logout`).
    ///
    /// Uses a short timeout: the local session is dropped by the caller no
    /// matter what this returns, so a slow server must not block signing out.
    pub async fn logout(&self) -> ApiResult<()> {
        let _token = self.token()?;
        let url = self.endpoint(&["Sessions", "Logout"], &[])?;
        self.send(
            self.request(Method::POST, &url),
            LOGOUT_TIMEOUT,
            &url,
        )
        .await
        .map(|_body| ())
    }

    pub async fn views(&self, user_id: &str) -> ApiResult<Vec<EmbyView>> {
        let _token = self.token()?;
        let url = self.endpoint(&["Users", user_id, "Views"], &[])?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItemsResponse = parse_json(&body, "媒体库")?;
        Ok(raw
            .items
            .unwrap_or_default()
            .into_iter()
            .map(RawItem::into_view)
            .collect())
    }

    pub async fn items(
        &self,
        user_id: &str,
        req: &EmbyItemsRequest,
    ) -> ApiResult<EmbyItemsPage> {
        let _token = self.token()?;

        let mut query: Vec<(&str, String)> = vec![
            ("Fields", ITEM_FIELDS.to_string()),
            ("EnableUserData", "true".to_string()),
            // Thumb is the image the thumbnail view prefers. Without asking
            // for it Emby leaves ImageTags.Thumb out of the response, so every
            // landscape card had to fall back to a poster.
            ("EnableImageTypes", "Primary,Thumb,Backdrop".to_string()),
            ("ImageTypeLimit", "1".to_string()),
            ("Recursive", req.recursive.unwrap_or(true).to_string()),
            (
                "SortBy",
                clean(req.sort_by.as_deref()).unwrap_or_else(|| "SortName".to_string()),
            ),
            ("SortOrder", sort_order(req.sort_order.as_deref()).to_string()),
        ];
        if let Some(parent) = clean(req.parent_id.as_deref()) {
            query.push(("ParentId", parent));
        }
        if let Some(types) = clean(req.include_item_types.as_deref()) {
            query.push(("IncludeItemTypes", types));
        }
        if let Some(term) = clean(req.search_term.as_deref()) {
            query.push(("SearchTerm", term));
        }
        if let Some(filters) = clean(req.filters.as_deref()) {
            query.push(("Filters", filters));
        }
        if let Some(genres) = clean(req.genres.as_deref()) {
            query.push(("Genres", genres));
        }
        if let Some(start_index) = req.start_index {
            query.push(("StartIndex", start_index.to_string()));
        }
        if let Some(limit) = req.limit.filter(|limit| *limit > 0) {
            query.push(("Limit", limit.to_string()));
        }

        let pairs: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let url = self.endpoint(&["Users", user_id, "Items"], &pairs)?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItemsResponse = parse_json(&body, "媒体库条目列表")?;
        Ok(raw.into_page())
    }

    /// Continue-watching list (`GET /Users/{id}/Items/Resume`).
    ///
    /// Emby returns the most recently played item first; ordering is left to
    /// the server, so no `SortBy`/`SortOrder` is sent. Only video is requested
    /// and the response has the same shape as [`Self::items`]. `limit == 0`
    /// omits `Limit` entirely (server default page size).
    pub async fn resume(&self, user_id: &str, limit: u32) -> ApiResult<EmbyItemsPage> {
        let _token = self.token()?;

        let mut query: Vec<(&str, String)> = vec![
            ("MediaTypes", "Video".to_string()),
            ("EnableUserData", "true".to_string()),
            ("Fields", ITEM_FIELDS.to_string()),
            // The hero and continue cards are landscape: ask for Thumb too,
            // otherwise an episode without a Backdrop falls back to its poster.
            ("EnableImageTypes", "Primary,Thumb,Backdrop".to_string()),
            ("ImageTypeLimit", "1".to_string()),
        ];
        if limit > 0 {
            query.push(("Limit", limit.to_string()));
        }

        let pairs: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let url = self.endpoint(&["Users", user_id, "Items", "Resume"], &pairs)?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItemsResponse = parse_json(&body, "继续观看列表")?;
        Ok(raw.into_page())
    }

    pub async fn item(&self, user_id: &str, item_id: &str) -> ApiResult<EmbyItem> {
        let _token = self.token()?;
        let item_id = required_item_id(item_id)?;
        let url = self.endpoint(
            &["Users", user_id, "Items", item_id],
            &[("Fields", DETAIL_FIELDS), ("EnableUserData", "true")],
        )?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItem = parse_json(&body, "条目")?;
        Ok(raw.into_item())
    }

    /// "More like this" (`GET /Items/{id}/Similar`).
    pub async fn similar(
        &self,
        user_id: &str,
        item_id: &str,
        limit: u32,
    ) -> ApiResult<EmbyItemsPage> {
        let _token = self.token()?;
        let item_id = required_item_id(item_id)?;
        let limit = limit.to_string();
        let url = self.endpoint(
            &["Items", item_id, "Similar"],
            &[
                ("UserId", user_id),
                ("Limit", limit.as_str()),
                ("Fields", ITEM_FIELDS),
                ("EnableUserData", "true"),
            ],
        )?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItemsResponse = parse_json(&body, "相似条目")?;
        Ok(raw.into_page())
    }

    /// Marks an item watched (`POST`) or unwatched (`DELETE`) for the user.
    pub async fn set_played(&self, user_id: &str, item_id: &str, played: bool) -> ApiResult<()> {
        let _token = self.token()?;
        let item_id = required_item_id(item_id)?;
        let method = if played { Method::POST } else { Method::DELETE };
        let url = self.endpoint(&["Users", user_id, "PlayedItems", item_id], &[])?;
        self.send(self.request(method, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        Ok(())
    }

    /// Adds (`POST`) or removes (`DELETE`) the user's favorite mark.
    pub async fn set_favorite(
        &self,
        user_id: &str,
        item_id: &str,
        favorite: bool,
    ) -> ApiResult<()> {
        let _token = self.token()?;
        let item_id = required_item_id(item_id)?;
        let method = if favorite {
            Method::POST
        } else {
            Method::DELETE
        };
        let url = self.endpoint(&["Users", user_id, "FavoriteItems", item_id], &[])?;
        self.send(self.request(method, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        Ok(())
    }

    /// Deletes one or more items (`POST /Items/Delete?Ids=...`).
    ///
    /// Emby deletes the library entry and, for library content, its media
    /// files; the caller must show a confirmation first. The server enforces
    /// the administrator permission.
    pub async fn delete_items(&self, ids: &[String]) -> ApiResult<()> {
        let _token = self.token()?;
        let ids: Vec<&str> = ids
            .iter()
            .map(|id| id.trim())
            .filter(|id| !id.is_empty())
            .collect();
        if ids.is_empty() {
            return Err(ApiError::invalid_input("缺少要删除的条目 id"));
        }
        let joined = ids.join(",");
        let url = self.endpoint(&["Items", "Delete"], &[("Ids", joined.as_str())])?;
        self.send(self.request(Method::POST, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        Ok(())
    }

    /// File paths Emby will delete with the item (`GET /Items/{id}/DeleteInfo`).
    /// Used only to make the destructive confirmation explicit.
    pub async fn delete_info(&self, item_id: &str) -> ApiResult<Vec<String>> {
        let _token = self.token()?;
        let item_id = required_item_id(item_id)?;
        let url = self.endpoint(&["Items", item_id, "DeleteInfo"], &[])?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let value: serde_json::Value = parse_json(&body, "删除信息")?;
        Ok(value
            .get("Paths")
            .and_then(serde_json::Value::as_array)
            .map(|paths| {
                paths
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Searches the enabled metadata providers (`POST /Items/RemoteSearch/{Type}`).
    ///
    /// The returned objects are the provider results exactly as Emby sends
    /// them; the frontend passes the chosen object back unchanged to
    /// [`Self::apply_remote_search`].
    pub async fn remote_search(
        &self,
        req: &EmbyRemoteSearchRequest,
    ) -> ApiResult<Vec<serde_json::Value>> {
        let _token = self.token()?;
        let item_id = required_item_id(&req.item_id)?;
        let item_type = req.item_type.trim();
        if item_type.is_empty() {
            return Err(ApiError::invalid_input("缺少条目类型"));
        }
        let name = req.name.trim();
        if name.is_empty() {
            return Err(ApiError::invalid_input("请输入要搜索的名称"));
        }
        // Official Identify sends the text fields from the dialog's
        // `data-lookup` attributes; the year key is `Year`, not
        // `ProductionYear` (that is the response/card field).
        let mut search_info = json!({ "ProviderIds": {}, "Name": name });
        if let Some(year) = req.production_year.filter(|year| *year > 0) {
            search_info["Year"] = json!(year);
        }
        let body = json!({ "SearchInfo": search_info, "ItemId": item_id });
        let url = self.endpoint(&["Items", "RemoteSearch", item_type], &[])?;
        let response = self
            .send(
                self.request(Method::POST, &url).json(&body),
                DEFAULT_TIMEOUT,
                &url,
            )
            .await?;
        parse_json(&response, "远程搜索结果")
    }

    /// Applies a chosen remote-search result (`POST /Items/RemoteSearch/Apply/{id}`).
    pub async fn apply_remote_search(&self, req: &EmbyApplyRemoteSearchRequest) -> ApiResult<()> {
        let _token = self.token()?;
        let item_id = required_item_id(&req.item_id)?;
        if req.result.is_null() {
            return Err(ApiError::invalid_input("请选择识别结果"));
        }
        let replace = if req.replace_all_images {
            "true"
        } else {
            "false"
        };
        let url = self.endpoint(
            &["Items", "RemoteSearch", "Apply", item_id],
            &[("ReplaceAllImages", replace)],
        )?;
        self.send(
            self.request(Method::POST, &url).json(&req.result),
            DEFAULT_TIMEOUT,
            &url,
        )
        .await?;
        Ok(())
    }

    /// Absolute URL for one remote-search result image. Emby serves provider
    /// images through `Items/RemoteSearch/Image`; the raw result only carries
    /// a provider-relative `ImageUrl`.
    pub fn remote_search_image_url(
        &self,
        image_url: &str,
        provider: Option<&str>,
    ) -> ApiResult<String> {
        let token = self.token()?.to_string();
        let image_url = image_url.trim();
        if image_url.is_empty() {
            return Err(ApiError::invalid_input("缺少识别结果的图片地址"));
        }
        let mut query: Vec<(&str, String)> = vec![("imageUrl", image_url.to_string())];
        if let Some(provider) = clean(provider) {
            query.push(("ProviderName", provider));
        }
        let pairs: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let url = self.endpoint(&["Items", "RemoteSearch", "Image"], &pairs)?;
        Ok(with_api_key(&url, &token))
    }

    /// Works featuring a person (`GET /Persons/{id}/Items`).
    ///
    /// The response uses the regular item shape, so it goes through the same
    /// `RawItemsResponse` parser as `items`. `limit == 0` omits `Limit`
    /// entirely (server default page size).
    pub async fn person_items(
        &self,
        user_id: &str,
        person_id: &str,
        limit: u32,
    ) -> ApiResult<EmbyItemsPage> {
        let _token = self.token()?;
        let person_id = required_person_id(person_id)?;

        let mut query: Vec<(&str, String)> = vec![
            ("UserId", user_id.to_string()),
            ("Recursive", "true".to_string()),
            ("Fields", ITEM_FIELDS.to_string()),
            ("EnableUserData", "true".to_string()),
            ("EnableImageTypes", "Primary,Backdrop".to_string()),
            ("ImageTypeLimit", "1".to_string()),
            ("SortBy", "SortName".to_string()),
            ("SortOrder", "Ascending".to_string()),
        ];
        if limit > 0 {
            query.push(("Limit", limit.to_string()));
        }

        let pairs: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let url = self.endpoint(&["Persons", person_id, "Items"], &pairs)?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await?;
        let raw: RawItemsResponse = parse_json(&body, "演员作品列表")?;
        Ok(raw.into_page())
    }

    /// Resolves a directly playable URL.
    ///
    /// 1. The item is read first: it carries the saved position and, before
    ///    `PlaybackInfo` can replace them, the chapters (see step 4).
    /// 2. `PlaybackInfo` is requested with a `DeviceProfile` and transcoding
    ///    disabled.
    /// 3. The first source with a `DirectStreamUrl` wins; otherwise the
    ///    `/Videos/{id}/stream?static=true` fallback is built.
    /// 4. Chapters come from the media source, or from the item read when the
    ///    source list lost its intro markers (`playback_chapters`). The URL is
    ///    made absolute; only same-origin streams get the Emby `api_key`.
    pub async fn playback_target(
        &self,
        user_id: &str,
        req: &EmbyPlaybackRequest,
    ) -> ApiResult<EmbyPlaybackTarget> {
        let token = self.token()?;
        let item_id = required_item_id(&req.item_id)?.to_string();

        // Read the item before `PlaybackInfo`. Emby probes a strm media source
        // the first time it is played — the `PlaybackInfo` call below is what
        // triggers it — and saves the probe result over the item's chapters, so
        // that one launch comes back without the `IntroStart`/`IntroEnd`
        // markers. The item read is a database read and still has them.
        let item = self.item(user_id, &item_id).await?;

        let start_seconds = match req.start_seconds.filter(|seconds| seconds.is_finite()) {
            Some(seconds) => seconds.max(0.0),
            None => item
                .user_data
                .playback_position_ticks
                .map(ticks_to_seconds)
                .unwrap_or(0.0)
                .max(0.0),
        };

        let url = self.endpoint(&["Items", &item_id, "PlaybackInfo"], &[("UserId", user_id)])?;
        let payload = json!({
            "UserId": user_id,
            "StartTimeTicks": 0,
            "IsPlayback": true,
            "AutoOpenLiveStream": false,
            "EnableDirectPlay": true,
            "EnableDirectStream": true,
            "EnableTranscoding": false,
            // Without a profile Emby may transcode even when direct play would work.
            "DeviceProfile": device_profile(),
        });
        let body = self
            .send(
                self.request(Method::POST, &url).json(&payload),
                DEFAULT_TIMEOUT,
                &url,
            )
            .await?;
        let info: RawPlaybackInfo = parse_json(&body, "播放信息")?;

        let source = pick_playback_source(&info).ok_or_else(no_source_error)?;
        let source_id = source
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let direct = source
            .direct_stream_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty());

        let raw_url = match direct {
            Some(direct) => absolutize(&self.server_url, direct),
            None => {
                let source_id = source_id.ok_or_else(no_source_error)?;
                self.endpoint(
                    &["Videos", &item_id, "stream"],
                    &[("static", "true"), ("mediaSourceId", source_id)],
                )?
            }
        };
        let url = if same_origin(&self.server_url, &raw_url) {
            with_api_key(&raw_url, token)
        } else {
            raw_url
        };

        let play_session_id = source
            .play_session_id
            .as_deref()
            .and_then(|id| clean(Some(id)))
            .or_else(|| {
                info.play_session_id
                    .as_deref()
                    .and_then(|id| clean(Some(id)))
            });

        Ok(EmbyPlaybackTarget {
            item_id,
            url,
            play_session_id,
            media_source_id: source_id.map(str::to_string),
            start_seconds,
            // The source is borrowed from `info`; chapters are tiny and this is
            // one launch per playback, so cloning them is cheaper than adding a
            // second representation just to move them out.
            chapters: playback_chapters(source.chapters.clone(), item.chapters),
        })
    }

    /// Reports one playback event. Mapping:
    /// - start -> `/Sessions/Playing` (no `EventName`)
    /// - progress/seek -> `/Sessions/Playing/Progress`, `TimeUpdate`
    /// - pause/unpause -> `/Sessions/Playing/Progress`, `Pause`/`Unpause`
    /// - stop/ended -> `/Sessions/Playing/Stopped`, `Stop`
    pub async fn report_playback(&self, req: &EmbyReportRequest) -> ApiResult<()> {
        let _token = self.token()?;
        required_item_id(&req.item_id)?;
        let event = ReportEvent::parse(&req.event)?;
        let body = ReportBody::new(req, event);
        let url = self.endpoint(event.segments(), &[])?;
        self.send(
            self.request(Method::POST, &url).json(&body),
            DEFAULT_TIMEOUT,
            &url,
        )
        .await?;
        Ok(())
    }

    /// Builds an absolute image URL with `api_key`. Defaults: `Primary`, 400 px.
    pub fn image_url(&self, req: &EmbyImageRequest) -> ApiResult<String> {
        let token = self.token()?.to_string();
        let item_id = required_item_id(&req.item_id)?;
        let image_type = req
            .image_type
            .as_deref()
            .map(str::trim)
            .filter(|kind| !kind.is_empty())
            .unwrap_or("Primary");
        let mut query: Vec<(&str, String)> = vec![(
            "maxWidth",
            req.max_width
                .unwrap_or(DEFAULT_IMAGE_WIDTH)
                .to_string(),
        )];
        if let Some(tag) = clean(req.tag.as_deref()) {
            query.push(("tag", tag));
        }
        let pairs: Vec<(&str, &str)> = query
            .iter()
            .map(|(key, value)| (*key, value.as_str()))
            .collect();
        let url = self.endpoint(&["Items", item_id, "Images", image_type], &pairs)?;
        Ok(with_api_key(&url, &token))
    }

    fn token(&self) -> ApiResult<&str> {
        self.token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .ok_or_else(|| ApiError::invalid_input("尚未登录 Emby 服务器"))
    }

    fn endpoint(&self, segments: &[&str], query: &[(&str, &str)]) -> ApiResult<String> {
        build_url(&self.server_url, segments, query)
    }

    fn request(&self, method: Method, url: &str) -> RequestBuilder {
        let authorization =
            authorization_header(&self.device_name, &self.device_id, self.token.as_deref());
        let mut builder = self
            .http
            .request(method, url)
            .header("X-Emby-Authorization", authorization)
            .header("Accept", "application/json");
        if let Some(token) = self.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            builder = builder.header("X-Emby-Token", token);
        }
        builder
    }

    async fn send(
        &self,
        builder: RequestBuilder,
        timeout: Duration,
        url: &str,
    ) -> ApiResult<Bytes> {
        let response = builder
            .send()
            .await
            .map_err(|err| transport_error(err, timeout, url))?;
        let status = response.status();
        if status.is_redirection() && response.headers().contains_key(reqwest::header::LOCATION) {
            return Err(ApiError::invalid_input(
                "为保护登录信息，已停止服务器重定向。请直接填写跳转后的 Emby 服务器地址。",
            ));
        }
        if !status.is_success() {
            // Do not download an error page just to discard it. The status is
            // all the caller maps on; the body is not part of the contract.
            return Err(ApiError::http_status(status.as_u16(), url));
        }
        response
            .bytes()
            .await
            .map_err(|err| transport_error(err, timeout, url))
    }

    async fn fetch_server_name(&self) -> Option<String> {
        let url = self.endpoint(&["System", "Info", "Public"], &[]).ok()?;
        let body = self
            .send(self.request(Method::GET, &url), DEFAULT_TIMEOUT, &url)
            .await
            .ok()?;
        let info: RawPublicSystemInfo = serde_json::from_slice(&body).ok()?;
        info.server_name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
    }
}

fn required_id<'a>(value: &'a str, what: &str) -> ApiResult<&'a str> {
    let value = value.trim();
    if value.is_empty() {
        return Err(ApiError::invalid_input(format!("缺少{what} id")));
    }
    Ok(value)
}

fn required_user_id(user_id: &str) -> ApiResult<&str> {
    required_id(user_id, "用户")
}

fn required_item_id(item_id: &str) -> ApiResult<&str> {
    required_id(item_id, "条目")
}

fn required_person_id(person_id: &str) -> ApiResult<&str> {
    required_id(person_id, "演员")
}

fn no_source_error() -> ApiError {
    ApiError::no_playable_source("该媒体没有可直接播放的源（需要转码，当前版本尚未实现）")
}

/// Chapters for the player: the media source's own list wins, unless it no
/// longer carries an intro marker and the item still does — Emby's playback
/// probe replaces an item's chapters with the probe result on a strm source's
/// first playback, so the source list can be the one that lost the markers.
fn playback_chapters(
    source: Option<Vec<RawChapter>>,
    item_chapters: Vec<EmbyChapter>,
) -> Vec<EmbyChapter> {
    let chapters = chapters_from_raw(source);
    if chapters.iter().any(has_intro_start) || !item_chapters.iter().any(has_intro_start) {
        return chapters;
    }
    item_chapters
}

fn has_intro_start(chapter: &EmbyChapter) -> bool {
    chapter.marker_type.as_deref() == Some("IntroStart")
}

/// Emby's `SortOrder` query value. Anything other than an explicit descending
/// value keeps the historical default (`Ascending`), so older callers that do
/// not send `sortOrder` are unaffected.
fn sort_order(value: Option<&str>) -> &'static str {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value)
            if value.eq_ignore_ascii_case("Descending") || value.eq_ignore_ascii_case("Desc") =>
        {
            "Descending"
        }
        _ => "Ascending",
    }
}

fn parse_json<T: serde::de::DeserializeOwned>(body: &[u8], what: &str) -> ApiResult<T> {
    serde_json::from_slice(body).map_err(|_| {
        ApiError::decode(format!(
            "Emby {what}响应无法解析（该地址可能不是 Emby 服务器，或版本过旧）"
        ))
    })
}

/// Maps transport failures without ever formatting the underlying reqwest error:
/// its `Display` includes the URL, which may contain `api_key`.
fn transport_error(err: reqwest::Error, timeout: Duration, url: &str) -> ApiError {
    let target = redact_url(url);
    if err.is_timeout() {
        ApiError::network(format!(
            "连接 Emby 服务器超时（{} 秒）：{target}",
            timeout.as_secs()
        ))
    } else if err.is_connect() {
        ApiError::network(format!(
            "无法连接 Emby 服务器，请检查地址与网络：{target}"
        ))
    } else if err.is_decode() {
        ApiError::decode(format!("Emby 响应无法解析：{target}"))
    } else {
        ApiError::network(format!("Emby 网络请求失败：{target}"))
    }
}

fn host_of(server_url: &str) -> String {
    url::Url::parse(server_url)
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            })
        })
        .unwrap_or_else(|| "Emby".to_string())
}

/// Permissive `DeviceProfile` for direct play: mpv handles a wide range of
/// containers/codecs, so codecs are left unrestricted and transcoding is
/// disabled in the PlaybackInfo body.
fn device_profile() -> serde_json::Value {
    json!({
        "Name": CLIENT_NAME,
        "MaxStreamingBitrate": 140_000_000,
        "DirectPlayProfiles": [
            {
                "Container": "mkv,mp4,m4v,mov,webm,avi,ts,m2ts,flv,wmv,mpg,mpeg,ogv,3gp",
                "Type": "Video"
            },
            {
                "Container": "mp3,flac,aac,m4a,ogg,opus,wav,wma",
                "Type": "Audio"
            }
        ],
        "TranscodingProfiles": []
    })
}
