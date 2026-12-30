//! Emby wire types.
//!
//! Two layers:
//! - `Raw*` structs deserialize the server's PascalCase JSON
//!   (`Id`, `Name`, `MediaSources`, ...). Field names here must stay aligned
//!   with Emby; renaming them silently drops data.
//! - The public `Emby*` structs are the TypeScript contract. They serialize as
//!   camelCase and never contain the access token. The frontend consumes these
//!   through the Tauri commands in `src/emby.rs`.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Default image width used by `emby_image_url`.
pub const DEFAULT_IMAGE_WIDTH: u32 = 400;

/// Session information exposed to the frontend. Deliberately has no token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbySession {
    pub server_url: String,
    pub user_id: String,
    pub user_name: String,
    pub server_name: String,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyView {
    pub id: String,
    pub name: String,
    pub collection_type: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyUserData {
    pub playback_position_ticks: Option<i64>,
    pub played: bool,
    /// The signed-in user's favorite mark (Emby's `UserData.IsFavorite`).
    pub favorite: bool,
    pub unplayed_item_count: Option<i32>,
    /// ISO 8601 time the user last played the item (`LastPlayedDate`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_played_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyItem {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub r#type: String,
    pub media_type: Option<String>,
    pub production_year: Option<i32>,
    /// Server-side creation timestamp (ISO 8601), used for "recently added".
    pub date_created: Option<String>,
    pub run_time_ticks: Option<i64>,
    pub image_tags: HashMap<String, String>,
    pub backdrop_image_tags: Vec<String>,
    /// Absolute image URLs, filled by the app layer once per response so the
    /// UI never has to ask for them one by one (they carry the api_key).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backdrop_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_backdrop_url: Option<String>,
    /// Series/season backdrop inherited by an episode. The episode's own
    /// Primary is a close-up screen grab; the hero prefers this wider art.
    pub parent_backdrop_item_id: Option<String>,
    pub parent_backdrop_image_tags: Vec<String>,
    pub primary_image_aspect_ratio: Option<f64>,
    pub user_data: EmbyUserData,
    pub series_id: Option<String>,
    pub series_name: Option<String>,
    pub index_number: Option<i32>,
    pub parent_index_number: Option<i32>,
    pub overview: Option<String>,
    pub genres: Vec<String>,
    // Detail data. Only `EmbyClient::item` requests these fields; in lists
    // they stay empty.
    #[serde(default)]
    pub people: Vec<EmbyPerson>,
    #[serde(default)]
    pub studios: Vec<String>,
    #[serde(default)]
    pub official_rating: Option<String>,
    #[serde(default)]
    pub community_rating: Option<f64>,
    #[serde(default)]
    pub tagline: Option<String>,
    #[serde(default)]
    pub premiere_date: Option<String>,
    #[serde(default)]
    pub end_date: Option<String>,
    /// Series status ("Continuing" / "Ended").
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub media_streams: Vec<EmbyMediaStream>,
    /// Chapter markers of the item (detail requests only).
    #[serde(default)]
    pub chapters: Vec<EmbyChapter>,
}

/// One chapter marker (`StartPositionTicks` converted to seconds).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyChapter {
    pub start_seconds: f64,
    pub name: String,
    /// Emby `MarkerType`: `Chapter`, `IntroStart`, `IntroEnd`, `CreditsStart`.
    /// `None` for older payloads and normal chapters without a marker type.
    #[serde(default)]
    pub marker_type: Option<String>,
}

/// Cast or crew member of an item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyPerson {
    pub id: Option<String>,
    pub name: String,
    /// Character name for actors (`Role` in Emby); often empty.
    pub role: Option<String>,
    /// Emby person type: "Actor", "Director", "Writer", "GuestStar", ...
    pub kind: Option<String>,
    pub primary_image_tag: Option<String>,
    /// Filled with the item response, like the item's own image URLs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
}

/// A video, audio or subtitle stream of the item's media.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyMediaStream {
    /// "Video", "Audio" or "Subtitle".
    pub kind: String,
    pub index: Option<i32>,
    pub codec: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub display_title: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub channels: Option<i32>,
    pub is_default: bool,
    pub is_forced: bool,
    pub is_external: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyItemsPage {
    pub items: Vec<EmbyItem>,
    pub total_record_count: u32,
    pub start_index: u32,
}

