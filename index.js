"use strict";

/**
 * SelfBotMusic — Lavalink v4 (Poru) + Web Dashboard (modular).
 * ---------------------------------------------------------------
 * Boot secrets only in `.env` → TOKEN_USER + WEB_PORT.
 * All runtime config (Lavalink, Guild/Channel, JWT secret, user
 * password hash, login attempts) lives in `data/app.sqlite`.
 * The bot signs into Discord on startup but does NOT auto-connect
 * to Lavalink / voice — connect is manual from the dashboard.
 */

require("dotenv").config();

const WEB_PORT = Number(process.env.WEB_PORT || 3434);

// Token tidak lagi wajib ada di .env: bisa diisi dari dashboard
// (Pengaturan → Token Bot) dan disimpan di SQLite. Lihat getDiscordToken().

// Process-level safety nets. Lavalink / Poru sometimes throws inside
// timers or async microtasks. We log and keep running instead of dying.
process.on("uncaughtException", (err) => {
    // discord.js-selfbot-v13 does not know Discord's v2 component types and
    // throws INVALID_TYPE from the gateway handler on every such message.
    // Log one line instead of a stack — it is library noise, not a bit of ours.
    if (err?.name === "TypeError" && /MessageComponentType/.test(String(err?.message || ""))) {
        console.warn("⚠️  komponen Discord v2 tak dikenal (discord.js-selfbot-v13) — diabaikan");
        return;
    }
    console.error("⚠️  uncaughtException:", err?.stack || err?.message || err);
});
process.on("unhandledRejection", (reason) => {
    console.error("⚠️  unhandledRejection:", reason?.stack || reason?.message || reason);
});

let db;
try {
    db = require("./modules/database");
} catch (err) {
    // Native module compiled for another Node major (e.g. `npm rebuild` was
    // run with a different Node than `npm start`). Fail with the exact fix
    // instead of a raw "was compiled against a different Node.js version".
    if (err && err.code === "ERR_DLOPEN_FAILED" && /NODE_MODULE_VERSION/.test(err.message)) {
        const compiled = (err.message.match(/using\s+NODE_MODULE_VERSION\s+(\d+)/) || [])[1];
        const required = (err.message.match(/requires\s+NODE_MODULE_VERSION\s+(\d+)/) || [])[1];
        console.error("\n❌ better-sqlite3 tidak cocok dengan Node.js yang menjalankan bot.");
        console.error(`   Node aktif: ${process.version} (ABI ${required || process.versions.modules}), binary better-sqlite3: ABI ${compiled || "?"}`);
        console.error("   Perbaiki dengan Node yang sama seperti `npm start`:");
        console.error("     npm rebuild better-sqlite3");
        console.error("   atau: cd node_modules/better-sqlite3 && npx prebuild-install");
        console.error("   (cek `node -v` vs `npm -v` — kalau beda instalasi, pakai path Node yang sama)\n");
        process.exit(1);
    }
    throw err;
}

const cfgMod = require("./modules/config");
const { getDiscordToken } = cfgMod;
const runtimeMod = require("./modules/runtime");
const auth = require("./modules/auth");
const stateMod = require("./modules/state");
const discordMod = require("./modules/discord");
const poruMod = require("./modules/poru-manager");
const playerMod = require("./modules/player");
const webMod = require("./modules/webserver");
const library = require("./modules/library");
const binaries = require("./modules/binaries");
const downloads = require("./modules/downloads");
const uploads = require("./modules/uploads");
const playlists = require("./modules/playlists");
const likes = require("./modules/likes");
const history = require("./modules/history");
const recommendations = require("./modules/recommendations");
const { createAutoplayService, normaliseKey } = require("./modules/autoplay");
const PlayerController = require("./modules/player-controller");
const { LoudnessService } = require("./modules/loudness");
const { LavalinkEngine } = require("./modules/engines/lavalink");
const { LocalEngine } = require("./modules/engines/local");
const { joinVoiceChannel, getVoiceConnection, VoiceConnectionStatus } = require("@discordjs/voice");

// --- Shared local voice connection -------------------------------------------
// Offline (local) playback connects to voice through @discordjs/voice, while
// Lavalink (Poru) uses the very same underlying connection registry. The
// Connect/Disconnect buttons AND the LocalEngine must share ONE connection per
// guild, otherwise the bot opens a second, conflicting session in the channel.
// We keep that single connection here and hand it to the LocalEngine factory.
let localVoiceConnection = null;

/**
 * Wait until a voice connection is actually usable.
 *
 * `joinVoiceChannel()` returns immediately in the "signalling" state; the
 * connection only becomes "ready" after Discord answered with a voice server
 * update. Playing before that point means ffmpeg decodes into a connection
 * that never transmits — silence with no error. Waiting turns that into an
 * explicit, reportable failure.
 */
async function waitForVoiceReady(conn, timeoutMs = 15000) {
    if (!conn) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = conn.state?.status;
        if (status === VoiceConnectionStatus.Ready) return true;
        if (status === VoiceConnectionStatus.Destroyed) return false;
        if (status === VoiceConnectionStatus.Disconnected) {
            // It may still be recovering (rejoin). Give it a moment.
            await new Promise((r) => setTimeout(r, 250));
            continue;
        }
        await new Promise((r) => setTimeout(r, 150));
    }
    return conn.state?.status === VoiceConnectionStatus.Ready;
}

function connectLocalVoice(guildId, channelId) {
    if (!guildId || !channelId) return null;
    let conn = getVoiceConnection(guildId);
    if (conn && conn.joinConfig?.channelId === channelId) {
        localVoiceConnection = conn;
        return conn;
    }
    // Destroy any stale connection for this guild first. @discordjs/voice keeps
    // it in a module-level map keyed by guild, so leaving it alive leaked one
    // connection (plus its stateChange/error listeners) per rejoin — measured
    // as a heap that grew 196 MB → 203 MB and never came back down.
    if (conn) {
        try { conn.removeAllListeners(); } catch {}
        try { conn.destroy(); } catch {}
    }
    // The bridge's adapter creator is used instead of guild.voiceAdapterCreator:
    // it delivers the gateway packets in the order @discordjs/voice needs, so
    // the UDP socket actually gets created.
    conn = joinVoiceChannel({
        guildId,
        channelId,
        adapterCreator: voiceBridge.adapterCreator(guildId),
        selfDeaf: true,
        selfMute: false
    });
    localVoiceConnection = conn;
    watchVoiceConnection(conn, guildId);
    return conn;
}

// Surface the connection lifecycle in the console. Without this a voice
// handshake that dies is completely invisible: the bot sits in the channel
// playing silence.
function watchVoiceConnection(conn, guildId) {
    if (!conn || typeof conn.on !== "function") return;
    conn.on("stateChange", (oldState, newState) => {
        console.log(`[voice] ${oldState.status} -> ${newState.status} (guild ${guildId})`);
        if (newState.reason !== undefined && newState.reason !== null) {
            console.warn(`[voice] alasan: ${newState.reason} (${VoiceConnectionStatus[newState.reason] || "tidak diketahui"})`);
        }
    });
    conn.on("error", (e) => {
        console.error(`[voice] ❌ error koneksi voice: ${e?.message || e}`);
    });
}

function disconnectLocalVoice() {
    try {
        const conn = localVoiceConnection || getVoiceConnection(RuntimeSnapshot().guildId);
        if (conn && typeof conn.destroy === "function") conn.destroy();
    } catch (e) {
        console.warn("[voice] local voice disconnect:", e.message);
    }
    localVoiceConnection = null;
}

auth.seedDefaultUser();

