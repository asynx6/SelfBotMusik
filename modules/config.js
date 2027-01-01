"use strict";

const db = require("./database");
const fingerprint = require("./fingerprint");

// Runtime config keys persisted in the `settings` table.
const LAVALINK_KEYS = ["lavalink_host", "lavalink_port", "lavalink_password", "lavalink_secure"];
const TARGET_KEYS = ["guild_id", "channel_id"];

// Daftar node Lavalink (utama + cadangan), tersimpan sebagai JSON di
// settings.lavalink_nodes: [{ name, host, port, password, secure }, ...].
// Node pertama = utama (dipakai untuk playback); sisanya cadangan untuk
// failover koneksi dan failover search. Bisa diubah dari UI Pengaturan.
function loadNodes() {
    const raw = db.getSetting("lavalink_nodes");
    if (!raw) return [];
    try {
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return [];
        return list
            .filter((n) => n && n.host)
            .map((n, i) => ({
                name: String(n.name || (i === 0 ? "main" : `cadangan-${i}`)),
                host: String(n.host).trim(),
                port: Number(n.port) || 443,
                password: String(n.password || ""),
                secure: n.secure !== false,
            }));
    } catch { return []; }
}

function saveNodes(list) {
    const seen = new Set();
    const clean = (Array.isArray(list) ? list : [])
        .filter((n) => n && String(n.host || "").trim())
        .map((n, i) => {
            const base = String(n.name || (i === 0 ? "main" : `cadangan-${i}`));
            let name = base;
            let k = 2;
            while (seen.has(name)) name = `${base}-${k++}`;
            seen.add(name);
            return {
                name,
                host: String(n.host).trim(),
                port: Number(n.port) || 443,
                password: String(n.password || ""),
                secure: n.secure !== false,
            };
        });
    db.setSetting("lavalink_nodes", JSON.stringify(clean));
    return clean;
}

// Node utama tetap dibaca dari key lama (lavalink_host/port/password/secure)
// supaya kode yang sudah ada tidak berubah; daftar lengkap = utama + cadangan.
function allNodes(rt) {
    const saved = loadNodes();
    const list = [];
    if (rt?.lavaHost) {
        // Keep the name the operator gave this node in Settings instead of
        // forcing "main": forcing it made a saved list [x, main] come back as
        // two nodes both called "main".
        const match = saved.find((n) => n.host === rt.lavaHost && n.port === rt.lavaPort);
        list.push({
            name: match?.name || "main",
            host: rt.lavaHost, port: rt.lavaPort, password: rt.lavaPass, secure: rt.lavaSecure,
        });
    }
    for (const n of saved) {
        if (!list.some((x) => x.host === n.host && x.port === n.port)) list.push(n);
    }
    const seen = new Set();
    for (const n of list) {
        let name = n.name;
        let k = 2;
        while (seen.has(name)) name = `${n.name}-${k++}`;
        seen.add(name);
        n.name = name;
    }
    return list;
}

// Resolve the password of every node in an incoming list. A saved password
// belongs to exactly one host:port; when the client omits it (the dashboard only
// ever knows hasPassword) reuse the saved one for that host:port, or — for the
// configured main node — the runtime password. Never borrow a neighbour's secret:
// the old main-only fallback did, so re-adding a node without a password stored
// the public node's password and the local node answered 401.
function resolveNodePasswords(list, prev = [], prevMain = {}) {
    const prevMainMatch = prevMain.lavaHost
        ? [{
            host: String(prevMain.lavaHost).trim(),
            port: Number(prevMain.lavaPort) || 443,
            password: String(prevMain.lavaPass ?? ""),
        }]
        : [];
    const pool = [...(Array.isArray(prev) ? prev : []), ...prevMainMatch];
    const missing = [];
    const nodes = (Array.isArray(list) ? list : []).map((n, i) => {
        const host = String(n.host || "").trim();
        const port = Number(n.port) || 443;
        const wantsSaved = n.password === undefined || n.password === "";
        const old = wantsSaved ? pool.find((p) => p.host === host && Number(p.port) === port) : null;
        if (wantsSaved && !old) missing.push(`${host}:${port}`);
        return {
            name: String(n.name || (i === 0 ? "main" : `cadangan-${i}`)),
            host,
            port,
            password: wantsSaved ? (old?.password ?? "") : String(n.password || ""),
            secure: n.secure !== false,
        };
    }).filter((n) => n.host);
    return { nodes, missing };
}

