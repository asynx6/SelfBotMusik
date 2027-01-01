#!/usr/bin/env node
// Live QA scenarios for SelfBotMusik. Hits the running service on :3434
// (real Lavalink, real voice channel) and prints one JSON line per scenario.
//
//   node scripts/qa/live.js            # all scenarios
//   node scripts/qa/live.js --only play,skip
//
// Exit 0 = every scenario passed, 1 = at least one failed.
"use strict";

const path = require("path");
const { execSync } = require("child_process");

const BASE = process.env.SBM_URL || "http://127.0.0.1:3434";
const ROOT = path.join(__dirname, "..", "..");
const only = (() => {
    const i = process.argv.indexOf("--only");
    return i > -1 ? String(process.argv[i + 1] || "").split(",").filter(Boolean) : null;
})();

function mintToken() {
    const jwt = require("jsonwebtoken");
    const Database = require("better-sqlite3");
    const db = new Database(path.join(ROOT, "data", "app.sqlite"), { readonly: true });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get();
    if (!row?.value) throw new Error("jwt_secret missing");
    return jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, row.value, { expiresIn: 3600 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, { method = "GET", body, cookie = true } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (cookie) headers.Cookie = `auth_token=${TOKEN}`;
    const res = await fetch(BASE + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
    });
    let json = null;
    try { json = await res.json(); } catch { /* non-json */ }
    return { status: res.status, body: json };
}

async function state() {
    const r = await api("/api/state");
    return r.body || {};
}

async function waitFor(fn, timeoutMs, label) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeoutMs) {
        try {
            last = await fn();
            if (last) return last;
        } catch { /* retry */ }
        await sleep(700);
    }
    throw new Error(`timeout ${timeoutMs}ms waiting for ${label}`);
}

function serviceStamp() {
    try {
        return execSync("systemctl --user show selfbotmusic -p ActiveEnterTimestamp --value", {
            encoding: "utf8",
        }).trim();
    } catch { return "unknown"; }
}

const QUERIES = {
    a: "tulus monokrom",
    b: "payung teduh akad",
    c: "sheila on 7 dan",
};

let TOKEN = "";
const STAMP_BEFORE = serviceStamp();
const results = [];

function record(name, ok, detail, ms) {
    results.push({ name, ok, detail: String(detail).slice(0, 400), ms });
    console.log(JSON.stringify({ scenario: name, ok, detail: String(detail).slice(0, 400), ms }));
}

async function scenario(name, fn) {
    if (only && !only.includes(name)) return;
    const t0 = Date.now();
    try {
        const detail = await fn();
        record(name, true, detail ?? "ok", Date.now() - t0);
    } catch (e) {
        record(name, false, e?.message || String(e), Date.now() - t0);
    }
}

async function ensureVoice() {
    let s = await state();
    if (!s.voiceConnected) {
        await api("/api/connect", { method: "POST", body: {} });
        await waitFor(async () => (await state()).voiceConnected, 25000, "voiceConnected");
    }
    return state();
}