// External binary resolution — bundled ./bin wins over configured paths so a
// Pterodactyl container needs no absolute path setup. See modules/binaries.js.
{
    const bundled = binaries.bundledStatus();
    const ffmpegPath = binaries.resolveFfmpegPath({ dbValue: db.getSetting("ffmpeg_path") });
    const ytdlpPath = binaries.resolveYtdlpPath({ dbValue: db.getSetting("ytdlp_path") });
    console.log(`🎬 ffmpeg : ${ffmpegPath}${bundled.ffmpeg.present ? " (bundled)" : ""}`);
    console.log(`⬇️  yt-dlp : ${ytdlpPath}${bundled.ytdlp.present ? " (bundled)" : ""}`);
    if (!bundled.ffmpeg.present && !bundled.ytdlp.present) {
        console.log("   ℹ️  No bundled binaries found. Run `npm run setup:bin` for a self-contained install.");
    }
}

function RuntimeSnapshot() {
    return { ...runtimeMod.snapshot(), loudnessLeveling: loudness.enabled };
}

// Fingerprint browser (User-Agent, build, dsb.) dari Settings — lihat
// modules/fingerprint.js. Tanpa ini token dari browser lain langsung logout.
const client = discordMod.createClient(require("./modules/fingerprint").loadRaw(db));
// Install the voice bridge BEFORE any voice connection is attempted: it
// re-orders the gateway packets so @discordjs/voice actually starts its UDP
// socket. See modules/voice-bridge.js for the full explanation.
const voiceBridge = require("./modules/voice-bridge").installVoiceBridge(client);
const poru = poruMod.createPoru(client);
if (process.env.DEBUG_TRACK === "1") {
    // Diagnostics for "node ready but position stays 0": shows whether Discord
    // actually delivered the voice handshake packets Poru forwards to Lavalink.
    client.on("raw", (packet) => {
        if (packet?.t !== "VOICE_STATE_UPDATE" && packet?.t !== "VOICE_SERVER_UPDATE") return;
        const d = packet.d || {};
        if (d.guild_id !== runtimeMod.Runtime.guildId) return;
        console.log(`[debug] ${packet.t}`, JSON.stringify({
            channel: d.channel_id,
            session: d.session_id ? String(d.session_id).slice(0, 8) : undefined,
            user: d.user_id,
            endpoint: d.endpoint,
            token: d.token ? "yes" : "no",
        }));
    });
}
poruMod.wirePoruEvents(poru, stateMod.patch, {
    onNodeDown: (node, code) => scheduleLavalinkReconnect(code),
});

// Voice handshake trace (always on — cheap, two packets per join): proves
// whether Discord actually issued VOICE_SERVER_UPDATE for our joins.
client.on("raw", (packet) => {
    if (packet?.t !== "VOICE_STATE_UPDATE" && packet?.t !== "VOICE_SERVER_UPDATE") return;
    const d = packet.d || {};
    if (d.guild_id !== runtimeMod.Runtime.guildId) return;
    console.log(`[voice-raw] ${packet.t}`, JSON.stringify({
        channel: d.channel_id,
        session: d.session_id ? String(d.session_id).slice(0, 8) : undefined,
        endpoint: d.endpoint,
        token: d.token ? "yes" : "no",
    }));
});

let poruInitPromise = null;
let poruInitKey = null;   // config the in-flight/last init was started for
let poruDirty = false;
let poruRebuilding = false; // true while ensurePoru() itself cycles the node
let activeNodeCfg = null; // the node config the running Poru node was built from

function lavaConfigKey(rt) {
    return [rt.lavaHost, rt.lavaPort, rt.lavaPass, rt.lavaSecure ? 1 : 0].join("|");
}

async function connectCandidate(candidate) {
    try { await poru.removeNode("main"); } catch {}
    await poru.addNode({
        name: "main",
        host: candidate.host,
        port: candidate.port,
        password: candidate.password,
        secure: candidate.secure,
        // No resumeKey/autoResume: autoResume restarted every player on open,
        // cutting the track right after playback started. Reconnects are
        // handled with backoff in index.js instead of Poru's tight loop.
    });
    const ready = await poruMod.waitForReady(poru, "main", poruMod.READY_TIMEOUT_MS);
    if (!ready) {
        console.warn(`⚠️  Lavalink [${candidate.name}] ${candidate.host}:${candidate.port} tidak pernah ready`);
        try { await poru.removeNode("main"); } catch {}
        return false;
    }
    activeNodeCfg = candidate;
    return true;
}

/**
 * A Poru player is bound to the Lavalink session it was created on: its voice
 * state (sessionId/token/endpoint) was sent to THAT node. When the node is
 * rebuilt (config save, failover, reconnect) the new node knows nothing about
 * the guild; updatePlayer accepts tracks and then transmits zero frames —
 * position frozen at 0. Leave voice once here so the caller's joinVC creates a
 * fresh player on the new node with a fresh voice handshake.
 */
async function dropStalePoruPlayer() {
    const gid = runtimeMod.Runtime.guildId;
    if (!gid) return;
    const stale = poru.players.get(gid);
    if (!stale) return;
    try { poru.players.delete(gid); } catch {}
    try {
        stale.send({ guild_id: gid, channel_id: null, self_mute: false, self_deaf: false });
    } catch { /* best effort — Discord will drop the old session anyway */ }
}

async function ensurePoru({ force = false } = {}) {
    if (process.env.SBM_TRACE_WS && poruDirty) {
        console.warn("   ensurePoru: rebuilding node (poruDirty). caller:\n"
            + (new Error().stack || "").split("\n").slice(2, 7).join("\n"));
    }

    // Coalesce concurrent callers. The old code nulled `poruInitPromise` on
    // every dirty/force call, so two callers (e.g. saving Settings while boot
    // rejoin was still connecting) each ran connectCandidate() and removed the
    // node the other had just added — logged as endless "tidak pernah ready" /
    // 1006 while the node itself was healthy.
    for (;;) {
        const rt = RuntimeSnapshot();
        if (!rt.lavaHost || !rt.lavaPass) {
            const e = new Error("Set Lavalink host/password in Settings first");
            e.code = "MISSING_LAVALINK_CONFIG";
            throw e;
        }
        const key = lavaConfigKey(rt);
        const existing = poru.nodes.get("main");
        // Fast path: a node that is actually READY (State.connected is set by
        // the `op: "ready"` handler) is reused as-is — whether it's the
        // configured node or a failover one. Poru's node.isConnected is only
        // "socket open": a dead node opens a socket and dies with 1006, so
        // trusting it made the dashboard flash green then red.
        const ready = !!existing && stateMod.State.connected && !!activeNodeCfg;
        // A healthy ready node is never torn down by `force` — Connect would
        // otherwise cycle a working node and kill playback.
        if (!poruDirty && ready) return;

        if (poruInitPromise) {
            // An init for this exact config is already running: share it.
            if (poruInitKey === key) return poruInitPromise;
            // A rebuild for a DIFFERENT config is running (user saved new
            // Lavalink settings mid-connect): wait for it, then re-evaluate.
            try { await poruInitPromise; } catch { /* re-evaluate below */ }
            const rt2 = RuntimeSnapshot();
            if (lavaConfigKey(rt2) === key && !poruDirty
                && stateMod.State.connected && poru.nodes.get("main")) return;
            continue;
        }

        const initRt = rt;
        const initKey = key;
        poruRebuilding = true;
        const p = (async () => {
            try {
                // CRITICAL: call init() FIRST. It sets this.userId (from
                // client.user.id) and wires the library-specific voice packet
                // listener. Without these, Node.connect throws "No user id
                // found" when we addNode().
                // Guard: Poru.init() reads this.client.user.id unguarded, so calling
                // it while the Discord login is not ready (client.user === null)
                // throws "Cannot read properties of null (reading 'id')" — that
                // leaked to the dashboard as a red banner. Wait for the user to
                // appear instead of calling init() on a half-initialised client.
                if (!client.user) {
                    // Bounded wait: an invalid token never becomes ready, and an
                    // unbounded await here would hang the whole Poru setup.
                    const gotUser = await new Promise((resolve) => {
                        const timer = setTimeout(() => { client.off("ready", onReady); resolve(false); }, 15000);
                        const onReady = () => { clearTimeout(timer); resolve(true); };
                        client.once("ready", onReady);
                    });
                    if (!gotUser) {
                        throw new Error("Discord login belum siap (token ditolak?) — Lavalink ditunda");
                    }
                }
                if (!poru.isActivated) await poru.init();
                if (!poru.userId && client.user?.id) poru.userId = client.user.id;

                // The old player's voice registration lives in the old node's
                // session — drop it before attaching a new node.
                await dropStalePoruPlayer();

                // Try the user's own node first, then the failover list. A node
                // only wins if it sends `op: "ready"` within the timeout.
                let connected = false;
                for (const candidate of poruMod.nodeCandidates(initRt)) {
                    if (await connectCandidate(candidate)) { connected = true; break; }
                }
                if (!connected) {
                    // Every candidate declined or timed out: State.connected stays
                    // false; rethrow so callers (Connect) see the failure.
                    const e = new Error("Semua node Lavalink gagal ready — coba lagi beberapa saat atau ganti host di Pengaturan → Lavalink");
                    try { stateMod.patch({ connected: false, lastError: e.message }); } catch {}
                    throw e;
                }
                if (lavaConfigKey(RuntimeSnapshot()) === initKey) poruDirty = false;
            } finally {
                poruRebuilding = false;
            }
        })();
        poruInitPromise = p;
        poruInitKey = initKey;
        const clear = () => {
            if (poruInitPromise === p) { poruInitPromise = null; poruInitKey = null; }
        };
        p.then(clear, () => {
            clear();
            // Every candidate failed (or login was not ready). Keep retrying in
            // the background with backoff so a node that comes online later is
            // picked up without a manual click.
            if (!stateMod.State.connected) scheduleLavalinkReconnect("all-nodes-down");
        });
        return p;
    }
}
function markPoruDirty() { poruDirty = true; activeNodeCfg = null; }
async function removePoruNode() {
    poruRebuilding = true;
    try { await poru.removeNode("main"); } catch {}
    finally { poruRebuilding = false; }
    activeNodeCfg = null;
}

