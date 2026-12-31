#!/usr/bin/env node
// Push each endpoint shape to the node player, then read back connected/ping.
"use strict";
const path = require("path");
const Database = require("better-sqlite3");
const db = new Database(path.join(__dirname, "..", "..", "data", "app.sqlite"), { readonly: true });
const g = (k) => db.prepare("SELECT value FROM settings WHERE key = ?").get(k)?.value;
const PASS = g("lavalink_password");
const BASE = `https://${g("lavalink_host")}:${g("lavalink_port") || 443}`;
const GUILD = "924715578151796767";

// Grab the session id from the app log (last "ready — session" line).
const fs = require("fs");
const log = fs.readFileSync("/tmp/selfbotmusic-app.log", "utf8").split("\n");
let SID = null;
for (let i = log.length - 1; i >= 0; i--) {
    const m = log[i].match(/ready — session (\S+?)…/);
    if (m) { SID = m[1]; break; }
}
console.log("session prefix:", SID);

const dbg = JSON.parse(fs.readFileSync(0, "utf8")); // not used; we hardcode via args

(async () => {
    const variants = process.argv.slice(2);
    const state = async () => {
        const r = await fetch(`${BASE}/v4/sessions/${SID}/players/${GUILD}`, { headers: { Authorization: PASS } });
        if (!r.ok) return { err: r.status };
        const j = await r.json();
        return { connected: j.state?.connected, ping: j.state?.ping, pos: j.state?.position };
    };
    console.log("baseline:", await state());
})();
