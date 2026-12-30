"use strict";

const db = require("./database");
const fingerprint = require("./fingerprint");

// Runtime config keys persisted in the `settings` table.
const LAVALINK_KEYS = ["lavalink_host", "lavalink_port", "lavalink_password", "lavalink_secure"];
const TARGET_KEYS = ["guild_id", "channel_id"];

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
};