// --- Lavalink auto-reconnect (controlled, exponential backoff) ---------------
// Auto-reconnect used to be disabled entirely, which meant a single transient
// WebSocket drop (1006) left a healthy node "offline" until a manual click.
// Reconnect with backoff instead, without autoResume (players are NOT restarted
// mid-track; the queue is rebuilt through joinVC on the fresh node).
let nodeReconnectTimer = null;
let nodeReconnectAttempts = 0;
let nodeStableTimer = null;

function scheduleLavalinkReconnect(reason) {
    if (poruRebuilding || poruInitPromise) return;
    if (nodeReconnectTimer) return;
    if (stateMod.State.connected) return;
    const rt = RuntimeSnapshot();
    if (!rt.lavaHost || !rt.lavaPass) return;
    nodeReconnectAttempts++;
    const delay = Math.min(60000, 1500 * Math.pow(2, Math.min(nodeReconnectAttempts - 1, 5)));
    console.log(`🔁 Lavalink reconnect #${nodeReconnectAttempts} dalam ${Math.round(delay / 1000)}s (${reason || "drop"})`);
    nodeReconnectTimer = setTimeout(async () => {
        nodeReconnectTimer = null;
        if (stateMod.State.connected || poruRebuilding) return;
        const cur = RuntimeSnapshot();
        if (!cur.lavaHost || !cur.lavaPass) return;
        try {
            await ensurePoru();
        } catch (e) {
            console.warn(`🔁 Lavalink reconnect gagal: ${e.message}`);
        }
        if (stateMod.State.connected) {
            await rejoinAfterNodeChange();
            // Reset the backoff once the node has stayed up for 30 s.
            if (nodeStableTimer) clearTimeout(nodeStableTimer);
            nodeStableTimer = setTimeout(() => { nodeReconnectAttempts = 0; }, 30000);
            if (typeof nodeStableTimer.unref === "function") nodeStableTimer.unref();
        } else {
            scheduleLavalinkReconnect("retry");
        }
    }, delay);
    if (typeof nodeReconnectTimer.unref === "function") nodeReconnectTimer.unref();
}

/** Fresh node = fresh session: recreate the Poru player + voice handshake. */
async function rejoinAfterNodeChange() {
    const rt = RuntimeSnapshot();
    if (!rt.guildId || !rt.channelId) return;
    if (db.getSetting("voice_stay", "1") === "0") return;
    if (!stateMod.State.voiceConnected) return;
    // LocalEngine is currently driving playback (and owns @discordjs/voice):
    // do not steal voice from it mid-track. The next online track will pick
    // the Lavalink engine up on its own.
    if (playerController?.currentEngineType === "local" && playerController?.currentEngine) return;
    try { await dropStalePoruPlayer(); } catch {}
    try {
        await joinVC(rt.guildId, rt.channelId, { lavalinkUp: true });
    } catch (e) {
        console.warn("rejoinAfterNodeChange:", e.message);
    }
}

let reconnectAttempts = 0;
// A 24/7 bot must never give up on staying in its channel. The old cap of 5
// meant one bad Discord minute (temp-voice churn, shard resume) permanently
// stranded the bot outside voice — exactly the "keluar DC setelah 1 hari"
// symptom. Retry forever with capped exponential backoff (max 60 s).
const MAX_RECONNECTS = Infinity;
const RECONNECT_BACKOFF_CAP_MS = 60000;

/**
 * Re-resolve the voice target when the saved channel no longer exists.
 *
 * The user's rule: "sekali hubungkan, jangan keluar sampai aku klik Putuskan."
 * So this NEVER moves the bot to a different channel on its own — it only
 * reports whether the saved channel still exists. A vanished temp-voice room
 * means the bot must wait and retry, not wander into someone else's room.
 *
 * Returns { channelId } when the saved target is usable, else null.
 */
async function resolveVoiceTarget(staleChannelId) {
    const rt = RuntimeSnapshot();
    let guild;
    try {
        guild = client.guilds?.cache?.get(rt.guildId) || await client.guilds?.fetch?.(rt.guildId);
    } catch {}
    if (!guild) return null;
    try { await guild.channels.fetch(); } catch {}

    // Only the exact saved channel counts. Looking for "some other room" is
    // what moved the bot out of the channel the user picked.
    const saved = guild.channels.cache.get(staleChannelId);
    if (saved && (saved.type === 2 || saved.type === "GUILD_VOICE")) {
        return { channelId: saved.id };
    }
    return null;
}

async function tryReconnectVC(reason) {
    // `connected` only describes the Lavalink node. Gating rejoin on it made
    // offline/local playback unrecoverable after a voice drop.
    if (!stateMod.State.botReady || intentionalDisconnect) return;
    const target = RuntimeSnapshot();
    if (!target.guildId || !target.channelId) return;
    reconnectAttempts++;
    const delay = Math.min(RECONNECT_BACKOFF_CAP_MS, 1000 * Math.pow(2, Math.min(reconnectAttempts - 1, 6)));
    console.log(`🔧 Auto-rejoin VC attempt #${reconnectAttempts} (${reason})${reconnectAttempts > 5 ? ` — retry dalam ${Math.round(delay / 1000)}s` : ""}`);
    try {
        // Engine-aware rejoin: LocalEngine owns its own voice connection
        // (via @discordjs/voice) — just re-run its connection setup.
        // LavalinkEngine rejoins through Poru (leaveVC + joinVC below).
        const eng = playerController?.currentEngine;
        if (playerController && playerController.currentEngineType === "local" && eng?._ensureVoiceConnection) {
            await eng._ensureVoiceConnection();
            reconnectAttempts = 0;
            console.log("✅ Auto-rejoin successful (LocalEngine)");
            return;
        }
        // Rejoin WITHOUT leaveVC(): it calls playerController.disconnect(),
        // which destroys the engine and clears the whole queue. A dropped
        // voice session must not wipe what the user queued.
        await new Promise((r) => setTimeout(r, 400));
        const rt = RuntimeSnapshot();
        if (!rt.guildId || !rt.channelId) return;
        await joinVC(rt.guildId, rt.channelId);
        reconnectAttempts = 0;
        console.log("✅ Auto-rejoin successful");
    } catch (e) {
        console.error(`❌ Auto-rejoin #${reconnectAttempts} failed:`, e.message);
        setTimeout(() => tryReconnectVC(reason), delay);
    }
}
function resetReconnects() { reconnectAttempts = 0; }

