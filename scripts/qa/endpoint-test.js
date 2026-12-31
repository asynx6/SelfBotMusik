#!/usr/bin/env node
// Try common endpoint shapes against the node to find the one Discord accepts.
"use strict";
const path = require("path");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const db = new Database(path.join(__dirname, "..", "..", "data", "app.sqlite"), { readonly: true });
const g = (k) => db.prepare("SELECT value FROM settings WHERE key = ?").get(k)?.value;
const secret = g("jwt_secret");
const TOKEN = jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, secret, { expiresIn: 3600 });
const PASS = g("lavalink_password");
const BASE = "https://" + g("lavalink_host") + ":" + (g("lavalink_port") || 443);
const GUILD = g("guild_id") || "924715578151796767";

async function api(p, opts = {}) {
    const r = await fetch("http://127.0.0.1:3434" + p, {
        method: opts.method || "GET",
        headers: { "Content-Type": "application/json", Cookie: `auth_token=${TOKEN}` },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(20000),
    });
    let b = null; try { b = await r.json(); } catch {}
    return { status: r.status, body: b };
}

async function nodePlayer() {
    const r = await fetch(`${BASE}/v4/sessions/current-session-placeholder`, { headers: { Authorization: PASS } }).catch(() => null);
    return null;
}

(async () => {
    // Get current voice creds via debug endpoint
    const dbg = await api("/api/debug/player");
    const v = dbg.body.voice;
    const latest = dbg.body.latest;
    console.log("have voice:", !!v.sessionId, "token:", !!v.token);
    const sessionIdShort = v.sessionId;
    // We don't know the full sessionId here (masked) — ask via nodeView
    // Instead: use the app to push each variant through /api/debug/strip-voice
    // variant logic lives in the app; this script only reports.
    const st0 = dbg.body.nodeView.state;
    console.log("initial state:", st0);
})();
