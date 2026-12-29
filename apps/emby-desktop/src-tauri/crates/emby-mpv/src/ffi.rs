//! Raw libmpv C API mirror.
//!
//! Every declaration in this file was transcribed from `mpv/client.h`
//! (`MPV_CLIENT_API_VERSION == MPV_MAKE_VERSION(2, 6)`, i.e. `(2 << 16) | 6`).
//! Do not add/changing declarations "from memory": re-check the header first.
//!
//! The libmpv ABI is documented as stable for a major API version, so we bind
//! dynamically and check `mpv_client_api_version() >> 16 == 2` at load time.

use core::ffi::{c_char, c_int, c_ulong, c_void};

/// Opaque `mpv_handle *`.
pub type MpvHandle = c_void;

/// `mpv_format` (C enum passed as `int`).
pub type MpvFormat = c_int;
/// `mpv_event_id` (C enum passed as `int`).
pub type MpvEventId = c_int;

// ---- enum mpv_format (client.h:630) -------------------------------------------------
pub const MPV_FORMAT_NONE: MpvFormat = 0;
pub const MPV_FORMAT_STRING: MpvFormat = 1;
pub const MPV_FORMAT_OSD_STRING: MpvFormat = 2;
pub const MPV_FORMAT_FLAG: MpvFormat = 3;
pub const MPV_FORMAT_INT64: MpvFormat = 4;
pub const MPV_FORMAT_DOUBLE: MpvFormat = 5;
pub const MPV_FORMAT_NODE: MpvFormat = 6;
pub const MPV_FORMAT_NODE_ARRAY: MpvFormat = 7;
pub const MPV_FORMAT_NODE_MAP: MpvFormat = 8;
pub const MPV_FORMAT_BYTE_ARRAY: MpvFormat = 9;

// ---- enum mpv_event_id (client.h:1246) ---------------------------------------------
pub const MPV_EVENT_NONE: MpvEventId = 0;
pub const MPV_EVENT_SHUTDOWN: MpvEventId = 1;
pub const MPV_EVENT_GET_PROPERTY_REPLY: MpvEventId = 3;
pub const MPV_EVENT_SET_PROPERTY_REPLY: MpvEventId = 4;
pub const MPV_EVENT_COMMAND_REPLY: MpvEventId = 5;
pub const MPV_EVENT_START_FILE: MpvEventId = 6;
pub const MPV_EVENT_END_FILE: MpvEventId = 7;
pub const MPV_EVENT_FILE_LOADED: MpvEventId = 8;
pub const MPV_EVENT_CLIENT_MESSAGE: MpvEventId = 16;
pub const MPV_EVENT_VIDEO_RECONFIG: MpvEventId = 17;
pub const MPV_EVENT_AUDIO_RECONFIG: MpvEventId = 18;
pub const MPV_EVENT_SEEK: MpvEventId = 20;
pub const MPV_EVENT_PLAYBACK_RESTART: MpvEventId = 21;
pub const MPV_EVENT_PROPERTY_CHANGE: MpvEventId = 22;
pub const MPV_EVENT_QUEUE_OVERFLOW: MpvEventId = 24;
pub const MPV_EVENT_HOOK: MpvEventId = 25;

// ---- enum mpv_end_file_reason (client.h:1465) --------------------------------------
pub const MPV_END_FILE_REASON_EOF: c_int = 0;
pub const MPV_END_FILE_REASON_STOP: c_int = 2;
pub const MPV_END_FILE_REASON_QUIT: c_int = 3;
pub const MPV_END_FILE_REASON_ERROR: c_int = 4;
pub const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

/// Major API version this crate is written against (`(2 << 16) | 6`).
pub const EXPECTED_API_MAJOR: u32 = 2;

/// `MPV_CLIENT_API_VERSION` the header we transcribed from declares.
pub const EXPECTED_CLIENT_API_VERSION: u64 = (2 << 16) | 6;

// ---- mpv_command_ret result (libmpv client API 2.x) -------------------------------