// Voice-presence watchdog. `voiceStateUpdate` only fires on a *transition*, so
// a bot that was already gone when the gateway resumed stayed gone forever.
// This polls the live Discord cache once a minute: if `voice_stay` is on and
// the bot is not in its channel, it rejoins. That is what makes "stay di
// channel, jangan keluar-keluar" actually hold for a year of uptime.
const VOICE_WATCHDOG_MS = Number(process.env.VOICE_WATCHDOG_MS ?? 60000);
if (VOICE_WATCHDOG_MS > 0) {
    setInterval(async () => {
        try {
            if (!stateMod.State.botReady || intentionalDisconnect) return;
            if (db.getSetting("voice_stay", "1") === "0") return;
            const rt = RuntimeSnapshot();
            if (!rt.guildId || !rt.channelId) return;

            // `guild.members.cache.get(me).voice` goes through
            // GuildMember#voice which returns a FRESH empty VoiceState when the
            // member is not in the member cache (selfbot-v13 does not always
            // populate it). That made `liveChannel` null even while the bot sat
            // in the channel, so the watchdog rejoined every minute and caused
            // the "rejoin on every song" symptom. Read the voice state cache
            // directly: it is keyed by user id and always updated by the
            // gateway's VOICE_STATE_UPDATE.
            const guild = client.guilds?.cache?.get(rt.guildId);
            const liveChannel = guild?.voiceStates?.cache?.get(client.user?.id)?.channelId
                || guild?.members?.cache?.get(client.user?.id)?.voice?.channelId
                || null;
            if (liveChannel === rt.channelId) return; // already where we belong

            // The saved channel may have been deleted by TempVoice while the bot
            // was inside (it is the last member). Re-resolve a live target and
            // persist it, so "stay here forever" keeps working.
            let targetId = rt.channelId;
            if (guild && typeof guild.channels?.fetch === "function") {
                try { await guild.channels.fetch(); } catch {}
            }
            const exists = !!guild?.channels?.cache?.has(targetId);
            if (!exists) {
                const res = await resolveVoiceTarget(targetId);
                if (!res) {
                    // Stay quiet: the room is gone and the user has not picked a
                    // new one in the dashboard yet. Logging every minute would
                    // flood a year-long log for no benefit.
                    return;
                }
                targetId = res.channelId;
            }

            console.warn(`🩺 Voice watchdog: bot di ${liveChannel || "luar VC"}, seharusnya ${targetId} — rejoin`);
            await joinVC(rt.guildId, targetId);
            reconnectAttempts = 0;
        } catch (e) {
            console.warn("🩺 Voice watchdog gagal:", e.message);
        }
    }, VOICE_WATCHDOG_MS).unref();
}

// How long a configured Lavalink node may take to connect before we give up on
// it and open the local voice connection instead. The public node needs 5–40 s
// depending on load; joining locally in that window is what broke the first
// track after every restart.
const LAVALINK_JOIN_GRACE_MS = Number(process.env.LAVALINK_JOIN_GRACE_MS ?? 25000);

