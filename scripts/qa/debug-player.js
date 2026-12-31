#!/usr/bin/env node
"use strict";
const { execSync } = require("child_process");
const path = require("path");
const ROOT = path.join(__dirname, "..", "..");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const db = new Database(path.join(ROOT, "data", "app.sqlite"), { readonly: true });
const secret = db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get().value;
const TOKEN = jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, secret, { expiresIn: 3600 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(p) {
    const r = await fetch("http://127.0.0.1:3434" + p, { headers: { Cookie: `auth_token=${TOKEN}` } });
    return r.json();
}

(async () => {
    // start a track then dump the player internals every 2s
    const play = await fetch("http://127.0.0.1:3434/api/play", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `auth_token=${TOKEN}` },
        body: JSON.stringify({ query: "sheila on 7 dan" }),
    });
    console.log("play", play.status);
    for (let i = 0; i < 8; i++) {
        await sleep(2000);
        const [st, dbg] = await Promise.all([get("/api/state"), get("/api/debug/player")]);
        console.log(i + 1, JSON.stringify({
            pos: st.position, loading: st.loading, paused: st.paused,
            err: st.playbackError ? String(st.playbackError).slice(0, 60) : null,
            nodeState: dbg.state, nodePaused: dbg.paused, nodePos: dbg.position,
            voice: dbg.voice, connSid: dbg.connectionSessionId,
        }));
    }
})();