async function playQuery(q) {
    const r = await api("/api/play", { method: "POST", body: { query: q } });
    if (r.status !== 200) throw new Error(`/api/play ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
    return r.body;
}

async function positionAdvances(minMs = 2500, timeoutMs = 30000) {
    const base = await state();
    if (!base.playing) throw new Error("nothing playing");
    const p0 = base.position || 0;
    const p1 = await waitFor(async () => {
        const s = await state();
        return (s.position || 0) >= p0 + minMs ? s : null;
    }, timeoutMs, `position +${minMs}ms (stuck at ${p0})`);
    return { from: p0, to: p1.position, title: p1.playing?.title || "?" };
}

// ---------------------------------------------------------------- scenarios

async function main() {
    TOKEN = mintToken();

    await scenario("state", async () => {
        const r = await api("/api/state");
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const s = r.body;
        for (const k of ["connected", "botReady", "voiceConnected", "volume", "loop", "loading"]) {
            if (!(k in s)) throw new Error(`field ${k} missing`);
        }
        return `botReady=${s.botReady} node=${s.activeNode}`;
    });

    await scenario("auth", async () => {
        const r = await api("/api/state", { cookie: false });
        if (r.status !== 401) throw new Error(`expected 401 without cookie, got ${r.status}`);
        return "401 without cookie";
    });

    await scenario("nodes", async () => {
        const list = await api("/api/lavalink-nodes");
        if (list.status !== 200) throw new Error(`list HTTP ${list.status}`);
        for (const n of list.body?.nodes || []) {
            if ("password" in n) throw new Error("password leaked in /api/lavalink-nodes");
        }
        const st = await api("/api/lavalink-nodes/status");
        if (st.status !== 200) throw new Error(`status HTTP ${st.status}`);
        const up = (st.body?.status || []).filter((x) => x.ok);
        if (!up.length) throw new Error("no node answered /v4/info");
        return up.map((x) => `${x.host}:${x.port} ${x.ms}ms`).join(", ");
    });

    await scenario("search", async () => {
        const r = await api("/api/search", { method: "POST", body: { query: QUERIES.a } });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`);
        const rows = Array.isArray(r.body) ? r.body : [];
        if (!rows.length) throw new Error("empty result for a valid query");
        if (!rows[0].encoded) throw new Error("result has no encoded track");
        if (rows.some((x) => x.id !== null)) throw new Error("search persisted a track id");
        return `${rows.length} results, first="${rows[0].title}"`;
    });

    await scenario("connect", async () => {
        await ensureVoice();
        const s = await state();
        if (!s.voiceConnected) throw new Error("voiceConnected false after connect");
        return `channel=${s.voiceChannelId}`;
    });

    await scenario("play", async () => {
        await ensureVoice();
        await playQuery(QUERIES.a);
        const adv = await positionAdvances(2500, 35000);
        const s = await state();
        if (s.loading) throw new Error("loading stuck true after play");
        return `"${adv.title}" ${adv.from}->${adv.to}`;
    });

    await scenario("pause_long", async () => {
        await ensureVoice();
        // make sure something is playing
        let s = await state();
        if (!s.playing) await playQuery(QUERIES.b);
        await waitFor(async () => (await state()).position > 1000, 20000, "position>1s before pause");
        await api("/api/pause", { method: "POST", body: {} });
        await waitFor(async () => (await state()).paused === true, 5000, "paused=true");
        const p0 = (await state()).position;
        await sleep(40000); // long pause, the reported failure mode
        const p1 = (await state()).position;
        if (p1 - p0 > 2000) throw new Error(`position advanced while paused: ${p0}->${p1}`);
        // /api/pause is idempotent (8b53704) — resume must use /api/resume.
        await api("/api/resume", { method: "POST", body: {} });
        await waitFor(async () => (await state()).paused === false, 5000, "paused=false");
        const adv = await positionAdvances(2000, 20000);
        return `paused at ${p0} for 40s, resumed to ${adv.to}`;
    });

    await scenario("stop_then_play", async () => {
        await ensureVoice();
        await playQuery(QUERIES.a);
        await positionAdvances(1500, 25000);
        const stop = await api("/api/stop", { method: "POST", body: {} });
        if (stop.status !== 200) throw new Error(`stop HTTP ${stop.status}`);
        await waitFor(async () => {
            const s = await state();
            return !s.playing ? s : null;
        }, 10000, "playing=null after stop");
        await sleep(15000); // idle gap like a human picking the next song
        await ensureVoice();
        await playQuery(QUERIES.b);
        const adv = await positionAdvances(2500, 35000);
        return `after stop+15s: "${adv.title}" ${adv.from}->${adv.to}`;
    });

    await scenario("skip_rapid", async () => {
        await ensureVoice();
        await api("/api/clear", { method: "POST", body: {} });
        await playQuery(QUERIES.a);
        await positionAdvances(1500, 25000);
        // Queue two more the way the dashboard does: search → queue (not /api/play,
        // which is play-now and would replace the current track instead of appending).
        for (const q of [QUERIES.b, QUERIES.c]) {
            const s = await api("/api/search", { method: "POST", body: { query: q } });
            if (s.status !== 200 || !Array.isArray(s.body) || !s.body.length) {
                throw new Error(`search failed for queue add: HTTP ${s.status}`);
            }
            const r = await api("/api/queue/from-search", {
                method: "POST",
                body: { track: s.body[0], action: "queue" },
            });
            if (r.status !== 200) throw new Error(`queue add failed: ${JSON.stringify(r.body).slice(0, 120)}`);
        }
        const before = await state();
        if ((before.queue || []).length < 3) throw new Error(`queue only ${(before.queue || []).length} after adding 2`);
        for (let i = 0; i < 3; i++) {
            const r = await api("/api/skip", { method: "POST", body: {} });
            if (r.status !== 200) throw new Error(`skip#${i + 1} HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`);
            await sleep(1200);
        }
        const adv = await positionAdvances(2500, 30000);
        const s = await state();
        if (s.loading) throw new Error("loading stuck true after rapid skips");
        if (s.playbackError && /mirror|tidak menemukan versi/i.test(String(s.playbackError))) {
            throw new Error(`playbackError=${float(s.playbackError)}`);
        }
        return `queue=${before.queue.length}, 3 skips then "${adv.title}" @${adv.to}`;
    });

    await scenario("loop", async () => {
        for (const mode of [1, 2, 0]) {
            const r = await api("/api/loop", { method: "POST", body: { mode } });
            if (r.status !== 200) throw new Error(`loop ${mode} HTTP ${r.status}`);
            const s = await state();
            if (s.loop !== mode) throw new Error(`state.loop=${s.loop} after set ${mode}`);
        }
        return "0/1/2 round-trip ok";
    });

    await scenario("volume", async () => {
        const r = await api("/api/volume", { method: "POST", body: { volume: 250 } });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const s = await state();
        if (s.volume > 100) throw new Error(`volume ${s.volume} exceeds 100`);
        await api("/api/volume", { method: "POST", body: { volume: 100 } });
        await sleep(600);
        return `capped to ${s.volume}`;
    });

    await scenario("error_surface", async () => {
        const s = await state();
        const blob = `${s.lastError || ""} ${s.playbackError || ""}`;
        if (/<html|<!doctype|502 Bad|524:/i.test(blob)) throw new Error(`raw markup in error surface: ${float(blob)}`);
        return `lastError=${float(s.lastError || "null")} playbackError=${float(s.playbackError || "null")}`;
    });

    await scenario("queue_ops", async () => {
        await api("/api/queue/shuffle", { method: "POST", body: {} });
        const s1 = await state();
        const n = (s1.queue || []).length;
        await api("/api/clear", { method: "POST", body: {} });
        const s2 = await state();
        if ((s2.queue || []).length > 1) throw new Error(`queue not cleared (${s2.queue.length} left)`);
        return `shuffled ${n} items, cleared to ${s2.queue.length}`;
    });

    // Leave the bot in a tidy, connected state.
    await scenario("cleanup", async () => {
        await api("/api/clear", { method: "POST", body: {} });
        await api("/api/stop", { method: "POST", body: {} });
        await sleep(1500);
        await ensureVoice();
        return "cleared + stopped + connected";
    });

    const stampAfter = serviceStamp();
    const restarted = stampAfter !== STAMP_BEFORE;
    const failed = results.filter((r) => !r.ok);
    console.log(JSON.stringify({
        summary: {
            total: results.length,
            failed: failed.length,
            failedNames: failed.map((f) => f.name),
            serviceRestartedDuringRun: restarted,
            finishedAt: new Date().toISOString(),
        },
    }));
    process.exit(failed.length ? 1 : 0);
}

function float(s) { return String(s).replace(/\s+/g, " ").slice(0, 200); }

main().catch((e) => {
    console.log(JSON.stringify({ scenario: "harness", ok: false, detail: e?.stack || String(e) }));
    process.exit(2);
});