async function joinVC(guildId, channelId, { lavalinkUp } = {}) {
    if (!guildId || !channelId) {
        throw new Error("guildId and channelId are required to join a voice channel");
    }
    // The saved voice target is the durable intent: stay here across restarts.
    // Only an explicit Leave from the dashboard flips it back off.
    db.setSetting("voice_stay", "1");
    // Remember the channel NAME too: a TempVoice room is recreated with the
    // same name but a new id, so the name is what lets the watchdog find its
    // way back after Discord deletes the room underneath the bot.
    try {
        const g = client.guilds?.cache?.get(guildId);
        const ch = g?.channels?.cache?.get(channelId);
        if (ch?.name) db.setSetting("channel_name", ch.name);
    } catch {}
    if (!client.user?.id && client.ws?.status !== 0) {
        await new Promise((res) => client.once("ready", res));
    }

    const rt = RuntimeSnapshot();
    const lavalinkConfigured = !!(rt.lavaHost && rt.lavaPass);
    // Callers that already probed Lavalink can pass the result; otherwise fall
    // back to the live node state instead of trusting the config being present.
    let hasLavalink = lavalinkUp !== undefined
        ? lavalinkUp
        : (lavalinkConfigured && !!stateMod.State.connected);

    // Boot order problem: the Discord gateway is ready seconds before the
    // Lavalink node is. Joining through the LOCAL engine inside that window
    // sends a second VOICE_STATE_UPDATE, which invalidates the voice session
    // Poru opens a moment later. Lavalink then accepts every track and
    // transmits nothing — position frozen at 0 until the stall watchdog
    // reloads it, which is the "first song after restart is silent" report.
    // Give a configured node a moment to come up before deciding who owns voice.
    if (lavalinkUp === undefined && lavalinkConfigured && !hasLavalink) {
        // If every candidate already failed there is nothing to wait for —
        // waiting the full grace period would just delay local playback.
        let poruOk = true;
        try { await ensurePoru(); } catch { poruOk = false; }
        if (poruOk) {
            const deadline = Date.now() + LAVALINK_JOIN_GRACE_MS;
            while (!stateMod.State.connected && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        hasLavalink = !!stateMod.State.connected;
    }

    // Poru (Lavalink) voice connection — OPTIONAL. A missing Lavalink node must
    // not block joining, because local/offline playback uses @discordjs/voice.
    if (hasLavalink) {
        try {
            // A @discordjs/voice connection from an earlier local session would
            // be a second voice owner (two op-4 sessions in the same channel).
            // Drop it before Poru takes over — unless LocalEngine is actively
            // playing right now, in which case stealing voice would cut audio.
            if (playerController?.currentEngineType !== "local" && getVoiceConnection(guildId)) {
                disconnectLocalVoice();
            }
            if (!poru.isActivated) await ensurePoru();
            if (!poru.userId && client.user?.id) poru.userId = client.user.id;
            let player = poru.players.get(guildId);
            let created = false;
            if (!player) {
                try {
                    player = await poru.createConnection({
                        guildId,
                        voiceChannel: channelId,
                        textChannel: channelId,
                        selfDeaf: true,
                        selfMute: false,
                    });
                    created = true;
                } catch (e) {
                    // Fallback to manual createPlayer if createConnection misbehaves.
                    console.warn("createConnection fallback:", e.message);
                    player = await poru.createPlayer({
                        guildId,
                        voiceChannel: channelId,
                        textChannel: channelId,
                        selfDeaf: true,
                        selfMute: false,
                    });
                    created = true;
                }
            } else if (player.voiceChannel !== channelId) {
                player.voiceChannel = channelId;
            }
            // createPlayer() already sent the VOICE_STATE_UPDATE; sending a
            // second op-4 right after it makes Discord issue a second voice
            // token and can drop the first handshake.
            if (!created && typeof player.connect === "function") {
                player.connect({ guildId, voiceChannel: channelId, deaf: true, mute: false });
            }
            // When the bot is ALREADY in the channel (engine handoff Local ->
            // Lavalink, reconnect), Discord answers op-4 with VOICE_STATE_UPDATE
            // only — no VOICE_SERVER_UPDATE — so Poru's setServersUpdate never
            // runs and Lavalink accepts tracks while sending zero audio
            // (position 0). Push the cached credentials to the node ourselves.
            // Fresh player (created=true) just asked Discord for a NEW voice
            // session. Pushing the cached credentials here would race that
            // handshake and hand Lavalink an already-invalid token — it then
            // accepts tracks and sends zero frames (position 0, "stall" on the
            // first song after a node change). Only reused players need the
            // cached push, because for them Discord sends VOICE_STATE_UPDATE
            // without a matching VOICE_SERVER_UPDATE.
            const cachedVoice = created ? null : voiceBridge.getLatest(guildId);
            if (cachedVoice?.state?.session_id && player?.connection
                && player.node?.rest?.updatePlayer) {
                const voice = {
                    token: cachedVoice.server.token,
                    // Discord's endpoint is `host:port/<channelId>`; the voice
                    // gateway answers 404 on `/` and upgrades only on
                    // `/<channelId>/` (same rule as patch-poru.js #7). Stripping
                    // the path here made Lavalink dial host:port/ → no frames →
                    // position frozen at 0 (stall after an engine handoff).
                    endpoint: String(cachedVoice.server.endpoint || ""),
                    sessionId: cachedVoice.state.session_id,
                    channelId: channelId,
                };
                try {
                    player.connection.voice = { ...player.connection.voice, ...voice };
                } catch {}
                try {
                    Promise.resolve(player.node.rest.updatePlayer({
                        guildId,
                        data: { voice },
                    })).catch(() => {});
                } catch {}
            }
        } catch (e) {
            console.warn("poru join skipped (Lavalink unavailable):", e.message);
        }
    }

    // ONLY ONE voice owner per guild. Opening a second @discordjs/voice
    // session here would send another VOICE_STATE_UPDATE, invalidating the
    // Lavalink session Poru just opened — Lavalink then accepts tracks but
    // never transmits them (position frozen at 0). So the local connection is
    // opened only when Lavalink did NOT actually take ownership of voice —
    // a configured-but-unreachable Lavalink still needs the local path.
    const needLocalVoice = !hasLavalink;
    const voiceConn = needLocalVoice ? connectLocalVoice(guildId, channelId) : null;
    if (voiceConn) {
        // Non-blocking readiness check: a handshake that never completes is
        // reported in the log instead of silently producing silence.
        waitForVoiceReady(voiceConn, 12000).then((ok) => {
            if (!ok) {
                console.warn(
                    `[voice] ⚠️  Koneksi voice untuk guild ${guildId} belum siap `
                    + `(status: ${voiceConn.state?.status}) — playback offline bisa jadi tidak bersuara`
                );
            }
        }).catch(() => {});
    }

    stateMod.patch({ voiceConnected: true, voiceChannelId: channelId, guildId, lastError: null });
    console.log(`📥 Join VC → ${channelId} (${guildId})${hasLavalink ? " [poru]" : " [local]"}`);
    broadcastNow();
}

// Pre-join safety probe: confirms guild exists, channel exists, channel is a
// voice channel, bot is in that guild, and the bot has permission to join.
function probePermissions(guildId, channelId) {
    if (!guildId || !channelId) {
        const e = new Error("Missing guildId or channelId — fill them in Settings");
        e.code = "MISSING_IDS";
        return Promise.reject(e);
    }
    if (!client.user?.id) {
        const e = new Error("Discord bot is not ready yet");
        e.code = "BOT_NOT_READY";
        return Promise.reject(e);
    }
    // Try to fetch from cache or REST. discord.js-selfbot caches commonly.
    let guild = client.guilds.cache.get(guildId);
    if (!guild) {
        try { guild = client.guilds.resolve(guildId); } catch (e) {
            console.warn(`guild.resolve(${guildId}) failed:`, e.message);
        }
    }
    if (!guild) {
        const e = new Error(`Bot is not in server with ID "${guildId}" — invite the account first`);
        e.code = "NOT_IN_GUILD";
        return Promise.reject(e);
    }
    const me = guild.members?.cache?.get?.(client.user.id) || guild.members?.me;
    if (me && me.voice && me.voice.channelId && me.voice.channelId === channelId) {
        // Already in this channel — fine.
    } else if (me) {
        // Permission check: selfbot-v13 permissions may behave differently than
        // regular discord.js. We check CONNECT only (VIEW_CHANNEL is implicit
        // for selfbots). Admin bypass: if the user has ADMINISTRATOR, skip check.
        let canConnect = true;
        try {
            if (me.permissions && typeof me.permissions.has === "function") {
                if (me.permissions.has("ADMINISTRATOR")) {
                    console.log(`[probe] Admin bypass for guild ${guild.name}`);
                } else {
                    // Check CONNECT only — selfbots always have VIEW_CHANNEL
                    // where they're a member, and has(array) is unreliable.
                    canConnect = me.permissions.has("CONNECT");
                }
            }
            // If permissions object doesn't exist or has() isn't a function,
            // allow through — selfbots usually have the needed perms when
            // they're in a guild. The actual join attempt will surface errors.
        } catch (permErr) {
            // If the permissions check itself throws, allow through — the
            // real error will surface during voice connection.
            console.warn(`[probe] Permissions check threw (allowing through): ${permErr.message}`);
        }
        if (!canConnect) {
            console.warn(`[probe] No CONNECT permission in guild "${guild.name}"`);
            const e = new Error(`Missing permission to join a voice channel in "${guild.name}"`);
            e.code = "NO_PERMISSION";
            return Promise.reject(e);
        }
    } else {
        console.warn(`[probe] Could not resolve self-member in guild "${guild.name}" — allowing through`);
    }
    let channel = guild.channels.cache.get(channelId);
    if (!channel) {
        try { channel = client.channels.cache.get(channelId); } catch {}
    }
    if (!channel) {
        const e = new Error(`Voice channel with ID "${channelId}" not found in guild "${guild.name}"`);
        e.code = "CHANNEL_MISSING";
        return Promise.reject(e);
    }
    if (typeof channel.type !== "undefined") {
        // Guild voice = 2 in discord.js.
        if (channel.type !== 2 && channel.type !== "GUILD_VOICE") {
            const e = new Error(`Channel "${channel.name}" is not a voice channel`);
            e.code = "NOT_VOICE_CHANNEL";
            return Promise.reject(e);
        }
    }
    return { guild, channel, me };
}

let intentionalDisconnect = false;

async function leaveVC(force = false, intentional = false) {
    const rt = RuntimeSnapshot();
    const isPlaying = !!(stateMod.State.playing && stateMod.State.playing.encoded);
    if (!force && isPlaying) {
        throw new Error("A track is playing — Stop first before disconnecting (use force=true to override)");
    }
    if (intentional) {
        intentionalDisconnect = true;
        // A deliberate Leave must survive a supervised restart — otherwise the
        // watchdog would put the bot back in the channel the user just left.
        db.setSetting("voice_stay", "0");
    }

    // 1) The controller's active engine (LocalEngine for offline playback) owns
    //    the REAL voice connection. Destroying it is what actually makes the bot
    //    leave the channel — the poru player below is only the Lavalink half.
    if (playerController) {
        try { await playerController.disconnect(); } catch (e) {
            console.warn("controller disconnect:", e.message);
        }
    }

    // 2) Poru (Lavalink) player, if any.
    const player = poru.players.get(rt.guildId);
    if (player) {
        try { player.queue.length = 0; } catch {}
        try { await player.stop(); } catch {}
        try { await player.destroy(); } catch {}
    }

    // 3) The shared @discordjs/voice connection used by Connect + local playback.
    disconnectLocalVoice();

    stateMod.patch({ voiceConnected: false, playing: null, queue: [], paused: false, position: 0 });
    console.log(`🎧 Leave VC (force=${force})`);
    broadcastNow();
}

function syncStateFromPlayer() {
    if (playerController) {
        const snap = playerController.getSnapshot();
        stateMod.patch({
            playing: snap.playing || null,
            queue: Array.isArray(snap.queue) ? snap.queue : [],
            paused: !!snap.paused,
            volume: Number.isFinite(snap.volume) ? snap.volume : 100,
            loop: Number.isFinite(snap.loop) ? snap.loop : 0,
            position: Number.isFinite(snap.position) ? snap.position : 0,
            // Playback failures (e.g. a track with no usable engine) reach the
            // dashboard here. `playbackError` mirrors the controller's *current*
            // error, which auto-clears on a successful play.
            playbackError: snap.lastError || null,
            // ponytail: a stale system error (e.g. a transient nodeError from
            // minutes ago) must not linger as a red banner while audio is fine.
            // Clear it once playback is healthy; real runtime errors re-assert
            // it on the next patch from runtime.js / discord.js / poru-manager.
            ...(snap.playing && !snap.lastError ? { lastError: null } : {}),
        });
        return;
    }
    const rt = RuntimeSnapshot();
    const player = poru.players.get(rt.guildId);
    const queue = [];
    if (player?.currentTrack) queue.push(serializeTrack(player.currentTrack, true));
    if (Array.isArray(player?.queue)) for (const t of player.queue) queue.push(serializeTrack(t, false));
    stateMod.patch({
        playing: queue[0] || null,
        queue,
        paused: !!player?.isPaused,
        position: player?.position || 0,
    });
}
function serializeTrack(t, isCurrent) {
    const info = t?.info || {};
    return {
        title: info.title || "Unknown",
        author: info.author || "Unknown",
        duration: info.length || 0,
        uri: info.uri || "",
        thumbnail: info.artworkUrl || (info.identifier ? `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg` : ""),
        encoded: t?.track || "",
        requester: t?.requester?.tag || t?.requester || "—",
        isCurrent,
    };
}
async function stopAll() {
    // PlayerController is the single queue owner. The old code also called
    // playerMod.stopAll() (Poru's own queue) right after, so two schedulers
    // were stopped/patched independently and could disagree about state.
    if (playerController) {
        try { await playerController.stop(); } catch (e) {
            console.warn("controller stop:", e.message);
        }
        return;
    }
    return playerMod.stopAll(poru, runtimeMod.Runtime);
}
function broadcastNow() { stateMod.emitter.emit("change"); }

// === Unified PlayerController (task 9) ===
let playerController = null;
// Per-track loudness levelling: one measurement per track, cached in SQLite.
// Toggle lives in settings so it can be turned off without a code change.
const loudness = new LoudnessService({ db: db.db, library, binaries });
loudness.setEnabled(db.getSetting("loudness_leveling", "1") !== "0");
try {
    playerController = new PlayerController({
        library,
        // Async factory: LavalinkEngine.destroy() kills the Poru player, so
        // before re-creating the engine we must restore the voice connection.
        createLavalinkEngine: async () => {
            await ensurePoru();
            const g = runtimeMod.Runtime.guildId;
            if (g && runtimeMod.Runtime.channelId && !poru.players.get(g)) {
                await joinVC(g, runtimeMod.Runtime.channelId);
            }
            return new LavalinkEngine({
                poru,
                guildId: g,
                library,
                streamToken: auth.streamToken(),
            });
        },
        createLocalEngine: ({ channelId } = {}) => new LocalEngine({
            client,
            guildId: runtimeMod.Runtime.guildId,
            channelId: channelId || runtimeMod.Runtime.channelId,
            ffmpegPath: binaries.resolveFfmpegPath({ dbValue: db.getSetting("ffmpeg_path") }),
            dataDir: db.DATA_DIR,
            // Reuse the connection the Connect button opened (if any) so playback
            // doesn't open a second, competing session in the same channel.
            voiceConnection: getVoiceConnection(runtimeMod.Runtime.guildId) || null,
        }),
        db: db.db,
        dataDir: db.DATA_DIR,
        getVoiceTarget: () => ({ guildId: runtimeMod.Runtime.guildId, channelId: runtimeMod.Runtime.channelId }),
        // Engine handoff: controller tears down the old engine — mark the
        // disconnect intentional so safety auto-rejoin doesn't interfere.
        onIntentionalDisconnect: (v) => { intentionalDisconnect = !!v; },
        isLavalinkReady: () => !!stateMod.State.connected,
        // Only a node on this machine can stream /api/stream/:id. With a
        // remote/public node a downloaded file must play from disk (LocalEngine)
        // instead of being re-resolved from YouTube.
        isLocalLavalink: () => {
            if (process.env.STREAM_BASE_URL) return true;
            const h = String(runtimeMod.Runtime.lavaHost || "").toLowerCase();
            return h === "127.0.0.1" || h === "localhost" || h === "::1";
        },
        loudness,
    });
    // The controller is the source of truth while it owns playback. Without
    // syncing here the WebSocket kept broadcasting a stale State (playing:null),
    // so the dashboard greyed out play/skip even though audio was running.
    playerController.on("state", () => syncStateFromPlayer());
    // Autoplay: similar candidates are prepared while a track plays, so the
    // next one is ready the moment the explicit queue runs out. An explicitly
    // queued track always takes priority (see PlayerController.next).
    const autoplay = createAutoplayService({
        isLavalinkReady: () => !!stateMod.State.connected,
        getActiveKeys: () => playerController.queue.map((i) => normaliseKey(i.track)),
        getLibraryCandidates: async (seed) => recommendations.getRecommendations(
            seed ? { id: seed.id, title: seed.title, artist: seed.artist || seed.author } : null,
            { limit: 20 }
        ),
        searchOnline: async (query) => {
            // `all: true` — autoplay needs the whole result pool, not the single
            // best match. With one result per query the buffer could only ever
            // hold the seed song's other uploads.
            const { tracks } = await playerMod.searchTracksAuto(
                poru, query, "Autoplay", ["ytmsearch"], { all: true }
            );
            return (tracks || []).slice(0, 25).map((t) => ({
                title: t.info?.title || "Unknown",
                artist: t.info?.author || "",
                uri: t.info?.uri || "",
                identifier: t.info?.identifier || "",
                source_key: t.info?.sourceName && t.info?.identifier
                    ? `${t.info.sourceName}:${t.info.identifier}` : "",
                encoded: t.track || "",
                duration_ms: t.info?.length || 0,
                thumbnail: t.info?.artworkUrl || "",
                source_type: "lavalink",
            })).filter((t) => t.title && t.title !== "Unknown");
        },
    });
    playerController.setAutoplayProvider((lastTrack) => autoplay.take(lastTrack));
    playerController.setAutoplayPrefetcher((seed) => {
        autoplay.notePlayed(seed);
        return autoplay.prepare(seed);
    });
} catch (e) {
    console.error("⚠️  PlayerController init failed, falling back to legacy player:", e.message);
    playerController = null;
}

const ctx = {
    RuntimeSnapshot,
    ensurePoru,
    markPoruDirty,
    removePoruNode,
    tryReconnectVC,
    resetReconnects,
    joinVC,
    leaveVC: (force) => leaveVC(force, true),
    internalLeaveVC: (force) => leaveVC(force, false),
    probePermissions,
    intentionalDisconnect: false,
    // Called by POST/DELETE /api/bot-token after the token has been saved.
    // Restart the process so the new token is used on the next login.
    onBotTokenChanged: () => scheduleRestartForToken(),
    set intentionalDisconnect(v) { intentionalDisconnect = v; },
    get intentionalDisconnect() { return intentionalDisconnect; },
    syncStateFromPlayer,
    getPlayer: () => { try { return poru.players.get(RuntimeSnapshot().guildId) || null; } catch { return null; } },
    voiceLatest: () => { try { return voiceBridge.getLatest(RuntimeSnapshot().guildId); } catch { return null; } },
    // Debug voice credentials only for a caller that knows the separate QA
    // secret. An env flag alone let any browser session read the voice token.
    qaDebugAllowed: (req) => {
        const secret = process.env.SBM_QA_SECRET;
        if (!secret) return false;
        return req?.headers?.["x-qa-secret"] === secret;
    },
    // Playback is owned exclusively by PlayerController. Legacy
    // playerMod.enqueue/skipTrack/etc. are intentionally NOT exposed here:
    // two queue owners (ours + Poru's) drifted apart.
    stopAll,
    applyRuntimeConfig: (p) => runtimeMod.applyRuntimeConfig(p, {
        ensurePoru,
        leaveVC,
        joinVC,
        stopAll,
        getPlayer: () => poru.players.get(RuntimeSnapshot().guildId) || null,
        removePoruNode,
        markPoruDirty,
        State: stateMod.State,
        patch: stateMod.patch,
    }),
    State: stateMod.State,
    loudness,
    library,
    downloads,
    uploads,
    playlists,
    likes,
    history,
    recommendations,
    playerController,
    // Adapter: searchTracks returns Poru Track objects ({ track, info }) —
    // webserver/library expect plain info objects. Flatten + keep encoded for LavalinkEngine.
    // `all` is set by the dashboard search page: it wants every candidate, while
    // chat requests keep the single best match.
    searchTracks: async (query, requester, opts) => {
        const tracks = await playerMod.searchTracks(poru, query, requester, opts);
        return tracks.map((t) => ({ ...t.info, encoded: t.track, requester: t.requester }));
    },
};
ctx.wss = null;

poru.on("playerCreate", (player) => {
    console.log(`🎵 Player created for guild ${player.guildId}`);
});
poru.on("playerDestroy", (player) => {
    if (player.guildId === RuntimeSnapshot().guildId) {
        // Do NOT flip voiceConnected here: a Poru player is also destroyed
        // during an engine handoff (LavalinkEngine -> LocalEngine), where the
        // bot stays in the voice channel via @discordjs/voice. Only leaveVC()
        // (an explicit Stop/Disconnect) changes voiceConnected.
        stateMod.patch({ playing: null, queue: [], paused: false, position: 0 });
        broadcastNow();
    }
});

poru.on("trackStart", (player, track) => {
    if (player.guildId !== runtimeMod.Runtime.guildId) return;
    stateMod.patch({ paused: false });
    syncStateFromPlayer();
    broadcastNow();
    // After a direct-url fallback Poru's track object can arrive without info,
    // and the http source names it "Unknown title" (the placeholder baked into
    // the encoded track) — the dashboard state already knows the real title,
    // so log that instead of a bare "Unknown".
    const placeholder = /^unknown(\s+(title|artist))?$/i;
    const liveTitle = String(track?.info?.title || "");
    const title = (!liveTitle || placeholder.test(liveTitle.trim()))
        ? (stateMod.State.playing?.title || "Unknown")
        : liveTitle;
    console.log(`▶️  Now playing: ${title}`);
});
poru.on("trackEnd", (player, track, data) => {
    if (player.guildId !== runtimeMod.Runtime.guildId) return;
    console.log(`⏹️  Track ended: ${data?.reason}`);
    syncStateFromPlayer();
    broadcastNow();
});
// Stuck / error handling lives in the PlayerController (it owns the queue and
// knows the loop mode). Calling `player.skip()` here as well created a second
// advance path: Poru's queue was empty, so the skip re-triggered play and the
// same track ended up "replaced" over and over.
poru.on("trackStuck", (player, track, thresholdMs) => {
    if (player.guildId !== runtimeMod.Runtime.guildId) return;
    console.warn(`⚠️  Stuck: ${track?.info?.title || "?"} (${thresholdMs}ms)`);
});
poru.on("trackError", (player, track, data) => {
    if (player.guildId !== runtimeMod.Runtime.guildId) return;
    console.error(`❌ Track exception:`, data?.exception?.message || data);
});

discordMod.wireSafetyEvents(client, {
    State: stateMod.State,
    patch: stateMod.patch,
    channelId: runtimeMod.Runtime.channelId,
    guildId: runtimeMod.Runtime.guildId,
    tryReconnectVC,
    resetReconnects,
    // The saved voice channel vanished (temp-voice rooms are deleted as soon as
    // they empty). Pick a live replacement instead of retrying the dead id
    // forever: prefer a channel the bot can still see, and persist it so the
    // watchdog and every later boot join the same place.
    onVoiceChannelDeleted: async (deletedId) => {
        // TempVoice deleted the room while the bot was in it. Do NOT jump to
        // another channel — the user picks the channel, and moving on our own
        // is the "kok pindah-pindah" complaint. Just remember that the saved
        // target is temporarily gone; the watchdog retries the same id and
        // rejoins the moment the room exists again.
        try {
            console.warn(`🩺 Voice channel ${deletedId} hilang — bot tunggu & rejoin ke channel yang sama`);
            db.setSetting("channel_id", deletedId);
            runtimeMod.Runtime.channelId = deletedId;
        } catch (e) {
            console.warn("🩺 onVoiceChannelDeleted:", e.message);
        }
    },
    // Engine handoffs mark the flag via onIntentionalDisconnect (PlayerController);
    // genuine drops must still trigger auto-rejoin, so the getter stays plain.
    get intentionalDisconnect() { return intentionalDisconnect; },
    set intentionalDisconnect(v) { intentionalDisconnect = v; },
    handleChatRequest: async (query, requester) => {
        try {
            // Auto-source search: URLs pass through (Spotify/YouTube/SoundCloud);
            // plain titles try ytsearch then other configured sources.
            const extraSources = ["ytmsearch", "spsearch", "scsearch"].filter(Boolean);
            const { tracks, playlistName } = await playerMod.searchTracksAuto(
                poru, query, requester, extraSources
            );
            if (!tracks || !tracks.length) return { error: "Lagu tidak ditemukan" };
            for (const t of tracks) {
                try { library.upsertFromLavalink(t.info); } catch {}
            }
            // The DB row is metadata only. Carry the base64 Lavalink track from
            // the search result into the queue item, otherwise LavalinkEngine
            // has to re-resolve by title (and Poru may silently play nothing).
            const rows = tracks
                .map((t) => {
                    const row = library.findBySourceKey(`${t.info.sourceName}:${t.info.identifier}`);
                    return row ? { ...row, encoded: t.track || row.encoded || "" } : null;
                })
                .filter(Boolean);
            if (!rows.length) return { error: "Gagal menyimpan hasil pencarian" };

            let result = null;
            if (playerController) {
                result = await playerController.enqueue(rows, requester);
            } else {
                // Single queue owner: never fall back to Poru's own queue.
                return { error: "Player controller belum siap — coba lagi sebentar" };
            }
            return {
                ok: true,
                title: rows[0]?.title || query,
                playlistName,
                count: rows.length,
                queued: !!result?.queued,
                playing: !!result?.playing,
                queuePosition: result?.queuePosition ?? null,
            };
        } catch (err) {
            return { error: err.message };
        }
    },
});

const { server } = webMod.buildServer(ctx);
server.listen(WEB_PORT, () => {
    console.log(`🌐 Dashboard ready on http://localhost:${WEB_PORT}`);
});

// Current playback position, whatever engine is driving it.
// The old ticker only asked Poru, so local (ffmpeg) playback always reported
// 0 and the progress bar never moved.
function currentPositionMs() {
    const engine = playerController?.currentEngine;
    if (engine && typeof engine.getPositionMs === "function") {
        try { return engine.getPositionMs() || 0; } catch { return 0; }
    }
    const poruPlayer = poru.players.get(RuntimeSnapshot().guildId);
    return typeof poruPlayer?.position === "number" ? poruPlayer.position : 0;
}

setInterval(() => stateMod.tick(() => ({ position: currentPositionMs() })), 500);

// Periodic heap hygiene. V8 only collects when it feels pressure, so with a
// 512 MB cap it happily let 400 MB of collectable garbage pile up over a day
// (measured: heap 52 MB → 394 MB while the live set stayed at 7 MB). The bot
// must survive a year without a restart, so collect on a timer once the heap
// crosses a threshold.
//
// The earlier version skipped collection while a track was playing, which on a
// 24/7 music bot means it never ran (measured: 55 MB → 114 MB in 3.8 h). Audio
// is streamed by the REMOTE Lavalink node, so a GC pause in this process only
// delays control messages for a few milliseconds — it cannot glitch playback.
if (typeof global.gc === "function") {
    const GC_INTERVAL_MS = Number(process.env.GC_INTERVAL_MS ?? 300000); // 5 min
    const GC_HEAP_THRESHOLD_MB = Number(process.env.GC_HEAP_THRESHOLD_MB ?? 150);
    if (GC_INTERVAL_MS > 0) {
        setInterval(() => {
            const usedMb = process.memoryUsage().heapUsed / 1048576;
            if (usedMb < GC_HEAP_THRESHOLD_MB) return; // plenty of headroom
            const before = usedMb;
            try { global.gc(); } catch { /* best effort */ }
            const after = process.memoryUsage().heapUsed / 1048576;
            console.log(`🧹 GC: ${before.toFixed(0)}MB → ${after.toFixed(0)}MB`);
        }, GC_INTERVAL_MS).unref();
    }
}

// Memory watchdog. One compact line per interval makes an OOM diagnosable
// from the panel console: a rising `ext` points at buffered sockets or
// native allocations, a rising `heap` points at retained JS objects.
// Set MEMORY_LOG_MS=0 to silence it.
const MEMORY_LOG_MS = Number(process.env.MEMORY_LOG_MS ?? 600000);
if (MEMORY_LOG_MS > 0) {
    const v8 = require("v8");
    const toMb = (bytes) => (bytes / 1048576).toFixed(0);
    setInterval(async () => {
        const mem = process.memoryUsage();
        const heap = v8.getHeapStatistics();
        const ws = ctx.wss?.clients?.size ?? 0;
        let diskFree = "n/a";
        try {
            const free = await library.freeDiskBytes();
            if (free !== null) diskFree = `${toMb(free)}MB`;
        } catch { /* statfs unavailable */ }
        console.log(
            `📊 mem rss=${toMb(mem.rss)}MB heap=${toMb(mem.heapUsed)}/${toMb(heap.heap_size_limit)}MB ` +
            `ext=${toMb(mem.external)}MB ab=${toMb(mem.arrayBuffers)}MB ` +
            `ws=${ws} queue=${stateMod.State.queue?.length ?? 0} disk_free=${diskFree}`
        );
    }, MEMORY_LOG_MS).unref();
}

// --- Discord login + token rotation ------------------------------------------
// The bot signs in with the token saved from the dashboard when there is one
// (Pengaturan → Token Bot), falling back to .env TOKEN_USER.
// discord.js-selfbot's client is single-use: once destroy() runs, its gateway
// manager stays destroyed and the same Client can never connect again. A fresh
// client would also orphan Poru / voice-bridge references, so swapping the token
// exits the process and lets systemd (Restart=always) bring it back reading the
// new token. No hand-rebuilt listeners to go stale.
async function loginDiscord(token) {
    if (!token) {
        stateMod.patch({ lastError: "Token Discord belum diisi — buka Pengaturan → Token Bot" });
        console.error("❌ Token Discord kosong — isi lewat Pengaturan → Token Bot");
        return false;
    }
    try {
        await client.login(token);
        return true;
    } catch (e) {
        const msg = String(e?.message || e);
        const rejected = /invalid token|4004|401|Unauthorized/i.test(msg);
        stateMod.patch({
            botReady: false,
            lastError: rejected
                ? "Token Discord ditolak (4004 Unauthorized) — token sudah tidak valid ATAU fingerprint browser tidak cocok. Ambil token baru di browser yang sama, lalu samakan Fingerprint Browser di Pengaturan → Token Bot."
                : `Login Discord gagal: ${msg}`,
        });
        console.error(`❌ Login failed: ${msg}`);
        return false;
    }
}

function scheduleRestartForToken() {
    console.log("♻️  Token Discord berubah — restart proses untuk login ulang…");
    setTimeout(() => {
        // Under systemd this is a clean restart (Restart=always). Started by
        // hand, the message above tells the operator to bring it back up.
        process.exit(0);
    }, 300).unref();
}

client.once("ready", async () => {
    console.log(`🔥 Login OK: ${client.user.tag} (${client.user.id})`);
    stateMod.patch({ botReady: true, lastError: null });
    resetReconnects();

    console.log(`🌐 Dashboard → http://localhost:${WEB_PORT}`);
    const rt = RuntimeSnapshot();
    if (!rt.lavaHost || !rt.lavaPass) {
        console.log("⚠️  Lavalink host not configured. Open Settings → Connect to set it up.");
    } else if (!rt.guildId || !rt.channelId) {
        console.log("⚠️  Guild / Voice Channel not set. Open Settings → Connect to choose them.");
    } else if (db.getSetting("voice_stay", "1") === "0") {
        console.log("ℹ️  Voice stay-off — tidak auto-join (bot sengaja dikeluarkan dari dashboard).");
    } else {
        // A supervised restart must not need a human to click Connect. The
        // saved guild/channel are the durable "stay in this VC" intent, so
        // rejoin them on every boot. A Lavalink failure must NOT block the
        // join: downloaded tracks play locally, so fall back to local voice.
        console.log("🔁 Auto-rejoin VC after boot…");
        let lavalinkUp = false;
        try {
            await ensurePoru();
            const t0 = Date.now();
            while (!stateMod.State.connected && Date.now() - t0 < 15000) {
                await new Promise((r) => setTimeout(r, 200));
            }
            lavalinkUp = !!stateMod.State.connected;
            if (!lavalinkUp) console.warn("⚠️  Lavalink belum siap saat boot — join VC mode lokal");
        } catch (e) {
            console.warn(`⚠️  Lavalink gagal saat boot (${e.message}) — join VC mode lokal`);
        }
        try {
            await joinVC(rt.guildId, rt.channelId, { lavalinkUp });
            console.log(`✅ Auto-rejoin VC berhasil (${lavalinkUp ? "lavalink" : "lokal"})`);
        } catch (e) {
            console.error(`❌ Auto-rejoin VC gagal: ${e.message}`);
        }
    }
});

// Login with the token saved from the dashboard (if any), else .env TOKEN_USER.
loginDiscord(getDiscordToken());

async function shutdown() {
    console.log("\n🛑 Shutting down…");
    try { await ctx.stopAll(false); } catch {}
    try { server.close(); } catch {}
    try { ctx.wss?.clients.forEach((c) => c.terminate()); } catch {}
    try { await client.destroy(); } catch {}
    try { db.db.close(); } catch {}
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const _rt0 = RuntimeSnapshot();
console.log(`📋 Boot: web=${WEB_PORT} | Lavalink ${_rt0.lavaHost || "(none)"} : ${_rt0.lavaPort} | default user=admin`);