/// Resolved playback target handed to the frontend/`player_open`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyPlaybackTarget {
    pub item_id: String,
    pub url: String,
    pub play_session_id: Option<String>,
    pub media_source_id: Option<String>,
    pub start_seconds: f64,
    /// Chapters of the selected media source. `PlaybackInfo` carries them, so
    /// launching from a list does not need an extra detail request to obtain
    /// chapter/intro markers.
    #[serde(default)]
    pub chapters: Vec<EmbyChapter>,
    /// "DirectPlay" or "DirectStream": how the server delivers the URL.
    pub play_method: String,
    /// Server base URL and user the target was resolved for. Used to keep
    /// stopped reports for the same session; never a token.
    pub server_url: String,
    pub user_id: String,
    /// Subtitle streams of the selected source. Only external ones carry a
    /// loadable URL; embedded subtitles are played from the container by mpv.
    #[serde(default)]
    pub subtitle_streams: Vec<EmbySubtitleStream>,
}

/// One subtitle stream of the selected media source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbySubtitleStream {
    pub index: i32,
    /// Absolute URL when the stream can be loaded on its own; `None` keeps the
    /// stream in the list (the player skips entries without a URL).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub codec: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub display_title: Option<String>,
    pub is_default: bool,
    pub is_forced: bool,
    /// A sidecar file rather than a track inside the container.
    pub is_external: bool,
    /// Emby `IsTextSubtitleStream`: text subtitles can be delivered as files.
    pub is_text: bool,
    /// Emby `DeliveryMethod`: `External`, `Embed` or `Encode`.
    pub delivery_method: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyLoginRequest {
    pub server: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyItemsRequest {
    pub parent_id: Option<String>,
    pub start_index: Option<u32>,
    pub limit: Option<u32>,
    pub search_term: Option<String>,
    pub include_item_types: Option<String>,
    pub recursive: Option<bool>,
    pub sort_by: Option<String>,
    /// Ascending (default) or Descending; compared case-insensitively.
    pub sort_order: Option<String>,
    /// Comma-separated Emby Filters values, e.g. IsUnplayed.
    pub filters: Option<String>,
    /// Comma-separated genre names (the Genres query parameter).
    pub genres: Option<String>,
    /// Comma-separated genre ids (`GenreIds`).
    pub genre_ids: Option<String>,
    /// Comma-separated tag ids (`TagIds`).
    pub tag_ids: Option<String>,
    /// Comma-separated years (`Years`).
    pub years: Option<String>,
    /// Comma-separated official ratings (`OfficialRatings`).
    pub official_ratings: Option<String>,
    /// Emby `EnableTotalRecordCount`; `None` omits the parameter.
    pub enable_total_record_count: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyResumeRequest {
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyPlaybackRequest {
    pub item_id: String,
    pub start_seconds: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyReportRequest {
    pub item_id: String,
    pub media_source_id: Option<String>,
    pub play_session_id: Option<String>,
    pub position_seconds: f64,
    pub paused: bool,
    pub muted: bool,
    /// `start` | `progress` | `pause` | `unpause` | `seek` | `stop` | `ended`
    pub event: String,
    /// `DirectPlay` | `DirectStream` | `Transcode`; defaults to `DirectStream`.
    pub play_method: Option<String>,
    /// Emby stream index; `-1` for subtitles means "off".
    pub audio_stream_index: Option<i32>,
    pub subtitle_stream_index: Option<i32>,
    pub playback_rate: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyImageRequest {
    pub item_id: String,
    pub image_type: Option<String>,
    pub max_width: Option<u32>,
    pub tag: Option<String>,
}

/// Parameters for Emby's Identify remote search. `item_type` is the server
/// item type (`Movie`, `Series`, ...), not a library collection type.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyRemoteSearchRequest {
    pub item_id: String,
    pub item_type: String,
    pub name: String,
    pub production_year: Option<u32>,
}

/// Applies one raw `RemoteSearchResult` returned by [`EmbyRemoteSearchRequest`].
/// The result is intentionally `serde_json::Value`: Emby accepts the provider
/// object back verbatim, including fields this client does not understand.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyApplyRemoteSearchRequest {
    pub item_id: String,
    pub result: serde_json::Value,
    pub replace_all_images: bool,
}

/// One selectable library filter value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbyFilterOption {
    pub id: String,
    pub name: String,
}

/// Filter values of one library scope (`emby_library_filters`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyLibraryFilters {
    pub genres: Vec<EmbyFilterOption>,
    pub tags: Vec<EmbyFilterOption>,
    pub years: Vec<EmbyFilterOption>,
    pub official_ratings: Vec<EmbyFilterOption>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmbyLibraryFiltersRequest {
    pub parent_id: Option<String>,
    /// Comma-separated Emby item types, e.g. `Movie` or `Movie,Series`.
    pub include_item_types: Option<String>,
}

// ---------------------------------------------------------------------------
// Raw Emby JSON (PascalCase). Keep field names aligned with the API.
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawItem {
    pub id: Option<String>,
    pub name: Option<String>,
    #[serde(rename = "Type")]
    pub item_type: Option<String>,
    pub media_type: Option<String>,
    pub production_year: Option<i32>,
    #[serde(deserialize_with = "lenient")]
    pub date_created: Option<String>,
    pub run_time_ticks: Option<i64>,
    pub image_tags: Option<HashMap<String, String>>,
    pub backdrop_image_tags: Option<Vec<String>>,
    pub parent_backdrop_item_id: Option<String>,
    pub parent_backdrop_image_tags: Option<Vec<String>>,
    pub primary_image_aspect_ratio: Option<f64>,
    pub user_data: Option<RawUserData>,
    pub series_id: Option<String>,
    pub series_name: Option<String>,
    pub index_number: Option<i32>,
    pub parent_index_number: Option<i32>,
    pub overview: Option<String>,
    pub genres: Option<Vec<String>>,
    pub collection_type: Option<String>,
    // Detail fields. Each one is parsed leniently: an unexpected shape in one
    // of them must not make the whole item (and the detail page) fail.
    #[serde(deserialize_with = "lenient_list")]
    pub people: Option<Vec<RawPerson>>,
    #[serde(deserialize_with = "lenient_list")]
    pub studios: Option<Vec<RawStudio>>,
    #[serde(deserialize_with = "lenient")]
    pub official_rating: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub community_rating: Option<f64>,
    #[serde(deserialize_with = "lenient_list")]
    pub taglines: Option<Vec<String>>,
    #[serde(deserialize_with = "lenient")]
    pub premiere_date: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub end_date: Option<String>,
    #[serde(deserialize_with = "lenient")]
    pub status: Option<String>,
    #[serde(deserialize_with = "lenient_list")]
    pub media_streams: Option<Vec<RawMediaStream>>,
    #[serde(deserialize_with = "lenient_list")]
    pub media_sources: Option<Vec<RawMediaSource>>,
    #[serde(deserialize_with = "lenient_list")]
    pub chapters: Option<Vec<RawChapter>>,
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawChapter {
    pub start_position_ticks: Option<i64>,
    pub name: Option<String>,
    pub marker_type: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawPerson {
    /// A string in Emby; kept as JSON so a numeric id is accepted too.
    pub id: Option<serde_json::Value>,
    pub name: Option<String>,
    pub role: Option<String>,
    #[serde(rename = "Type")]
    pub person_type: Option<String>,
    pub primary_image_tag: Option<String>,
    /// Filled with the item response, like the item's own image URLs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawStudio {
    pub name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawMediaStream {
    #[serde(rename = "Type")]
    pub stream_type: Option<String>,
    pub index: Option<i32>,
    pub codec: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub display_title: Option<String>,
    pub display_language: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub channels: Option<i32>,
    pub is_default: Option<bool>,
    pub is_forced: Option<bool>,
    pub is_external: Option<bool>,
    pub is_text_subtitle_stream: Option<bool>,
    pub is_external_url: Option<bool>,
    pub delivery_method: Option<String>,
    pub delivery_url: Option<String>,
    pub format: Option<String>,
}

/// Deserializes an optional field and falls back to `None` when its JSON has
/// an unexpected type (servers differ in such details).
fn lenient<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// Like [`lenient`] for arrays, per entry: an entry with an unexpected shape
/// is skipped instead of dropping the whole list.
fn lenient_list<'de, D, T>(deserializer: D) -> Result<Option<Vec<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    match value {
        serde_json::Value::Array(entries) => Ok(Some(
            entries
                .into_iter()
                .filter_map(|entry| serde_json::from_value(entry).ok())
                .collect(),
        )),
        _ => Ok(None),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawUserData {
    pub playback_position_ticks: Option<i64>,
    pub played: Option<bool>,
    /// Emby serializes the favorite flag as `IsFavorite` (UserItemDataDto).
    pub is_favorite: Option<bool>,
    pub unplayed_item_count: Option<i32>,
    /// ISO 8601 timestamp, used to discard stale queued stopped reports.
    pub last_played_date: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawItemsResponse {
    pub items: Option<Vec<RawItem>>,
    pub total_record_count: Option<u32>,
    pub start_index: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawAuthResponse {
    pub access_token: Option<String>,
    pub server_name: Option<String>,
    pub user: Option<RawAuthUser>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawAuthUser {
    pub id: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawPublicSystemInfo {
    pub server_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawPlaybackInfo {
    pub play_session_id: Option<String>,
    pub media_sources: Option<Vec<RawMediaSource>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct RawMediaSource {
    pub id: Option<String>,
    pub direct_stream_url: Option<String>,
    pub play_session_id: Option<String>,
    pub supports_direct_play: Option<bool>,
    pub supports_direct_stream: Option<bool>,
    pub supports_transcoding: Option<bool>,
    pub transcoding_url: Option<String>,
    pub protocol: Option<String>,
    pub is_remote: Option<bool>,
    pub default_audio_stream_index: Option<i32>,
    pub default_subtitle_stream_index: Option<i32>,
    pub run_time_ticks: Option<i64>,
    pub container: Option<String>,
    /// Used as the `Tag` query value of the direct stream URL.
    pub etag: Option<String>,
    #[serde(deserialize_with = "lenient_list")]
    pub media_streams: Option<Vec<RawMediaStream>>,
    #[serde(deserialize_with = "lenient_list")]
    pub chapters: Option<Vec<RawChapter>>,
}

impl From<RawUserData> for EmbyUserData {
    fn from(raw: RawUserData) -> Self {
        Self {
            playback_position_ticks: raw.playback_position_ticks,
            played: raw.played.unwrap_or(false),
            // Older servers and partial payloads omit IsFavorite; treat it as
            // not favorited instead of failing the whole item.
            favorite: raw.is_favorite.unwrap_or(false),
            unplayed_item_count: raw.unplayed_item_count,
            last_played_date: trim_optional(raw.last_played_date),
        }
    }
}

impl RawItem {
    pub(crate) fn into_item(self) -> EmbyItem {
        EmbyItem {
            id: self.id.unwrap_or_default(),
            name: self.name.unwrap_or_default(),
            r#type: self.item_type.unwrap_or_default(),
            media_type: self.media_type,
            production_year: self.production_year,
            date_created: trim_optional(self.date_created),
            run_time_ticks: self.run_time_ticks,
            image_tags: self.image_tags.unwrap_or_default(),
            backdrop_image_tags: self.backdrop_image_tags.unwrap_or_default(),
            parent_backdrop_item_id: self.parent_backdrop_item_id,
            parent_backdrop_image_tags: self.parent_backdrop_image_tags.unwrap_or_default(),
            primary_image_aspect_ratio: self.primary_image_aspect_ratio,
            // Filled by the app layer once per response (see `emby::with_image_urls`).
            poster_url: None,
            thumb_url: None,
            backdrop_url: None,
            parent_backdrop_url: None,
            user_data: self.user_data.unwrap_or_default().into(),
            series_id: self.series_id,
            series_name: self.series_name,
            index_number: self.index_number,
            parent_index_number: self.parent_index_number,
            overview: trim_optional(self.overview),
            genres: self.genres.unwrap_or_default(),
            people: self
                .people
                .unwrap_or_default()
                .into_iter()
                .filter_map(RawPerson::into_person)
                .collect(),
            studios: unique_studio_names(self.studios.unwrap_or_default()),
            official_rating: trim_optional(self.official_rating),
            community_rating: self
                .community_rating
                .filter(|rating| rating.is_finite() && *rating > 0.0),
            tagline: self
                .taglines
                .unwrap_or_default()
                .into_iter()
                .find_map(|line| trim_optional(Some(line))),
            premiere_date: trim_optional(self.premiere_date),
            end_date: trim_optional(self.end_date),
            status: trim_optional(self.status),
            media_streams: pick_media_streams(self.media_streams, self.media_sources),
            chapters: chapters_from_raw(self.chapters),
        }
    }

    pub(crate) fn into_view(self) -> EmbyView {
        EmbyView {
            id: self.id.unwrap_or_default(),
            name: self.name.unwrap_or_default(),
            collection_type: trim_optional(self.collection_type),
        }
    }
}

impl RawPerson {
    fn into_person(self) -> Option<EmbyPerson> {
        let name = trim_optional(self.name)?;
        let id = match self.id {
            Some(serde_json::Value::String(id)) => trim_optional(Some(id)),
            Some(serde_json::Value::Number(id)) => Some(id.to_string()),
            _ => None,
        };
        Some(EmbyPerson {
            id,
            name,
            role: trim_optional(self.role),
            kind: trim_optional(self.person_type),
            primary_image_tag: trim_optional(self.primary_image_tag),
            image_url: None,
        })
    }
}

impl RawMediaStream {
    /// Only video, audio and subtitle streams; embedded cover art and data
    /// streams are dropped.
    fn into_stream(self) -> Option<EmbyMediaStream> {
        let kind = trim_optional(self.stream_type)?;
        if !matches!(kind.as_str(), "Video" | "Audio" | "Subtitle") {
            return None;
        }
        Some(EmbyMediaStream {
            kind,
            index: self.index,
            codec: trim_optional(self.codec),
            language: trim_optional(self.language),
            title: trim_optional(self.title),
            display_title: trim_optional(self.display_title),
            width: self.width,
            height: self.height,
            channels: self.channels,
            is_default: self.is_default.unwrap_or(false),
            is_forced: self.is_forced.unwrap_or(false),
            is_external: self.is_external.unwrap_or(false),
        })
    }
}

/// Top-level `MediaStreams` when the server sends them, otherwise those of
/// the first media source that has any.
fn pick_media_streams(
    top_level: Option<Vec<RawMediaStream>>,
    sources: Option<Vec<RawMediaSource>>,
) -> Vec<EmbyMediaStream> {
    let streams = match top_level {
        Some(streams) if !streams.is_empty() => streams,
        _ => sources
            .unwrap_or_default()
            .into_iter()
            .find_map(|source| source.media_streams.filter(|streams| !streams.is_empty()))
            .unwrap_or_default(),
    };
    streams
        .into_iter()
        .filter_map(RawMediaStream::into_stream)
        .collect()
}

pub(crate) fn chapters_from_raw(chapters: Option<Vec<RawChapter>>) -> Vec<EmbyChapter> {
    chapters
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .filter_map(|(index, chapter)| RawChapter::into_chapter(chapter, index))
        .collect()
}

impl RawChapter {
    fn into_chapter(self, index: usize) -> Option<EmbyChapter> {
        let ticks = self.start_position_ticks.filter(|ticks| *ticks >= 0)?;
        let name = trim_optional(self.name).unwrap_or_else(|| format!("第 {} 章", index + 1));
        Some(EmbyChapter {
            start_seconds: ticks as f64 / 10_000_000.0,
            name,
            marker_type: trim_optional(self.marker_type),
        })
    }
}

fn unique_studio_names(studios: Vec<RawStudio>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for name in studios
        .into_iter()
        .filter_map(|studio| trim_optional(studio.name))
    {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

impl RawItemsResponse {
    pub(crate) fn into_page(self) -> EmbyItemsPage {
        EmbyItemsPage {
            items: self
                .items
                .unwrap_or_default()
                .into_iter()
                .map(RawItem::into_item)
                .collect(),
            total_record_count: self.total_record_count.unwrap_or(0),
            start_index: self.start_index.unwrap_or(0),
        }
    }
}

/// Picks the media source to play.
///
/// Only sources Emby marks as directly playable (`SupportsDirectPlay` or
/// `SupportsDirectStream`) are eligible; a source with neither must not be
/// turned into a static stream URL. Preference follows Emby web: a non-remote
/// direct-play source, then direct stream, then a remote direct-play source.
///
/// `None` means every source needs transcoding, which this client does not do.
pub(crate) fn pick_playback_source(info: &RawPlaybackInfo) -> Option<&RawMediaSource> {
    let sources = info.media_sources.as_deref().unwrap_or_default();
    sources
        .iter()
        .find(|source| supports_direct_play(source) && !source.is_remote.unwrap_or(false))
        .or_else(|| {
            sources
                .iter()
                .find(|source| supports_direct_stream(source))
        })
        .or_else(|| sources.iter().find(|source| supports_direct_play(source)))
}

pub(crate) fn supports_direct_play(source: &RawMediaSource) -> bool {
    source.supports_direct_play == Some(true)
}

pub(crate) fn supports_direct_stream(source: &RawMediaSource) -> bool {
    source.supports_direct_stream == Some(true)
}

/// `PlayMethod` reported for the chosen source: Emby web reports DirectPlay
/// when the source supports direct play, otherwise DirectStream.
pub(crate) fn play_method(source: &RawMediaSource) -> &'static str {
    if supports_direct_play(source) {
        "DirectPlay"
    } else {
        "DirectStream"
    }
}

/// Maps one filter endpoint response (`/Genres`, `/Tags`, `/Years`,
/// `/OfficialRatings`) to options. Emby returns `{ Items: [{ Id, Name }] }`;
/// a bare array, plain strings and name-only entries are accepted too (official
/// ratings often carry only `Name`).
pub(crate) fn parse_filter_options(value: &serde_json::Value) -> Vec<EmbyFilterOption> {
    let items = match value {
        serde_json::Value::Array(items) => items.as_slice(),
        _ => value
            .get("Items")
            .and_then(serde_json::Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default(),
    };
    items.iter().filter_map(filter_option).collect()
}

fn filter_option(item: &serde_json::Value) -> Option<EmbyFilterOption> {
    let (id, name) = match item {
        serde_json::Value::String(name) => (None, trim_optional(Some(name.clone()))),
        serde_json::Value::Object(fields) => (
            filter_field(fields.get("Id")),
            filter_field(fields.get("Name")),
        ),
        _ => return None,
    };
    let name = name.or_else(|| id.clone())?;
    Some(EmbyFilterOption {
        id: id.unwrap_or_else(|| name.clone()),
        name,
    })
}

fn filter_field(value: Option<&serde_json::Value>) -> Option<String> {
    match value? {
        serde_json::Value::String(text) => trim_optional(Some(text.clone())),
        serde_json::Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

pub(crate) fn non_empty(value: Option<&str>) -> bool {
    value.map(|value| !value.trim().is_empty()).unwrap_or(false)
}

fn trim_optional(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(id: &str, direct_play: bool, direct_stream: bool, remote: bool) -> RawMediaSource {
        RawMediaSource {
            id: Some(id.to_string()),
            direct_stream_url: Some(format!("/Videos/{id}/stream")),
            supports_direct_play: Some(direct_play),
            supports_direct_stream: Some(direct_stream),
            is_remote: Some(remote),
            ..Default::default()
        }
    }

    fn pick(sources: Vec<RawMediaSource>) -> Option<String> {
        let info = RawPlaybackInfo {
            media_sources: Some(sources),
            ..Default::default()
        };
        pick_playback_source(&info).and_then(|source| source.id.clone())
    }

    #[test]
    fn only_directly_playable_sources_are_picked() {
        // A source with neither flag is not playable, even with a URL and Id.
        let unplayable = source("transcode", false, false, false);
        assert_eq!(pick(vec![unplayable]), None);
    }

    #[test]
    fn prefers_non_remote_direct_play_then_direct_stream() {
        let remote_play = source("remote-play", true, false, true);
        let local_play = source("local-play", true, true, false);
        let stream = source("stream", false, true, false);
        assert_eq!(
            pick(vec![
                source("remote-play", true, false, true),
                local_play
            ]),
            Some("local-play".to_string())
        );
        // Direct stream is preferred over a remote direct-play source.
        assert_eq!(
            pick(vec![remote_play, stream]),
            Some("stream".to_string())
        );
    }

    #[test]
    fn play_method_follows_supports_direct_play() {
        assert_eq!(
            play_method(&source("play", true, true, false)),
            "DirectPlay"
        );
        assert_eq!(
            play_method(&source("stream", false, true, false)),
            "DirectStream"
        );
    }

    #[test]
    fn parses_filter_options_from_query_result_and_name_only_items() {
        let value = serde_json::json!({
            "Items": [
                { "Id": "12", "Name": "Drama" },
                { "Name": "PG-13" },
                { "Id": 2024 },
                "Comedy",
                { "Name": "  " }
            ],
            "TotalRecordCount": 5
        });
        assert_eq!(
            parse_filter_options(&value),
            vec![
                EmbyFilterOption {
                    id: "12".to_string(),
                    name: "Drama".to_string()
                },
                EmbyFilterOption {
                    id: "PG-13".to_string(),
                    name: "PG-13".to_string()
                },
                EmbyFilterOption {
                    id: "2024".to_string(),
                    name: "2024".to_string()
                },
                EmbyFilterOption {
                    id: "Comedy".to_string(),
                    name: "Comedy".to_string()
                },
            ]
        );
    }

    #[test]
    fn parses_filter_options_from_bare_array() {
        let value = serde_json::json!([{ "Id": "1", "Name": "Action" }]);
        assert_eq!(parse_filter_options(&value).len(), 1);
    }
}
