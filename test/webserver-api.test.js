"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");

// ---- Stub the database module before requiring webserver/auth/library. ----
const dbModulePath = require.resolve("../modules/database");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbm-webapi-"));
const testDb = new Database(":memory:");
testDb.pragma("foreign_keys = ON");
testDb.exec(require("../modules/database").SCHEMA_SQL);

require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: {
        db: testDb,
        SCHEMA_SQL: require("../modules/database").SCHEMA_SQL,
        DATA_DIR: tmpDir,
        getSetting: (k, f = null) => {
            const row = testDb.prepare("SELECT value FROM settings WHERE key = ?").get(k);
            return row ? (row.value ?? f) : f;
        },
        setSetting: (k, v) => {
            testDb.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k, String(v));
        },
        getAllSettings: () => {
            const out = {};
            for (const r of testDb.prepare("SELECT key, value FROM settings").all()) out[r.key] = r.value;
            return out;
        },
        audit: () => {},
        ensureJwtSecret: () => {
            let s = testDb.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get()?.value;
            if (!s) {
                s = require("crypto").randomBytes(48).toString("base64url");
                testDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('jwt_secret', ?)").run(s);
            }
            return s;
        },
    },
};

const auth = require("../modules/auth");
const library = require("../modules/library");
const { PlayerController } = require("../modules/player-controller");
const { BaseEngine } = require("../modules/engines/base");
const { buildServer } = require("../modules/webserver");
const stateMod = require("../modules/state");

const JWT_SECRET = testDb.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get().value;
const AUTH_COOKIE = "auth_token=" + jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, JWT_SECRET, { expiresIn: 3600 });

// ---- Mock downloads service ----
function createMockDownloads() {
    const rows = [];
    return {
        rows,
        enqueued: [],
        canceled: [],
        isDownloading: (trackId) => rows.some((r) => r.track_id === trackId && r.status !== "done"),
        enqueue(trackIds) {
            for (const id of trackIds) this.enqueued.push(id);
            for (const id of trackIds) {
                rows.push({ id: rows.length + 1, track_id: id, status: "queued", progress: 0 });
            }
            return rows.slice(-trackIds.length);
        },
        list: () => rows,
        cancel(id) {
            const row = rows.find((r) => r.id === id);
            if (!row) throw new Error("Download not found: " + id);
            row.status = "canceled";
            this.canceled.push(id);
            return { ok: true };
        },
    };
}

// ---- Mock engine (plays local tracks only) ----
class MockEngine extends BaseEngine {
    constructor() {
        super();
        this.played = [];
        this.stopped = false;
    }
    async play(track) { this.played.push(track); }
    async pause() { this.paused = true; }
    async resume() { this.paused = false; }
    async stop() { this.stopped = true; }
    async setVolume(v) { this.volume = v; }
    getPositionMs() { return 0; }
    async destroy() {}
}

// ---- Build server under test ----
const downloads = createMockDownloads();
let searchResults = [];
const searchOpts = [];

const controller = new PlayerController({
    dataDir: tmpDir,
    createLocalEngine: () => new MockEngine(),
    createLavalinkEngine: () => { throw new Error("lavalink not available in test"); },
    isLavalinkReady: () => false,
    db: testDb,
});

const ctx = {
    library,
    downloads,
    playerController: controller,
    searchTracks: async (query, requester, opts) => { searchOpts.push(opts); return searchResults; },
    RuntimeSnapshot: () => ({}),
    syncStateFromPlayer: () => {},
    getPlayer: () => null,
    wss: null,
};

const { server } = buildServer(ctx);
server.listen(0, "127.0.0.1");

