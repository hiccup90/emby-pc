import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { EMBY_SESSION_EVENT } from "./contract";
import type {
  EmbyApplyRemoteSearchRequest,
  EmbyLibraryFilters,
  EmbyLibraryFiltersRequest,
  EmbyItem,
  EmbyItemsPage,
  EmbyItemsRequest,
  EmbyPersonItemsRequest,
  EmbyPlaybackTarget,
  EmbyPlayMethod,
  EmbyRemoteSearchRequest,
  EmbyRemoteSearchResult,
  EmbyResumeRequest,
  EmbySession,
  EmbySessionBoot,
  EmbySessionReason,
  EmbySessionEvent,
  EmbySetFavoriteRequest,
  EmbySetPlayedRequest,
  EmbyView,
} from "./contract";
import { replayPendingPlaybackReports } from "./playback";

export type {
  EmbyApplyRemoteSearchRequest,
  EmbyFilterOption,
  EmbyLibraryFilters,
  EmbyLibraryFiltersRequest,
  EmbyItemsRequest,
  EmbyPersonItemsRequest,
  EmbyRemoteSearchRequest,
  EmbyRemoteSearchResult,
  EmbySetFavoriteRequest,
  EmbySetPlayedRequest,
} from "./contract";

export type EmbyPlaybackEvent =
  | "start"
  | "progress"
  | "pause"
  | "unpause"
  | "seek"
  | "stop"
  | "ended";

export interface EmbyCredentials {
  server: string;
  username: string;
  password: string;
}

interface EmbyImageRequest {
  itemId: string;
  imageType?: string;
  maxWidth?: number;
  tag?: string;
}

interface EmbyPlaybackReportRequest {
  itemId: string;
  mediaSourceId?: string;
  playSessionId?: string;
  positionSeconds: number;
  paused: boolean;
  muted: boolean;
  event: EmbyPlaybackEvent;
  playMethod?: EmbyPlayMethod;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  playbackRate?: number;
}

type TauriAwareWindow = Window & { __TAURI_INTERNALS__?: unknown };

export function hasTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as TauriAwareWindow).__TAURI_INTERNALS__);
}

function requireDesktop(): void {
  if (!hasTauriRuntime()) {
    throw new Error("需要 Tauri 桌面环境才能连接 Emby。");
  }
}

/** The Rust client owns the real request deadline (`emby-api` DEFAULT_TIMEOUT,
 * 15s) and classifies its error. This watchdog only covers an IPC call that
 * never resolves at all, so it stays clearly slower; it also wraps local calls
 * such as reading the settings, which is why it says nothing about the network. */
const IPC_WATCHDOG_MS = 25_000;

/** Reject `promise` with a readable error when the backend never answers. */
export function withTimeout<T>(promise: Promise<T>, timeoutMs = IPC_WATCHDOG_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`请求超时：${Math.round(timeoutMs / 1000)} 秒内没有收到桌面后端响应，请稍后重试。`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

function rawEmbyErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const value = (error as { message?: unknown }).message;
    if (typeof value === "string") return value;
  }
  return "";
}

/**
 * Text for every machine-readable reason the backend can send. `null` means
 * "no better wording than the backend own message": the class is known but the
 * detail lives in the message (a 404, a plain 5xx, an invalid request).
 */
const REASON_TEXT: Record<EmbySessionReason, string | null> = {
  none: null,
  token_rejected: "登录已失效，请重新登录。",
  not_found: null,
  invalid_credentials: "用户名或密码不正确。",
  unreachable: "无法连接 Emby 服务器，请检查地址、端口与网络。",
  storage_error: "无法读写本地登录信息，请检查磁盘权限。",
  invalid_request: null,
  server_error: null,
};

/** True for the reasons the backend can send (the table above is the list). */
export function isSessionReason(value: unknown): value is EmbySessionReason {
  return typeof value === "string" && value in REASON_TEXT;
}

/** Machine-readable reason of a rejected `emby_*` call, when it carries one. */
export function embyErrorReason(error: unknown): EmbySessionReason | null {
  if (typeof error !== "object" || error === null) return null;
  const value = (error as { reason?: unknown }).reason;
  return isSessionReason(value) ? value : null;
}

/**
 * One short line for a rejected `emby_*` call.
 *
 * The backend classifies every failure (ApiErrorKind -> EmbyCommandError.reason),
 * so this maps that reason and only falls back to the message text: the UI never
 * re-parses HTTP status codes or English wording. Errors raised before IPC (no
 * Tauri runtime, local guards) carry no reason and keep their own message.
 */
export function describeEmbyError(error: unknown, fallback: string): string {
  const message = rawEmbyErrorMessage(error).trim();
  const reason = embyErrorReason(error);
  if (reason) return REASON_TEXT[reason] ?? message ?? fallback;

  // Everything else is either a Chinese sentence from `emby-api` or an HTTP
  // status text that still carries the (redacted) request URL; the UI splits
  // the URL off for its folded "详情" line (see `ErrorNotice`).
  return message || fallback;
}
async function invokeEmby<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  // The single desktop guard: every command goes through here, so no call site
  // has to remember it (the 19 `requireDesktop()` calls this replaced drifted).
  requireDesktop();
  return invoke<T>(command, args);
}

export async function embyLogin(req: EmbyCredentials): Promise<EmbySession> {
  const session = await invokeEmby<EmbySession>("emby_login", { req });
  // Background: replaying queued stop reports must not delay the login result.
  void replayPendingPlaybackReports(session);
  return session;
}

export async function embyLogout(): Promise<EmbySessionBoot> {
  return invokeEmby<EmbySessionBoot>("emby_logout");
}

