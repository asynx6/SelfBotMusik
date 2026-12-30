"use strict";

const { Client, Options } = require("discord.js-selfbot-v13");
const runtimeMod = require("./runtime");
const stateMod = require("./state");
const fingerprint = require("./fingerprint");

/**
 * Cache ceilings.
 *
 * discord.js keeps every message, user, presence and reaction it observes. On
 * a selfbot that stays online for weeks this is the classic slow RSS climb:
 * the caches are keyed by snowflake and never shrink on their own. The library
 * default only caps MessageManager (200/channel); everything else is bounded
 * solely by how much the account sees.
 */
const CACHE_LIMITS = {
    ...Options.defaultMakeCacheSettings,
    MessageManager: 100,
    UserManager: 500,
    PresenceManager: 100,
    ReactionManager: 50,
    GuildStickerManager: 50,
};

const SWEEPERS = {
    ...Options.defaultSweeperSettings,
    // Drop cached messages older than 30 minutes, swept every 10 minutes.
    messages: { interval: 600, lifetime: 1800 },
};

function createClient(fingerprintSettings) {
    // Fingerprint browser yang dipakai untuk login. Discord mengikat token ke
    // browser asal token itu diambil; fingerprint bawaan library (Chrome 134 /
    // Discord Client) membuat sesi langsung di-logout. Nilai dari Settings
    // menang, default di modules/fingerprint.js kalau belum pernah diisi.
    const client = new Client({
        checkUpdate: false,
        makeCache: Options.cacheWithLimits(CACHE_LIMITS),
        sweepers: SWEEPERS,
    });
    // Setelah konstruksi: mergeDefault library menyalin field desktop client,
    // jadi fingerprint browser diterapkan di sini supaya bisa menghapusnya.
    fingerprint.applyToClient(client, fingerprintSettings || {});
    return client;
}