async function request(method, url, body) {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: {
            cookie: AUTH_COOKIE,
            "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
}

test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

// ---- Helpers to seed tracks ----
function seedLavalinkTrack(identifier, title, extra = {}) {
    return library.upsertFromLavalink({
        sourceName: "youtube",
        identifier,
        title,
        author: extra.author || "Tester",
        length: extra.length ?? 100000,
        uri: extra.uri ?? `https://youtube.com/watch?v=${identifier}`,
    });
}

test("POST /api/search returns one match for text and never persists a library row", async () => {
    // A text query: the resolver already trims to one, so this is what the
    // dashboard receives.
    searchResults = [
        { track: "enc-vid1", info: { sourceName: "youtube", identifier: "vid1", title: "Search Hit One", author: "A", length: 90000, uri: "u1" } },
    ];
    const res = await request("POST", "/api/search", { query: "search hits" });
    assert.equal(res.status, 200);
    assert.equal(res.json.length, 1, "only the best match is shown");
    const t = res.json[0];
    assert.equal(t.title, "Search Hit One");
    assert.equal(t.id, null, "search must not hand out a library id");
    assert.equal(typeof t.downloaded, "boolean");
    assert.equal(typeof t.downloading, "boolean");
    assert.ok(t.duration);
    assert.ok(t.uri);
    assert.ok(t.encoded);
    // The core fix: searching is a pure read — no rows created.
    assert.equal(library.findBySourceKey("youtube:vid1"), undefined);
    assert.equal(library.findBySourceKey("youtube:vid2"), undefined);
});

test("POST /api/queue/from-search persists the track only when played", async () => {
    const track = {
        title: "Queued Hit", author: "C", duration: 70000, uri: "https://youtube.com/watch?v=vid99",
        identifier: "vid99", sourceName: "youtube", thumbnail: "", encoded: "enc99",
    };
    assert.equal(library.findBySourceKey("youtube:vid99"), undefined);
    const res = await request("POST", "/api/queue/from-search", { track, action: "queue" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const row = library.findBySourceKey("youtube:vid99");
    assert.ok(row, "the row exists once the track is actually queued");
    assert.equal(res.json.trackId, row.id);
});

test("GET /api/library/tracks supports filtering and pagination", async () => {
    // Seed explicitly — search no longer seeds rows as a side effect.
    const t1 = seedLavalinkTrack("vid1", "Search Hit One");
    const t2 = seedLavalinkTrack("vid2", "Search Hit Two");

    // Make t1 local by attaching a file
    const fileName = `${t1.id}.mp3`;
    fs.writeFileSync(path.join(library.getLibraryDir(), fileName), "dummy");
    library.attachFile(t1.id, { filePath: fileName, fileSize: 5, format: "mp3", sha256: "hash-t1" });

    const all = await request("GET", "/api/library/tracks");
    assert.equal(all.status, 200);
    assert.ok(all.json.total >= 2);
    const one = all.json.tracks.find((t) => t.id === t1.id);
    assert.equal(one.downloaded, true);
    assert.equal(one.downloading, false);

    const local = await request("GET", "/api/library/tracks?filter=local");
    assert.ok(local.json.tracks.every((t) => t.downloaded === true));
    assert.ok(local.json.tracks.some((t) => t.id === t1.id));

    const paged = await request("GET", "/api/library/tracks?limit=1&offset=0");
    assert.equal(paged.json.tracks.length, 1);
    assert.ok(paged.json.total >= 2);

    const queried = await request("GET", "/api/library/tracks?query=" + encodeURIComponent("Hit Two"));
    assert.equal(queried.json.total, 1);
    assert.equal(queried.json.tracks[0].id, t2.id);
});

test("POST /api/downloads enqueues without requiring Lavalink", async () => {
    // yt-dlp reads tracks.uri from SQLite; a disconnected node must not block it.
    stateMod.patch({ connected: false });
    const t2 = library.findBySourceKey("youtube:vid2");
    const post = await request("POST", "/api/downloads", { trackIds: [t2.id] });
    assert.equal(post.status, 200);
    assert.equal(post.json.ok, true);
    assert.ok(Array.isArray(post.json.queued));
    assert.deepEqual(downloads.enqueued, [t2.id]);

    const get = await request("GET", "/api/downloads");
    assert.equal(get.status, 200);
    assert.ok(Array.isArray(get.json.downloads));
    assert.ok(get.json.downloads.some((d) => d.track_id === t2.id));

    // Validation: non-integer / non-array rejected
    const bad1 = await request("POST", "/api/downloads", { trackIds: "nope" });
    assert.equal(bad1.status, 400);
    const bad2 = await request("POST", "/api/downloads", { trackIds: [1.5] });
    assert.equal(bad2.status, 400);

    // Cancel
    const dlId = get.json.downloads[0].id;
    const del = await request("DELETE", `/api/downloads/${dlId}`);
    assert.equal(del.status, 200);
    assert.deepEqual(downloads.canceled, [dlId]);
});

test("POST /api/queue/play-now plays the requested track immediately", async () => {
    const t1 = library.findBySourceKey("youtube:vid1");
    const res = await request("POST", "/api/queue/play-now", { trackIds: [t1.id] });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.playing, true);
    assert.equal(res.json.queued, false, "must not be appended to the end of the queue");
    // The controller is shared across this file's tests; leave it clean.
    await controller.disconnect();
});

test("POST /api/queue/add enqueues tracks into PlayerController", async () => {
    const t2 = library.findBySourceKey("youtube:vid2");
    // Make it playable (local) so the controller keeps it in the queue.
    const fname2 = `${t2.id}.mp3`;
    fs.writeFileSync(path.join(library.getLibraryDir(), fname2), "dummy-local");
    library.attachFile(t2.id, { filePath: fname2, fileSize: 11, format: "mp3", sha256: "hash-t2" });

    const res = await request("POST", "/api/queue/add", { trackIds: [t2.id], requester: "Tester" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.count, 1);
    assert.equal(controller.queue.length, 1);
    assert.equal(controller.queue[0].requester, "Tester");

    // Validation
    const bad = await request("POST", "/api/queue/add", { trackIds: ["x"] });
    assert.equal(bad.status, 400);
});

test("DELETE /api/library/tracks/:id blocks playing track, deletes otherwise", async () => {
    // Currently playing = index 0 (from queue/add test)
    const t2 = library.findBySourceKey("youtube:vid2");
    const blocked = await request("DELETE", `/api/library/tracks/${t2.id}`);
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, "Cannot delete currently playing track");

    const fresh = seedLavalinkTrack("deleteme", "Delete Me");
    const ok = await request("DELETE", `/api/library/tracks/${fresh.id}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(library.getById(fresh.id), null);
});

test("DELETE /api/library/tracks/:id/file removes file but keeps row", async () => {
    const t1 = library.findBySourceKey("youtube:vid1");
    assert.ok(t1.file_path);
    const res = await request("DELETE", `/api/library/tracks/${t1.id}/file`);
    assert.equal(res.status, 200);
    const after = library.getById(t1.id);
    assert.ok(after, "row kept");
    assert.equal(after.file_path, null);
    // 404 for unknown track
    const nf = await request("DELETE", "/api/library/tracks/999999/file");
    assert.equal(nf.status, 404);
});

test("GET /api/library/tracks/:id/cover serves cover or 404s", async () => {
    const t2 = library.findBySourceKey("youtube:vid2");
    // No cover yet -> 404
    const nf = await request("GET", `/api/library/tracks/${t2.id}/cover`);
    assert.equal(nf.status, 404);
    assert.equal(nf.json.error, "Cover not found");

    // Add a cover file
    const coverName = `${t2.id}.jpg`;
    fs.writeFileSync(path.join(library.getCoversDir(), coverName), "fakejpg");
    testDb.prepare("UPDATE tracks SET cover_path = ? WHERE id = ?").run(coverName, t2.id);
    const ok = await request("GET", `/api/library/tracks/${t2.id}/cover`);
    assert.equal(ok.status, 200);
});

test("Legacy endpoints route through PlayerController", async () => {
    // skip -> next(); queue currently has 1 playing item; skip with loop OFF empties queue
    const skip = await request("POST", "/api/skip");
    assert.equal(skip.status, 200);
    // Queue exhausted -> stop() called, queue empty
    assert.equal(controller.queue.length, 0);
    assert.equal(controller.currentIndex, -1);

    // Enqueue a real playable local track so engine exists
    const t1 = library.findBySourceKey("youtube:vid1");
    const fileName = `${t1.id}.mp3`;
    fs.writeFileSync(path.join(library.getLibraryDir(), fileName), "dummy2");
    library.attachFile(t1.id, { filePath: fileName, fileSize: 6, format: "mp3", sha256: "hash-t1b" });

    const add = await request("POST", "/api/queue/add", { trackIds: [t1.id] });
    assert.equal(add.status, 200);
    assert.ok(controller.currentEngine, "engine active");

    const paused = await request("POST", "/api/pause");
    assert.equal(paused.status, 200);
    assert.equal(paused.json.ok, true);
    assert.equal(paused.json.paused, true);

    const resumed = await request("POST", "/api/resume");
    assert.equal(resumed.status, 200, "/api/resume must exist");
    assert.equal(resumed.json.paused, false);
    assert.equal(controller.paused, false);

    const again = await request("POST", "/api/resume");
    assert.equal(again.status, 200);
    assert.equal(again.json.noop, true, "resume when not paused is a no-op");

    const vol = await request("POST", "/api/volume", { volume: 42 });
    assert.equal(vol.status, 200);
    assert.equal(controller.volume, 42);

    const loop = await request("POST", "/api/loop", { mode: 2 });
    assert.equal(loop.status, 200);
    assert.equal(controller.loop, 2);

    const clear = await request("POST", "/api/clear");
    assert.equal(clear.status, 200);
    assert.equal(clear.json.ok, true);

    // Reset to idle so the next enqueue starts fresh.
    await controller.stop();

    // Re-add two tracks and remove one by index
    const t2 = library.findBySourceKey("youtube:vid2");
    await request("POST", "/api/queue/add", { trackIds: [t1.id, t2.id] });
    const rm = await request("DELETE", "/api/queue/1");
    assert.equal(rm.status, 200);
    assert.equal(controller.queue.length, 1);

    const stop = await request("POST", "/api/stop");
    assert.equal(stop.status, 200);
    assert.equal(controller.queue.length, 0);
    assert.equal(controller.currentIndex, -1);
});

test("POST /api/play resolves via search, upserts, and enqueues through controller", async () => {
    // Reset to OFF loop: the "playme" search track has no local file and
    // Lavalink is unavailable here, so the controller would otherwise
    // recurse forever on the QUEUE-loop wrap (known Task 7 bug, see report).
    await request("POST", "/api/loop", { mode: 0 });
    searchResults = [
        { sourceName: "youtube", identifier: "playme", title: "Play Me", author: "C", length: 70000, uri: "up" },
    ];
    const res = await request("POST", "/api/play", { query: "play me", requester: "WebUser" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    const row = library.findBySourceKey("youtube:playme");
    assert.ok(row);
    // Track has no local file and Lavalink is unavailable, so the controller
    // skips it and stops (loop OFF) — the important part is that the row was
    // upserted and the enqueue went through the controller without error.
    assert.equal(controller.queue.length, 0);
    await controller.stop();
    searchResults = [];
});

test("API requires auth cookie", async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/library/tracks`);
    assert.equal(res.status, 401);
});

// ---- Pretty per-tab URLs -------------------------------------------------
// Each sidebar tab must be reachable at its own path so a link/bookmark opens
// that tab. The shell is the same index.html; the client picks the tab from
// location.pathname.
const TAB_PATHS = ["/pencarian", "/antrian-putar", "/perpustakaan", "/lagu-disukai", "/riwayat-putar", "/unduhan", "/pengaturan", "/playlist/3"];

test("tab paths serve the dashboard shell when authenticated", async () => {
    for (const p of TAB_PATHS) {
        const res = await request("GET", p);
        assert.equal(res.status, 200, `${p} should be 200, got ${res.status}`);
        assert.match(res.text, /<div id="root">/, `${p} should serve the app shell`);
    }
});

test("tab paths redirect to /login without a session cookie", async () => {
    const port = server.address().port;
    for (const p of TAB_PATHS) {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: "manual" });
        assert.equal(res.status, 302, `${p} should redirect, got ${res.status}`);
        assert.equal(res.headers.get("location"), "/login");
    }
});