#[repr(C)]
pub struct MpvNode {
    pub u: MpvNodeValue,
    pub format: MpvFormat,
}

#[repr(C)]
pub union MpvNodeValue {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double_: f64,
    pub list: *mut MpvNodeList,
    pub ba: *mut c_void,
}

#[repr(C)]
pub struct MpvNodeList {
    pub num: c_int,
    pub values: *mut MpvNode,
    pub keys: *mut *mut c_char,
}

// ---- repr(C) event structs (client.h:1382, 1508, 1585) -----------------------------

/// `mpv_event_property`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct MpvEventProperty {
    pub name: *const c_char,
    pub format: MpvFormat,
    pub data: *mut c_void,
}

/// `mpv_event_start_file` (since client API 1.108).
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct MpvEventStartFile {
    pub playlist_entry_id: i64,
}

/// `mpv_event_end_file`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct MpvEventEndFile {
    pub reason: c_int,
    pub error: c_int,
    pub playlist_entry_id: i64,
    pub playlist_insert_id: i64,
    pub playlist_insert_num_entries: c_int,
}

/// `mpv_event`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct MpvEvent {
    pub event_id: MpvEventId,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

// ---- function pointer types (client.h signatures) ----------------------------------

pub type MpvCreateFn = unsafe extern "C" fn() -> *mut MpvHandle;
pub type MpvInitializeFn = unsafe extern "C" fn(ctx: *mut MpvHandle) -> c_int;
pub type MpvSetOptionStringFn =
    unsafe extern "C" fn(ctx: *mut MpvHandle, name: *const c_char, data: *const c_char) -> c_int;
pub type MpvSetPropertyStringFn =
    unsafe extern "C" fn(ctx: *mut MpvHandle, name: *const c_char, data: *const c_char) -> c_int;
pub type MpvGetPropertyStringFn =
    unsafe extern "C" fn(ctx: *mut MpvHandle, name: *const c_char) -> *mut c_char;
pub type MpvFreeFn = unsafe extern "C" fn(data: *mut c_void);
pub type MpvCommandRetFn = unsafe extern "C" fn(
    ctx: *mut MpvHandle, args: *const *const c_char, result: *mut MpvNode,
) -> c_int;
pub type MpvFreeNodeContentsFn = unsafe extern "C" fn(node: *mut MpvNode);
pub type MpvUnobservePropertyFn = unsafe extern "C" fn(ctx: *mut MpvHandle, userdata: u64) -> c_int;
pub type MpvObservePropertyFn =
    unsafe extern "C" fn(ctx: *mut MpvHandle, reply_userdata: u64, name: *const c_char, format: MpvFormat) -> c_int;
pub type MpvWaitEventFn = unsafe extern "C" fn(ctx: *mut MpvHandle, timeout: f64) -> *mut MpvEvent;
pub type MpvTerminateDestroyFn = unsafe extern "C" fn(ctx: *mut MpvHandle);
pub type MpvErrorStringFn = unsafe extern "C" fn(error: c_int) -> *const c_char;
pub type MpvClientApiVersionFn = unsafe extern "C" fn() -> c_ulong;

/// The subset of libmpv symbols this player needs.
///
/// `mpv_render_context_*` is deliberately absent: we embed with `--wid` and let
/// libmpv own its D3D11 swapchain.
pub struct MpvApi {
    pub create: MpvCreateFn,
    pub initialize: MpvInitializeFn,
    pub set_option_string: MpvSetOptionStringFn,
    pub set_property_string: MpvSetPropertyStringFn,
    pub get_property_string: MpvGetPropertyStringFn,
    pub free: MpvFreeFn,
    pub command_ret: MpvCommandRetFn,
    pub free_node_contents: MpvFreeNodeContentsFn,
    pub observe_property: MpvObservePropertyFn,
    pub unobserve_property: MpvUnobservePropertyFn,
    pub wait_event: MpvWaitEventFn,
    pub terminate_destroy: MpvTerminateDestroyFn,
    pub error_string: MpvErrorStringFn,
    pub client_api_version: MpvClientApiVersionFn,
}
