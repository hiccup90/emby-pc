import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createServer } from "vite";

// Exercise the real TypeScript modules and IPC boundary, without adding a
// transpiler or starting an HTTP server. Works with the project's Node 20.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { fetchEpisodeRun, clearEpisodeRunCache } = await vite.ssrLoadModule("/src/emby/episodes.ts");
const { PlaybackReports, finishPlayback, clearPlaybackReports, flushPlaybackOnClose } =
  await vite.ssrLoadModule("/src/emby/playback.ts");
const { playbackMeta, sessionItemScope } = await vite.ssrLoadModule("/src/emby/format.ts");
const { embyPlaybackTarget } = await vite.ssrLoadModule("/src/emby/client.ts");
const { readTrackPreference, writeTrackPreference, findTrackIndexByChoice } =
  await vite.ssrLoadModule("/src/player/trackPreference.ts");

const session = { serverUrl: "https://one.test", userId: "a" };
const storage = new Map();
globalThis.window = {
  localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
};
afterEach(() => {
  clearEpisodeRunCache();
  clearPlaybackReports();
  clearMocks();
  storage.clear();
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function page(ids, totalRecordCount = 0) {
  return { items: ids.map((id) => ({ id })), totalRecordCount };
}

test("detail and player share an ordered 1,003-episode run, including the in-flight load", async () => {
  const ids = Array.from({ length: 1003 }, (_, n) => String(n + 1));
  const offsets = [];
  mockIPC((cmd, { req }) => {
    assert.equal(cmd, "emby_items");
    assert.equal(req.parentId, "series");
    assert.equal(req.includeItemTypes, "Episode");
    assert.equal(req.sortBy, "ParentIndexNumber,IndexNumber");
    offsets.push(req.startIndex);
    return page(ids.slice(req.startIndex, req.startIndex + req.limit), ids.length);
  });
  const run = fetchEpisodeRun(session, "series");
  assert.equal(fetchEpisodeRun(session, "series"), run);
  assert.deepEqual((await run).map((item) => item.id), ids);
  assert.equal(fetchEpisodeRun(session, "series"), run);
  assert.deepEqual(offsets, [0, 500, 1000]);
});

test("clamped pages use raw offsets and stop on a repeated page even without a total", async () => {
  const offsets = [];
  mockIPC((_, { req }) => {
    offsets.push(req.startIndex);
    return req.startIndex === 0 ? page(["a", "b"]) : page(["b", "c"]);
  });
  assert.deepEqual(await fetchEpisodeRun(session, "s"), page(["a", "b", "c"]).items);
  assert.deepEqual(offsets, [0, 2, 4]);
});

test("later page errors are retryable and never cache a partial series", async () => {
  let calls = 0;
  mockIPC(() => {
    calls++;
    if (calls === 2) throw new Error("offline");
    return calls === 1 ? page(["a"], 2) : page(["a", "b"], 2);
  });
  await assert.rejects(fetchEpisodeRun(session, "s"), /offline/);
  assert.deepEqual(await fetchEpisodeRun(session, "s"), page(["a", "b"]).items);
  assert.equal(calls, 3);
});

test("logout or replacement invalidates an in-flight page before it can use the next login", async () => {
  const oldPage = deferred();
  let calls = 0;
  mockIPC(() => ++calls === 1 ? oldPage.promise : page(["new"], 1));
  const previous = fetchEpisodeRun(session, "s");
  clearEpisodeRunCache();
  const fresh = fetchEpisodeRun({ ...session }, "s");
  oldPage.resolve(page(["old"], 900));
  assert.deepEqual(await previous, []);
  assert.deepEqual(await fresh, page(["new"]).items);
  assert.equal(calls, 2);
});

test("a forced refresh supersedes a stale response and login identity isolates equal ids", async () => {
  const stale = deferred();
  let calls = 0;
  mockIPC(() => ++calls === 1 ? stale.promise : page([String(calls)], 1));
  const old = fetchEpisodeRun(session, "s");
  const refreshed = fetchEpisodeRun(session, "s", true);
  stale.resolve(page(["old"], 1));
  assert.deepEqual(await old, []);
  assert.equal(fetchEpisodeRun(session, "s"), refreshed);
  assert.deepEqual(await refreshed, page(["2"]).items);
  assert.deepEqual(await fetchEpisodeRun({ ...session }, "s"), page(["3"]).items);
});

test("ordinary playback requests fresh progress but explicit restart sends zero", async () => {
  const requests = [];
  mockIPC((cmd, { req }) => {
    assert.equal(cmd, "emby_playback_target");
    requests.push(req);
  });
  await embyPlaybackTarget("episode");
  await embyPlaybackTarget("episode", 0);
  assert.deepEqual(requests, [{ itemId: "episode" }, { itemId: "episode", startSeconds: 0 }]);
});

test("cached intro and track preferences belong to the server, user and item", () => {
  const item = { id: "1", type: "Movie", name: "film", chapters: [] };
  const markers = [
    { markerType: "IntroStart", startSeconds: 1 },
    { markerType: "IntroEnd", startSeconds: 55 },
  ];
  const scope = sessionItemScope(session, item.id);
  writeTrackPreference(scope, { subtitle: null });
  playbackMeta(item, markers, session);
  assert.deepEqual(playbackMeta(item, [], session).intro, { startSeconds: 1, endSeconds: 55 });
  assert.deepEqual(readTrackPreference(scope), { subtitle: null });
  for (const other of [{ ...session, userId: "b" }, { ...session, serverUrl: "https://two.test" }]) {
    assert.equal(playbackMeta(item, [], other).intro, undefined);
    assert.equal(readTrackPreference(sessionItemScope(other, item.id)), null);
  }
  assert.equal(readTrackPreference(sessionItemScope(session, "2")), null);
});

test("track restoration prefers the label and never guesses among ambiguous languages", () => {
  const tracks = [{ lang: "zh", title: "国语 · AAC" }, { lang: "zh", title: "粤语" }];
  assert.equal(findTrackIndexByChoice(tracks, { lang: "zh", title: "国语 AAC" }), 0);
  assert.equal(findTrackIndexByChoice(tracks, { lang: "zh", title: "unknown" }), -1);
});

const snapshot = (status, positionSeconds) => ({ status, positionSeconds, muted: true });

test("reports stay ordered across a switch, natural end, duplicate stop and replay", async () => {
  const gate = deferred();
  const sent = [];
  mockIPC((_, { req }) => {
    sent.push([req.itemId, req.event, req.positionSeconds, req.paused]);
    if (sent.length === 1) return gate.promise;
  });
  const first = new PlaybackReports({ itemId: "a" });
  first.observe(snapshot("playing", 1));
  first.observe(snapshot("paused", 2));
  first.progress();
  first.seek(42);
  first.observe(snapshot("playing", 43));
  first.progress();
  first.observe(snapshot("idle", 0));
  void finishPlayback();
  const second = new PlaybackReports({ itemId: "b" });
  second.observe(snapshot("playing", 0));
  second.observe(snapshot("ended", 120));
  second.stop();
  const replay = new PlaybackReports({ itemId: "b" });
  replay.observe(snapshot("playing", 0));
  first.observe(snapshot("playing", 300));
  await Promise.resolve();
  assert.equal(sent.length, 1);
  gate.resolve();
  await finishPlayback();
  assert.deepEqual(sent, [
    ["a", "start", 1, false], ["a", "pause", 2, true], ["a", "seek", 42, true],
    ["a", "unpause", 43, false], ["a", "progress", 43, false], ["a", "stop", 43, false],
    ["b", "start", 0, false], ["b", "ended", 120, false],
    ["b", "start", 0, false], ["b", "stop", 0, false],
  ]);
});

test("an IPC rejection does not prevent the final stop being sent", async (t) => {
  const sent = [];
  t.mock.method(console, "warn", () => {});
  mockIPC((_, { req }) => {
    sent.push(req.event);
    if (req.event === "progress") throw new Error("offline");
  });
  const run = new PlaybackReports({ itemId: "a" });
  run.observe(snapshot("playing", 1));
  run.progress();
  await finishPlayback();
  assert.deepEqual(sent, ["start", "progress", "stop"]);
});

test("old queued reports are discarded on logout without stalling the next user", async () => {
  const gate = deferred();
  const sent = [];
  mockIPC((_, { req }) => {
    sent.push([req.itemId, req.event]);
    if (req.itemId === "old") return gate.promise;
  });
  const old = new PlaybackReports({ itemId: "old" });
  old.observe(snapshot("playing", 3));
  old.progress();
  const oldQueue = finishPlayback();
  await Promise.resolve();
  clearPlaybackReports();
  const fresh = new PlaybackReports({ itemId: "new" });
  fresh.observe(snapshot("playing", 5));
  await finishPlayback();
  gate.resolve();
  await oldQueue;
  assert.deepEqual(sent, [["old", "start"], ["new", "start"], ["new", "stop"]]);
});

test("close waits for an already queued stop, but has a deadline if IPC hangs", async (t) => {
  const gate = deferred();
  const warn = t.mock.method(console, "warn", () => {});
  mockIPC((_, { req }) => req.event === "stop" ? gate.promise : undefined);
  const run = new PlaybackReports({ itemId: "a" });
  run.observe(snapshot("playing", 12));
  run.stop();
  try {
    await flushPlaybackOnClose();
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    gate.resolve();
    await finishPlayback();
  }
});