function loadRuntime() {
    const all = db.getAllSettings();
    return {
        lavaHost: all.lavalink_host || "",
        lavaPort: Number(all.lavalink_port || 2333),
        lavaPass: all.lavalink_password || "",
        lavaSecure: String(all.lavalink_secure || "false") === "true",
        guildId: all.guild_id || "",
        channelId: all.channel_id || "",
        chatRequestsEnabled: String(all.chat_requests_enabled || "false") === "true",
    };
}

// Save a partial Runtime patch to the settings table.
function saveRuntime(patch) {
    for (const [k, v] of Object.entries(patch || {})) {
        if (v === undefined || v === null) continue;
        const key = runtimeToSettingKey(k);
        if (key) db.setSetting(key, v);
    }
}

function runtimeToSettingKey(runtimeKey) {
    const map = {
        lavaHost: "lavalink_host",
        lavaPort: "lavalink_port",
        lavaPass: "lavalink_password",
        lavaSecure: "lavalink_secure",
        guildId: "guild_id",
        channelId: "channel_id",
        chatRequestsEnabled: "chat_requests_enabled",
    };
    return map[runtimeKey] || null;
}

// Token Discord: yang disimpan di dashboard (Pengaturan → Token Bot) menang,
// `.env` TOKEN_USER jadi cadangan. Token tidak dibaca saat require karena
// bisa diganti dari UI tanpa edit file — lihat getDiscordToken().
function getDiscordToken() {
    const saved = (db.getSetting("discord_token") || "").trim();
    if (saved) return saved;
    return (process.env.TOKEN_USER || "").trim();
}

function tokenSource() {
    if ((db.getSetting("discord_token") || "").trim()) return "ui";
    if ((process.env.TOKEN_USER || "").trim()) return "env";
    return "none";
}

function publicConfig(rt) {
    return {
        guildId: rt.guildId,
        channelId: rt.channelId,
        lavaHost: rt.lavaHost,
        lavaPort: rt.lavaPort,
        // We never expose the real password over the API. The frontend shows a
        // masked placeholder if a password has been saved. Frontend uses
        // hasLavaPass to decide whether to render that placeholder.
        lavaPass: "", // explicitly blank
        hasLavaPass: !!rt.lavaPass,
        lavaSecure: rt.lavaSecure,
        // Semua node Lavalink yang dikenal (utama + cadangan) — password tidak
        // pernah dikirim balik, hanya hasPassword. Frontend menampilkan daftar
        // ini di Pengaturan supaya tiap node bisa diedit/ditambah/dihapus.
        lavaNodes: (() => {
            try {
                const list = allNodes(rt);
                return list.map((n) => ({
                    name: n.name, host: n.host, port: n.port,
                    secure: n.secure !== false, hasPassword: !!n.password,
                }));
            } catch { return []; }
        })(),
        chatRequestsEnabled: Boolean(rt.chatRequestsEnabled),
        loudnessLeveling: rt.loudnessLeveling !== false,
        // Token Discord tidak pernah dikirim balik ke browser — hanya status.
        hasBotToken: !!getDiscordToken(),
        botTokenSource: tokenSource(),
        // Fingerprint browser untuk login token (Pengaturan → Token Bot).
        fingerprint: fingerprint.loadRaw(db),
        fingerprintPresets: fingerprint.presetList(),
    };
}

function maskConfigString(s, keep = 0) {
    if (!s) return "";
    if (s.length <= keep) return "***";
    return "•".repeat(Math.max(3, s.length - keep));
}

module.exports = {
    loadRuntime,
    saveRuntime,
    publicConfig,
    maskConfigString,
    getDiscordToken,
    tokenSource,
    loadNodes,
    saveNodes,
    allNodes,
    resolveNodePasswords,
};