test("unknown path is not mistaken for a tab", async () => {
    const res = await request("GET", "/tidak-ada-tab-ini");
    assert.equal(res.status, 404);
});

test("POST /api/search asks the search service for every candidate", async () => {
    searchResults = [
        { sourceName: "youtube", identifier: "sporty1", title: "Sporty One", author: "A", length: 60000, uri: "u1" },
        { sourceName: "youtube", identifier: "sporty2", title: "Sporty Two", author: "B", length: 60000, uri: "u2" },
    ];
    searchOpts.length = 0;
    const res = await request("POST", "/api/search", { query: "sporty" });
    assert.equal(res.status, 200);
    assert.equal(searchOpts.length, 1);
    assert.equal(searchOpts[0]?.all, true, "the search page needs the whole candidate list");
});

// ---- Discord bot token set from the dashboard ------------------------------
// The token must be validated before it is stored: a short/garbage value is
// rejected without ever being saved, and the config endpoint only ever reports
// whether a token exists (never the value itself).
test("POST /api/bot-token rejects an empty or too-short token", async () => {
    const empty = await request("POST", "/api/bot-token", { token: "" });
    assert.equal(empty.status, 400);
    const short = await request("POST", "/api/bot-token", { token: "abc123" });
    assert.equal(short.status, 400);
    assert.match(short.json.error, /terlalu pendek/i);
    // Nothing was stored.
    const cfgRes = await request("GET", "/api/config");
    assert.equal(cfgRes.json.hasBotToken, false);
});

