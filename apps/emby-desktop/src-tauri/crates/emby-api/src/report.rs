//! Playback progress reporting: event -> endpoint/`EventName` mapping and the
//! JSON body sent to `/Sessions/Playing*`.

use serde::Serialize;

use crate::clean;
use crate::error::{ApiError, ApiResult};
use crate::model::EmbyReportRequest;
use crate::ticks::seconds_to_ticks;

/// Frontend playback event. The string values are part of the command contract
/// (`emby_report_playback`): `start|progress|pause|unpause|seek|stop|ended`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportEvent {
    Start,
    Progress,
    Pause,
    Unpause,
    Seek,
    Stop,
    Ended,
}

impl ReportEvent {
    pub fn parse(raw: &str) -> ApiResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "start" => Ok(Self::Start),
            "progress" => Ok(Self::Progress),
            "pause" => Ok(Self::Pause),
            "unpause" => Ok(Self::Unpause),
            "seek" => Ok(Self::Seek),
            "stop" => Ok(Self::Stop),
            "ended" => Ok(Self::Ended),
            other => Err(ApiError::invalid_input(format!(
                "未知的播放上报事件：{other}（支持 start/progress/pause/unpause/seek/stop/ended）"
            ))),
        }
    }

    /// Path segments of the Emby endpoint for this event.
    pub fn segments(self) -> &'static [&'static str] {
        match self {
            Self::Start => &["Sessions", "Playing"],
            Self::Progress | Self::Pause | Self::Unpause | Self::Seek => {
                &["Sessions", "Playing", "Progress"]
            }
            Self::Stop | Self::Ended => &["Sessions", "Playing", "Stopped"],
        }
    }

    /// `EventName` in the body. `start` and the stopped events omit it: Emby
    /// web's `reportPlaybackStopped` sends no `EventName` either.
    pub fn event_name(self) -> Option<&'static str> {
        match self {
            Self::Start | Self::Stop | Self::Ended => None,
            Self::Progress | Self::Seek => Some("TimeUpdate"),
            Self::Pause => Some("Pause"),
            Self::Unpause => Some("Unpause"),
        }
    }

    /// Pause/Unpause are authoritative about the paused flag; other events use
    /// the flag reported by the player.
    pub(crate) fn is_paused(self, requested: bool) -> bool {
        match self {
            Self::Pause => true,
            Self::Unpause => false,
            _ => requested,
        }
    }
}

/// Body for `POST /Sessions/Playing`, `/Sessions/Playing/Progress` and
/// `/Sessions/Playing/Stopped`. Field names are the Emby (PascalCase) ones.
#[derive(Debug, Serialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct ReportBody {
    item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    play_session_id: Option<String>,
    position_ticks: i64,
    is_paused: bool,
    is_muted: bool,
    can_seek: bool,
    play_method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    event_name: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_stream_index: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtitle_stream_index: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    playback_rate: Option<f64>,
}

impl ReportBody {
    pub(crate) fn new(req: &EmbyReportRequest, event: ReportEvent) -> Self {
        Self {
            item_id: req.item_id.trim().to_string(),
            media_source_id: clean(req.media_source_id.as_deref()),
            play_session_id: clean(req.play_session_id.as_deref()),
            position_ticks: seconds_to_ticks(req.position_seconds),
            is_paused: event.is_paused(req.paused),
            is_muted: req.muted,
            can_seek: true,
            play_method: play_method(req.play_method.as_deref()),
            event_name: event.event_name(),
            audio_stream_index: req.audio_stream_index,
            subtitle_stream_index: req.subtitle_stream_index,
            playback_rate: req
                .playback_rate
                .filter(|rate| rate.is_finite() && *rate > 0.0),
        }
    }
}

/// `PlayMethod` reported for the target: the frontend resolves it from the
/// chosen media source. A missing or unknown value keeps the historical
/// `DirectStream` default.
fn play_method(value: Option<&str>) -> &'static str {
    match value.map(str::trim) {
        Some(value) if value.eq_ignore_ascii_case("DirectPlay") => "DirectPlay",
        Some(value) if value.eq_ignore_ascii_case("Transcode") => "Transcode",
        _ => "DirectStream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_events_to_endpoints_and_event_names() {
        let cases = [
            ("start", &["Sessions", "Playing"][..], None),
            (
                "progress",
                &["Sessions", "Playing", "Progress"][..],
                Some("TimeUpdate"),
            ),
            ("pause", &["Sessions", "Playing", "Progress"][..], Some("Pause")),
            (
                "unpause",
                &["Sessions", "Playing", "Progress"][..],
                Some("Unpause"),
            ),
            (
                "seek",
                &["Sessions", "Playing", "Progress"][..],
                Some("TimeUpdate"),
            ),
            ("stop", &["Sessions", "Playing", "Stopped"][..], None),
            ("ended", &["Sessions", "Playing", "Stopped"][..], None),
        ];
        for (raw, segments, event_name) in cases {
            let event = ReportEvent::parse(raw).unwrap();
            assert_eq!(event.segments(), segments, "endpoint for {raw}");
            assert_eq!(event.event_name(), event_name, "EventName for {raw}");
        }
    }

    fn request(event: &str) -> EmbyReportRequest {
        EmbyReportRequest {
            item_id: "item".to_string(),
            media_source_id: Some("source".to_string()),
            play_session_id: Some("session".to_string()),
            position_seconds: 12.345,
            paused: false,
            muted: true,
            event: event.to_string(),
            play_method: Some("DirectPlay".to_string()),
            audio_stream_index: Some(1),
            subtitle_stream_index: Some(-1),
            playback_rate: Some(1.5),
        }
    }

    #[test]
    fn body_uses_request_play_method_and_optional_fields() {
        let req = request("progress");
        let event = ReportEvent::parse(&req.event).unwrap();
        let body = serde_json::to_value(ReportBody::new(&req, event)).unwrap();
        assert_eq!(body["PlayMethod"], "DirectPlay");
        assert_eq!(body["EventName"], "TimeUpdate");
        // Exact seconds are converted to ticks here, not rounded beforehand.
        assert_eq!(body["PositionTicks"], 123_450_000);
        assert_eq!(body["AudioStreamIndex"], 1);
        assert_eq!(body["SubtitleStreamIndex"], -1);
        assert_eq!(body["PlaybackRate"].as_f64(), Some(1.5));
    }

    #[test]
    fn stopped_body_omits_event_name_and_unset_fields() {
        let mut req = request("ended");
        req.play_method = Some("DirectStream".to_string());
        req.audio_stream_index = None;
        req.subtitle_stream_index = None;
        req.playback_rate = None;
        let body = serde_json::to_value(ReportBody::new(&req, ReportEvent::Ended)).unwrap();
        assert!(body.get("EventName").is_none());
        assert!(body.get("AudioStreamIndex").is_none());
        assert!(body.get("SubtitleStreamIndex").is_none());
        assert!(body.get("PlaybackRate").is_none());
        assert_eq!(body["PlayMethod"], "DirectStream");
    }
}