// Re-bind safety events: voice state drops, guild/channel deletion, shard
// reconnects. ctx exposes: State, patch(), tryReconnectVC(), resetReconnects(),
// intentionalDisconnect.
// We deliberately use runtimeMod.Runtime (always-current) instead of a
// snapshot at wire-time — Settings changes are reflected immediately.
function wireSafetyEvents(client, ctx) {
    // Voice state changed for the bot.
    client.on("voiceStateUpdate", (oldState, newState) => {
        if (newState && newState.id === client.user.id) {
            const wasConn = oldState.channelId != null;
            const isConn = newState.channelId != null;
            if (wasConn && !isConn) {
                console.warn(`⚠️  Bot dropped out of VC (was: ${oldState.channelId})`);
                ctx.patch({ voiceConnected: false });
                if (ctx.intentionalDisconnect) {
                    ctx.intentionalDisconnect = false;
                    console.log("ℹ️  Intentional disconnect — skipping auto-rejoin");
                } else if (typeof ctx.tryReconnectVC === "function") {
                    ctx.tryReconnectVC("voice state dropped");
                }
            } else if (isConn) {
                ctx.patch({ voiceConnected: true });
                ctx.resetReconnects();
            }
        }
    });

    client.on("channelDelete", (channel) => {
        const current = runtimeMod.Runtime.channelId;
        if (channel.id === current) {
            console.warn(`⚠️  Voice channel ${channel.name} (${channel.id}) deleted`);
            try { ctx.patch({ voiceConnected: false, lastError: "Voice channel deleted" }); } catch {}
            // Do NOT blindly "reconnect" to the id that just vanished — that
            // fails 5 times and then leaves the bot with no channel at all.
            // Ask the caller to re-resolve a live target instead.
            if (typeof ctx.onVoiceChannelDeleted === "function") {
                ctx.onVoiceChannelDeleted(channel.id);
            }
        }
    });

    client.on("guildDelete", (guild) => {
        const current = runtimeMod.Runtime.guildId;
        if (guild.id === current) {
            console.warn(`⚠️  Bot removed from guild ${guild.name}`);
            ctx.patch({
                botReady: false,
                voiceConnected: false,
                lastError: "Bot is no longer in this guild",
                playing: null,
                queue: [],
            });
            try { ctx.tryReconnectVC("guild deleted"); } catch {}
        }
    });

    client.on("error", (err) => {
        console.error("❌ Discord client error:", err.message);
        ctx.patch({ lastError: "Discord client error: " + err.message });
    });

    client.on("shardDisconnect", (closeEvent, shardId) => {
        console.warn(`⚠️  WS shard disconnected (shard ${shardId}): ${closeEvent?.code}`);
        // 4004 = gateway authentication failed: the token is dead regardless of
        // what /users/@me said a minute ago. Surface it instead of leaving the
        // dashboard showing a stale "ready" state.
        if (closeEvent?.code === 4004) {
            ctx.patch({
                botReady: false,
                lastError: "Token Discord ditolak gateway (4004). Ambil token baru dari Discord lalu simpan ulang di Pengaturan → Token Bot.",
            });
        }
    });
    // Sesi yang di-logout Discord tampil sebagai `invalidated`, bukan 4004.
    // Tanpa listener ini library memanggil client.destroy() diam-diam: proses
    // tetap hidup, dashboard tetap "ready", padahal koneksi sudah mati.
    client.on("invalidated", () => {
        console.warn("⚠️  Sesi Discord di-invalidasi (token ditolak / logout)");
        ctx.patch({
            botReady: false,
            lastError: "Sesi Discord di-invalidasi — token ditolak pada fingerprint ini. Cocokkan User-Agent di Pengaturan → Token Bot dengan browser asal token, lalu simpan ulang.",
        });
    });
    client.on("shardResume", (shardId, replayed) => {
        console.log(`📶 WS shard resumed (shard ${shardId}, replayed ${replayed})`);
        setTimeout(() => {
            if (ctx.State.botReady && !ctx.State.voiceConnected) {
                ctx.tryReconnectVC("WS resumed");
            }
        }, 1500);
    });

    // Chat music request listener: "@bot what if i call" / "@bot <spotify playlist url>"
    client.on("messageCreate", async (message) => {
        try {
            // Check if feature is enabled in runtime
            if (!runtimeMod.Runtime.chatRequestsEnabled) return;

            // Ignore messages from the bot itself
            if (message.author.id === client.user?.id) return;

            // Only respond in guild
            if (!message.guild) return;

            // Only respond if the bot is mentioned
            const isMentioned = message.mentions?.users?.has(client.user?.id);
            if (!isMentioned) return;

            // Extract the query by stripping the bot mention (<@!id> or <@id>)
            let content = message.content.replace(new RegExp(`<@!?${client.user?.id}>`, "g"), "").trim();
            if (!content) return;

            console.log(`💬 Discord chat music request from ${message.author.tag}: "${content}"`);

            // The requester must be in the same voice channel as the bot
            const vcChannelId = runtimeMod.Runtime.channelId;
            const requesterVoice = message.member?.voice?.channelId;
            if (!vcChannelId || !stateMod.State.voiceConnected) {
                try { await message.reply("⚠️ Bot belum terhubung ke voice channel. Hubungkan dulu lewat dashboard."); } catch {}
                return;
            }
            if (requesterVoice !== vcChannelId) {
                try { await message.reply(`⚠️ Gabung ke voice channel yang sama dengan bot dulu untuk request lagu.`); } catch {}
                return;
            }

            // Execute play request
            if (typeof ctx.handleChatRequest === "function") {
                const res = await ctx.handleChatRequest(content, message.author.tag);
                if (res?.ok) {
                    const what = res.playlistName
                        ? `Playlist **${res.playlistName}** (${res.count} lagu)`
                        : `**${res.title || content}**`;
                    // A request only starts playback when nothing is playing;
                    // otherwise it is appended. Report which one happened so a
                    // quiet queue does not look like a failed request.
                    const action = res.queued
                        ? `masuk antrian${Number.isInteger(res.queuePosition) ? ` (#${res.queuePosition})` : ""}`
                        : "sedang diputar";
                    try { await message.reply(`🎵 ${what} ${action}.`); } catch {}
                } else if (res?.error) {
                    try { await message.reply(`⚠️ Gagal: ${res.error}`); } catch {}
                }
            }
        } catch (e) {
            console.error("chat music request error:", e.message);
        }
    });
}

module.exports = { createClient, wireSafetyEvents };
