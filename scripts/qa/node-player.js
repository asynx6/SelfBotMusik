#!/usr/bin/env node
// Inspect the live Lavalink player for our guild: voice creds + state.
"use strict";
const path = require("path");
const fs = require("fs");
const ROOT = path.join(__dirname, "..", "..");
const Database = require("better-sqlite3");
const db = new Database(path.join(ROOT, "data", "app.sqlite"), { readonly: true });
const g = (k) => db.prepare("SELECT value FROM settings WHERE key = ?").get(k)?.value;

const log = fs.readFileSync("/tmp/selfbotmusic-app.log", "utf8").split("\n");
let sid = null;
for (let i = log.length - 1; i >= 0; i--) {
    const m = log[i].match(/Node \[main\] ready — session (\S+)/);
    if (m) {
        sid = m[1].replace("…", "");
        break;
    }
}
console.log("session prefix:", sid);
const host = g("lavalink_host"), pass = g("lavalink_password");
const base = `https://${host}:${g("lavalink_port") || 443}`;
const guild = g("guild_id") || "924715578151796767";

(async () => {
    // full session list needs the full id; try prefix match via the session endpoint
    const r = await fetch(`${base}/v4/sessions/${encodeURIComponent(sid)}/players/${guild}`, {
        headers: { Authorization: pass },
    });
    console.log("player:", r.status, (await r.text()).slice(0, 600));
})().catch((e) => console.error(e.message));
