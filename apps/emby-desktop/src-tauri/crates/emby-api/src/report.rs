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

    /// `EventName` in the body. `start` omits it, matching the Emby clients.
    pub fn event_name(self) -> Option<&'static str> {
        match self {
            Self::Start => None,
            Self::Progress | Self::Seek => Some("TimeUpdate"),
            Self::Pause => Some("Pause"),
            Self::Unpause => Some("Unpause"),
            Self::Stop | Self::Ended => Some("Stop"),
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
            // Direct play/stream only: the URL resolved by `playback_target` is
            // always a direct stream URL.
            play_method: "DirectStream",
            event_name: event.event_name(),
        }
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
            ("stop", &["Sessions", "Playing", "Stopped"][..], Some("Stop")),
            ("ended", &["Sessions", "Playing", "Stopped"][..], Some("Stop")),
        ];
        for (raw, segments, event_name) in cases {
            let event = ReportEvent::parse(raw).unwrap();
            assert_eq!(event.segments(), segments, "endpoint for {raw}");
            assert_eq!(event.event_name(), event_name, "EventName for {raw}");
        }
    }
}
