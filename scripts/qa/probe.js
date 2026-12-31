#!/usr/bin/env node
// One-shot live probe: play a query, sample position, print the log delta.
"use strict";
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..", "..");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

const db = new Database(path.join(ROOT, "data", "app.sqlite"), { readonly: true });
const secret = db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get().value;
const TOKEN = jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, secret, { expiresIn: 3600 });
const BASE = "http://127.0.0.1:3434";
const LOG = "/tmp/selfbotmusic-app.log";

const query = process.argv[2] || "sheila on 7 dan";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, opts = {}) {
    const res = await fetch(BASE + p, {
        method: opts.method || "GET",
        headers: { "Content-Type": "application/json", Cookie: `auth_token=${TOKEN}` },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(45000),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    return { status: res.status, body };
}

(async () => {
    const linesBefore = fs.readFileSync(LOG, "utf8").split("\n").length;
    const before = (await api("/api/state")).body;
    console.log("before:", JSON.stringify({
        voice: before.voiceConnected, playing: before.playing?.title || null,
        err: before.playbackError,
    }));

    const r = await api("/api/play", { method: "POST", body: { query } });
    console.log("play:", r.status, JSON.stringify(r.body).slice(0, 180));

    for (let i = 0; i < 6; i++) {
        await sleep(4000);
        const s = (await api("/api/state")).body;
        console.log(`t+${(i + 1) * 4}s pos=${s.position} loading=${s.loading} playing=${s.playing?.title?.slice(0, 30) || null} err=${s.playbackError ? String(s.playbackError).slice(0, 90) : null}`);
    }
    console.log("--- log delta ---");
    console.log(fs.readFileSync(LOG, "utf8").split("\n").slice(linesBefore - 1).join("\n").slice(0, 3000));
})();