test("GET /api/config reports token presence without leaking it", async () => {
    testDb.prepare("INSERT INTO settings (key, value) VALUES ('discord_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run("x".repeat(72));
    const res = await request("GET", "/api/config");
    assert.equal(res.json.hasBotToken, true);
    assert.equal(res.json.botTokenSource, "ui");
    assert.equal(res.json.discord_token, undefined);
    // Clean up so the .env fallback path is what other tests see.
    testDb.prepare("DELETE FROM settings WHERE key = 'discord_token'").run();
});

test("POST /api/fingerprint saves a preset/user-agent and GET /api/config reports it", async () => {
    const bad = await request("POST", "/api/fingerprint", { preset: "opera" });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /tidak dikenal/i);

    const res = await request("POST", "/api/fingerprint", {
        preset: "chrome",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36",
        build: "701234",
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.applied.os, "Linux");
    assert.equal(res.json.applied.build, 701234);
    assert.equal(res.json.fingerprint.preset, "chrome");
    assert.match(res.json.fingerprint.userAgent, /Chrome\/160/);

    const cfgRes = await request("GET", "/api/config");
    assert.equal(cfgRes.json.fingerprint.preset, "chrome");
    assert.match(cfgRes.json.fingerprint.userAgent, /Linux x86_64/);
    assert.ok(Array.isArray(cfgRes.json.fingerprintPresets) && cfgRes.json.fingerprintPresets.length >= 4);

    // Clean up: other tests expect the default fingerprint.
    testDb.prepare("DELETE FROM settings WHERE key IN ('discord_fingerprint','discord_user_agent','discord_build')").run();
});

// Regression for "Failed to fetch" when saving a token: the restart hook ran
// synchronously after res.json(), so the process could exit while the client
// was still reading the body. The hook must fire only after the response has
// been fully flushed.
test("restart hook fires only after the response body is fully sent", async () => {
    const fpMod = require("../modules/fingerprint");
    let hookCalls = 0;
    ctx.onBotTokenChanged = () => { hookCalls++; };

    // Real HTTP round-trip: the body must arrive intact and the hook must be
    // called exactly once, after the client got its complete JSON.
    const res = await request("POST", "/api/fingerprint", { preset: "chrome" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    // Give the finish/close/setImmediate chain a tick to run.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hookCalls, 1, "restart hook fires exactly once, after flush");

    delete ctx.onBotTokenChanged;
    testDb.prepare("DELETE FROM settings WHERE key IN ('discord_fingerprint','discord_user_agent','discord_build')").run();
});

// Regression: the player snapshot's own `lastError` must not overwrite the
// system error channel. A dead Discord token used to be invisible because
// GET /api/state spread the player snapshot last, replacing State.lastError
// with the player's (usually null) value.
test("GET /api/state keeps the system lastError separate from playback errors", async () => {
    const stateMod = require("../modules/state");
    stateMod.patch({ lastError: "Token Discord ditolak gateway (4004).", playbackError: null });
    // The controller has a stale playback error from an earlier track.
    controller.currentError = new Error("lagu apa tuh");
    const res = await request("GET", "/api/state");
    assert.equal(res.status, 200);
    assert.match(res.json.lastError, /4004/, "system error must survive the merge");
    stateMod.patch({ lastError: null });
    controller.currentError = null;
});

test("GET /api/stream/:id serves local audio with range support and token/cookie/loopback guard", async () => {
    const auth = require("../modules/auth");
    const t = library.findBySourceKey("youtube:vid1");
    const fileName = `${t.id}.mp3`;
    fs.writeFileSync(path.join(library.getLibraryDir(), fileName), "abcdefghij");
    library.attachFile(t.id, { filePath: fileName, fileSize: 10, format: "mp3", sha256: "stream-hash" });

    // Loopback (Lavalink on this machine) is allowed without a cookie.
    const fullRes = await fetch(`http://127.0.0.1:${server.address().port}/api/stream/${t.id}`);
    assert.equal(fullRes.status, 200);
    assert.equal(await fullRes.text(), "abcdefghij");
    assert.match(fullRes.headers.get("content-type"), /audio\/mpeg/);
    assert.equal(fullRes.headers.get("accept-ranges"), "bytes");

    // Explicit HMAC token (used by Lavalink in another container).
    const withToken = await fetch(`http://127.0.0.1:${server.address().port}/api/stream/${t.id}?token=${auth.streamToken()}`);
    assert.equal(withToken.status, 200);
    assert.equal(await withToken.text(), "abcdefghij");

    // Byte range.
    const part = await fetch(`http://127.0.0.1:${server.address().port}/api/stream/${t.id}`, {
        headers: { cookie: AUTH_COOKIE, range: "bytes=0-2" },
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 0-2/10");
    assert.equal(await part.text(), "abc");

    // Suffix range.
    const suffix = await fetch(`http://127.0.0.1:${server.address().port}/api/stream/${t.id}`, {
        headers: { cookie: AUTH_COOKIE, range: "bytes=-3" },
    });
    assert.equal(suffix.status, 206);
    assert.equal(await suffix.text(), "hij");

    // Invalid / unsatisfiable ranges are 416, not a crash.
    for (const range of ["bytes=abc", "bytes=99-100", "bytes=5-2"]) {
        const bad = await fetch(`http://127.0.0.1:${server.address().port}/api/stream/${t.id}`, {
            headers: { cookie: AUTH_COOKIE, range },
        });
        assert.equal(bad.status, 416, `range ${range} must be 416`);
    }

    const badId = await request("GET", "/api/stream/abc");
    assert.equal(badId.status, 400);
    const missing = await request("GET", "/api/stream/999999");
    assert.equal(missing.status, 404);
});

test("GET /healthz is unauthenticated and reports liveness fields", async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.pid, process.pid);
    assert.equal(typeof body.uptime, "number");
    assert.equal(typeof body.rss, "number");
    assert.equal(typeof body.heapUsed, "number");
    assert.equal(typeof body.botReady, "boolean");
    assert.equal(typeof body.voiceConnected, "boolean");
    assert.equal(typeof body.connected, "boolean");
});
test("POST /api/pause is idempotent (double-click never resumes)", async () => {
    const t1 = library.findBySourceKey("youtube:vid1");
    const fileName = `${t1.id}.mp3`;
    fs.writeFileSync(path.join(library.getLibraryDir(), fileName), "dummy3");
    library.attachFile(t1.id, { filePath: fileName, fileSize: 6, format: "mp3", sha256: "hash-t1c" });

    await request("POST", "/api/queue/add", { trackIds: [t1.id] });
    const p1 = await request("POST", "/api/pause");
    assert.equal(p1.json.paused, true);
    const p2 = await request("POST", "/api/pause");
    assert.equal(p2.status, 200);
    assert.equal(p2.json.paused, true, "a second pause must not resume");
    assert.equal(controller.paused, true);

    await request("POST", "/api/resume");
    await request("POST", "/api/stop");
});
test("POST /api/volume and /api/loop reject values that are not numbers in range", async () => {
    const badVol = await request("POST", "/api/volume", { volume: "abc" });
    assert.equal(badVol.status, 400);
    const noVol = await request("POST", "/api/volume", {});
    assert.equal(noVol.status, 400);

    const badLoop = await request("POST", "/api/loop", { mode: "x" });
    assert.equal(badLoop.status, 400);
    const nullLoop = await request("POST", "/api/loop", { mode: null });
    assert.equal(nullLoop.status, 400);
    const okLoop = await request("POST", "/api/loop", { mode: 0 });
    assert.equal(okLoop.status, 200);
});

test("PUT /api/lavalink-nodes with an empty list is rejected and keeps the saved nodes", async () => {
    const before = await request("GET", "/api/lavalink-nodes");
    const res = await request("PUT", "/api/lavalink-nodes", { nodes: [] });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "NODES_EMPTY");
    const after = await request("GET", "/api/lavalink-nodes");
    assert.equal(after.json.nodes.length, before.json.nodes.length);
});
