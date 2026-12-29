import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createServer } from "vite";

// `@tauri-apps/api/mocks` writes to `window.__TAURI_*`; Node has no window.
globalThis.window = {};

// Exercise the real TypeScript modules and IPC boundary, without adding a
// transpiler or starting an HTTP server. Works with the project's Node 20.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { fetchEpisodeRun, clearEpisodeRunCache } = await vite.ssrLoadModule("/src/emby/episodes.ts");
const { PlaybackReports, finishPlayback, clearPlaybackReports } =
  await vite.ssrLoadModule("/src/emby/playback.ts");

const session = { serverUrl: "https://one.test", userId: "a" };

afterEach(() => {
  clearEpisodeRunCache();
  clearPlaybackReports();
  clearMocks();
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