/** Single-flight startup restore; pass force=true only for a user retry. */
export async function embySessionBoot(force = false): Promise<EmbySessionBoot> {
  const boot = await invokeEmby<EmbySessionBoot>(
    "emby_session_boot",
    force ? { force: true } : undefined,
  );
  if (boot.status === "signedIn" && boot.session) {
    void replayPendingPlaybackReports(boot.session);
  }
  return boot;
}

/** Subscribe to the backend's signed-out event (running 401). */
export function onEmbySessionEvent(
  handler: (event: EmbySessionEvent) => void,
): Promise<() => void> {
  return listen<EmbySessionEvent>(EMBY_SESSION_EVENT, (event) => handler(event.payload));
}

export async function embyViews(): Promise<EmbyView[]> {
  return invokeEmby<EmbyView[]>("emby_views");
}

export async function embyItems(req: EmbyItemsRequest): Promise<EmbyItemsPage> {
  return invokeEmby<EmbyItemsPage>("emby_items", { req });
}

/** Filter dropdown values of one library scope. */
export async function embyLibraryFilters(
  req: EmbyLibraryFiltersRequest = {},
): Promise<EmbyLibraryFilters> {
  return invokeEmby<EmbyLibraryFilters>("emby_library_filters", { req });
}

export async function embyResume(req: EmbyResumeRequest = {}): Promise<EmbyItemsPage> {
  return invokeEmby<EmbyItemsPage>("emby_resume", { req });
}

export async function embyItem(id: string): Promise<EmbyItem> {
  return invokeEmby<EmbyItem>("emby_item", { id });
}

/** "More like this" for a movie or series. */
export async function embySimilar(id: string, limit?: number): Promise<EmbyItemsPage> {
  return invokeEmby<EmbyItemsPage>("emby_similar", { id, ...(limit ? { limit } : {}) });
}

/** Works featuring a person (actor/director). */
export async function embyPersonItems(req: EmbyPersonItemsRequest): Promise<EmbyItemsPage>;
export async function embyPersonItems(personId: string, limit?: number): Promise<EmbyItemsPage>;
export async function embyPersonItems(
  personIdOrRequest: string | EmbyPersonItemsRequest,
  limit?: number,
): Promise<EmbyItemsPage> {
  const request =
    typeof personIdOrRequest === "string"
      ? { personId: personIdOrRequest, ...(limit ? { limit } : {}) }
      : personIdOrRequest;
  return invokeEmby<EmbyItemsPage>("emby_person_items", {
    personId: request.personId,
    ...(request.limit ? { limit: request.limit } : {}),
  });
}

/** Marks an item watched or unwatched for the signed-in user. */
export async function embySetPlayed(req: EmbySetPlayedRequest): Promise<void>;
export async function embySetPlayed(itemId: string, played: boolean): Promise<void>;
export async function embySetPlayed(
  itemIdOrRequest: string | EmbySetPlayedRequest,
  played?: boolean,
): Promise<void> {
  const request =
    typeof itemIdOrRequest === "string"
      ? { itemId: itemIdOrRequest, played: played === true }
      : itemIdOrRequest;
  await invokeEmby<void>("emby_set_played", { id: request.itemId, played: request.played });
}

/** Adds or removes the signed-in user's favorite mark. */
export async function embySetFavorite(req: EmbySetFavoriteRequest): Promise<void>;
export async function embySetFavorite(itemId: string, favorite: boolean): Promise<void>;
export async function embySetFavorite(
  itemIdOrRequest: string | EmbySetFavoriteRequest,
  favorite?: boolean,
): Promise<void> {
  const request =
    typeof itemIdOrRequest === "string"
      ? { itemId: itemIdOrRequest, favorite: favorite === true }
      : itemIdOrRequest;
  await invokeEmby<void>("emby_set_favorite", {
    id: request.itemId,
    favorite: request.favorite,
  });
}

/** File paths Emby will delete together with the item. */
export async function embyDeleteInfo(id: string): Promise<string[]> {
  return invokeEmby<string[]>("emby_delete_info", { id });
}

/** Deletes items from the library and their files; caller confirms first. */
export async function embyDeleteItems(ids: string[]): Promise<void> {
  await invokeEmby<void>("emby_delete_items", { ids });
}

/** Identify: searches enabled metadata providers for one item. */
export async function embyRemoteSearch(
  req: EmbyRemoteSearchRequest,
): Promise<EmbyRemoteSearchResult[]> {
  return invokeEmby<EmbyRemoteSearchResult[]>("emby_remote_search", { req });
}

/** Identify: applies the selected provider result to the item. */
export async function embyApplyRemoteSearch(
  req: EmbyApplyRemoteSearchRequest,
): Promise<void> {
  await invokeEmby<void>("emby_apply_remote_search", { req });
}

/** Identify: server-side proxy URL for one provider result image. */
export async function embyRemoteSearchImage(
  imageUrl: string,
  provider?: string | null,
): Promise<string> {
  return invokeEmby<string>("emby_remote_search_image", {
    imageUrl,
    provider: provider ?? null,
  });
}

export async function embyPlaybackTarget(
  itemId: string,
  startSeconds?: number,
): Promise<EmbyPlaybackTarget> {
  // The backend already reads the current item before PlaybackInfo. Override
  // its fresh resume position only for an explicit restart or seek.
  return invokeEmby<EmbyPlaybackTarget>("emby_playback_target", {
    req: startSeconds === undefined ? { itemId } : { itemId, startSeconds },
  });
}

export async function embyReportPlayback(req: EmbyPlaybackReportRequest): Promise<void> {
  await invokeEmby<void>("emby_report_playback", { req });
}

export async function embyImageUrl(req: EmbyImageRequest): Promise<string> {
  return invokeEmby<string>("emby_image_url", { req });
}
