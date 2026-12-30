"use strict";

/**
 * /api/skip must call PlayerController.skip() (advance one track, bypass TRACK
 * loop) — not next(), which replays the same track when loop mode is TRACK.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");

const dbModulePath = require.resolve("../modules/database");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbm-skipapi-"));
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

let skipCalls = 0;
let nextCalls = 0;
const pc = {
    skip: async () => { skipCalls += 1; return { skipped: true }; },
    next: async () => { nextCalls += 1; return {}; },
    getSnapshot: () => ({ playing: null, queue: [], paused: false, volume: 100, loop: 1, position: 0, lastError: null }),
};
const ctx = {
    playerController: pc,
    RuntimeSnapshot: () => ({}),
    syncStateFromPlayer: () => {},
    getPlayer: () => null,
    wss: null,
    leaveVC: async () => {},
};
const { server } = buildServer(ctx);
server.listen(0, "127.0.0.1");

test.after(() => {
    try { server.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("POST /api/skip calls PlayerController.skip(), not next()", async () => {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/skip`, {
        method: "POST",
        headers: { cookie: AUTH_COOKIE },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(skipCalls, 1, "skip() must handle the user-facing skip");
    assert.equal(nextCalls, 0, "next() (natural end) must not be used for skip");
});
