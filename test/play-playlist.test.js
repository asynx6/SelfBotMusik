"use strict";

/**
 * /api/play with a playlist/album link must:
 *  - ask search for ALL tracks (opts.all), not just the first one
 *  - persist rows and pass every track, in order, to PlayerController.playNow
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");

const dbModulePath = require.resolve("../modules/database");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbm-playlist-"));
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

const { buildServer } = require("../modules/webserver");
const JWT_SECRET = testDb.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get().value;
const AUTH_COOKIE = "auth_token=" + jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, JWT_SECRET, { expiresIn: 3600 });

const searchCalls = [];
let searchResults = [];
const playNowCalls = [];
const pc = {
    getSnapshot: () => ({ playing: null, queue: [], paused: false, volume: 100, loop: 0, position: 0, lastError: null }),
    playNow: async (rows, requester) => {
        playNowCalls.push({ rows: rows.map((r) => r.title), requester });
        return { playing: true, queuePosition: 0 };
    },
};
const ctx = {
    playerController: pc,
    RuntimeSnapshot: () => ({}),
    syncStateFromPlayer: () => {},
    getPlayer: () => null,
    wss: null,
    searchTracks: async (query, requester, opts) => {
        searchCalls.push({ query, requester, opts });
        return searchResults;
    },
};
const { server } = buildServer(ctx);
server.listen(0, "127.0.0.1");

test.after(() => {
    try { server.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("POST /api/play passes all:true and enqueues every playlist track in order", async () => {
    searchResults = [
        { sourceName: "spotify", identifier: "sp1", title: "Song One", author: "A1", length: 100000, uri: "https://open.spotify.com/track/1" },
        { sourceName: "spotify", identifier: "sp2", title: "Song Two", author: "A2", length: 200000, uri: "https://open.spotify.com/track/2" },
        { sourceName: "spotify", identifier: "sp3", title: "Song Three", author: "A3", length: 300000, uri: "https://open.spotify.com/track/3" },
    ];
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/play`, {
        method: "POST",
        headers: { cookie: AUTH_COOKIE, "content-type": "application/json" },
        body: JSON.stringify({ query: "https://open.spotify.com/playlist/abc", requester: "Web" }),
    });
    assert.equal(res.status, 200);
    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].opts?.all, true, "playlist link must request every track");
    assert.equal(playNowCalls.length, 1);
    assert.deepEqual(playNowCalls[0].rows, ["Song One", "Song Two", "Song Three"], "order must be preserved");
});

test("POST /api/play skips malformed tracks instead of aborting the whole playlist", async () => {
    playNowCalls.length = 0;
    searchResults = [
        { sourceName: "spotify", identifier: "sp4", title: "Good One", author: "A", length: 1000, uri: "u1" },
        { sourceName: "spotify", title: "No Identifier", author: "B", length: 1000, uri: "u2" }, // invalid row
        { sourceName: "spotify", identifier: "sp5", title: "Good Two", author: "C", length: 1000, uri: "u3" },
    ];
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/play`, {
        method: "POST",
        headers: { cookie: AUTH_COOKIE, "content-type": "application/json" },
        body: JSON.stringify({ query: "https://open.spotify.com/album/xyz", requester: "Web" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(playNowCalls[0].rows, ["Good One", "Good Two"]);
});
