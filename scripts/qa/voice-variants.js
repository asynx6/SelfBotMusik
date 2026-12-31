#!/usr/bin/env node
// Push voice-credential variants straight to the Lavalink player and report
// whether the node's voice gateway actually connects (state.connected / ping).
//
//   node scripts/qa/voice-variants.js '["seas.discord.media:443","seas.discord.media"]'
//
// Needs the current session id — read from /tmp/qa_sid.txt (written below).
"use strict";
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const db = new Database(path.join(__dirname, "..", "..", "data", "app.sqlite"), { readonly: true });
const g = (k) => db.prepare("SELECT value FROM settings WHERE key = ?").get(k)?.value;
const PASS = g("lavalink_password");
const HOST = g("lavalink_host"), PORT = g("lavalink_port") || 443;
const GUILD = "924715578151796767";
const BASE = `https://${HOST}:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SID = fs.readFileSync("/tmp/qa_sid.txt", "utf8").trim();
const creds = JSON.parse(fs.readFileSync("/tmp/qa_voice.json", "utf8")); // {token, endpoint, sessionId}
const variants = JSON.parse(process.argv[2] || '[]');

const state = async () => {
    const r = await fetch(`${BASE}/v4/sessions/${SID}/players/${GUILD}`, { headers: { Authorization: PASS } });
    if (!r.ok) return { err: r.status };
    const j = await r.json();
    return { connected: j.state?.connected, ping: j.state?.ping, pos: j.state?.position, voice: j.voice ? { ep: String(j.voice.endpoint || "").slice(0, 40), tok: j.voice.token ? "yes" : "no", sid: String(j.voice.sessionId || "").slice(0, 6) } : null };
};

const patch = async (voice) => {
    const r = await fetch(`${BASE}/v4/sessions/${SID}/players/${GUILD}?noReplace=false`, {
        method: "PATCH",
        headers: { Authorization: PASS, "Content-Type": "application/json" },
        body: JSON.stringify({ voice }),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`patch ${r.status}: ${t.slice(0, 200)}`);
    return r.status;
};

(async () => {
    console.log("baseline:", JSON.stringify(await state()));
    for (const ep of variants) {
        let st;
        try { st = await patch({ token: creds.token, endpoint: ep, sessionId: creds.sessionId, channelId: creds.channelId || GUILD }); }
        catch (e) { console.log(`endpoint="${ep}" FAILED:`, e.message); continue; }
        await sleep(7000);
        console.log(`endpoint="${ep}" patch=${st} →`, JSON.stringify(await state()));
    }
})();
