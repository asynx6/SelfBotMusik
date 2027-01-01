"use strict";

/**
 * Voice bridge: discord.js-selfbot-v13  ⇄  @discordjs/voice v0.18
 * ---------------------------------------------------------------
 * Why this exists
 *
 * The project talks to Discord with `discord.js-selfbot-v13` (a v13 fork) but
 * plays audio through `@discordjs/voice` v0.18, which was written for
 * discord.js v14. The two sides agree on the adapter shape, but @discordjs/voice
 * has a hidden ordering requirement:
 *
 *   - `addServerPacket()`  → VOICE_SERVER_UPDATE (endpoint + token)
 *   - `addStatePacket()`   → VOICE_STATE_UPDATE  (session_id + user_id)
 *
 * …and ONLY `addServerPacket()` calls `configureNetworking()`. `addStatePacket()`
 * merely stores the packet and never retries. So if the server update arrives
 * first, `configureNetworking()` runs with `state === undefined`, returns early,
 * and the connection is stuck in `signalling` FOREVER:
 *
 *   - no UDP socket is ever created
 *   - no audio is ever transmitted
 *   - no error is raised anywhere
 *
 * The bot still shows up in the voice channel (the op-4 join packet went
 * through) and ffmpeg still happily decodes the file, which is exactly the
 * "bot nya ga nyanyi" symptom: everything looks fine, nothing is audible.
 *
 * Discord delivers those two packets in that order for user accounts, so we
 * cannot rely on the library's own bridge. This module intercepts the RAW
 * gateway payloads and re-delivers them in the order @discordjs/voice needs:
 * session packet first, server packet second.
 *
 * We also deliberately do NOT register into `client.voice.adapters`: the stock
 * bridge would deliver the packets in Discord's original order and undo the
 * re-ordering.
 */

const SHARD_READY = 0; // discord.js v13 `Status.READY`

function installVoiceBridge(client) {
    if (!client) throw new Error("installVoiceBridge requires a client");
    if (client.__sbmVoiceBridge) return client.__sbmVoiceBridge;

    /** guildId -> { state, server, timer } */
    const buffers = new Map();
    /** guildId -> @discordjs/voice methods object */
    const methodsByGuild = new Map();
    /**
     * guildId -> { state, server } — last voice credentials Discord sent us.
     *
     * Kept across engine handoffs (Lavalink <-> @discordjs/voice). When the bot
     * is ALREADY in the channel, Discord answers a new op-4 join with only
     * VOICE_STATE_UPDATE (same session_id) — no VOICE_SERVER_UPDATE. Both
     * engines need that server packet to start networking, so the cached copy
     * is replayed instead of waiting forever in "signalling".
     */
    const latest = new Map();

    function deliver(guildId) {
        const buf = buffers.get(guildId);
        const methods = methodsByGuild.get(guildId);
        if (!buf || !methods) return;
        if (!buf.state || !buf.server) return;

        if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }
        buffers.delete(guildId);

        const state = buf.state;
        // The server packet can arrive BEFORE the connection registers its
        // methods (e.g. reconnect races) — the buffer then misses it forever
        // and the connection spins in "signalling". Fall back to the last
        // cached credentials for this guild.
        const server = buf.server || (latest.get(guildId) || {}).server;
        if (!server) return;

        // ORDER IS THE WHOLE POINT: the session packet must be delivered first,
        // otherwise configureNetworking() never runs.
        try {
            methods.onVoiceStateUpdate(state);
            methods.onVoiceServerUpdate(server);
            console.log(`[voice] ✅ paket voice lengkap untuk guild ${guildId} — networking dimulai`);
        } catch (e) {
            console.error(`[voice] ❌ gagal mengirim paket voice: ${e.message}`);
        }
    }

    function bufferFor(guildId) {
        let buf = buffers.get(guildId);
        if (!buf) {
            buf = { state: null, server: null, timer: null };
            buffers.set(guildId, buf);
        }
        return buf;
    }

    // --- intercept the RAW gateway payloads -------------------------------
    const origServer = client.voice.onVoiceServer.bind(client.voice);
    client.voice.onVoiceServer = (payload) => {
        const guildId = payload.guild_id || payload.channel_id;
        if (guildId && payload.token && payload.endpoint) {
            const cur = latest.get(guildId) || {};
            cur.server = { ...payload };
            latest.set(guildId, cur);
        }
        if (guildId && methodsByGuild.has(guildId)) {
            const buf = bufferFor(guildId);
            buf.server = payload;
            deliver(guildId);
            if (!buf.state && !buf.timer) {
                // If the session packet never arrives we must NOT stay silent:
                // release the buffer and let the connection fail loudly.
                buf.timer = setTimeout(() => {
                    const b = buffers.get(guildId);
                    if (b && b.server && !b.state) {
                        console.warn(
                            `[voice] ⚠️  VOICE_STATE_UPDATE tidak diterima untuk guild ${guildId} `
                            + `(session_id tidak tersedia) — voice tidak akan tersambung`
                        );
                        buffers.delete(guildId);
                    }
                }, 8000);
            }
        }
        origServer(payload);
    };

    const origState = client.voice.onVoiceStateUpdate.bind(client.voice);
    client.voice.onVoiceStateUpdate = (payload) => {
        const guildId = payload.guild_id || payload.channel_id;
        // Only our own voice state carries the session_id we need.
        if (guildId && payload.user_id === client.user?.id) {
            if (!payload.channel_id) {
                // We actually left the channel — cached credentials are dead.
                latest.delete(guildId);
            } else if (payload.session_id) {
                const cur = latest.get(guildId) || {};
                cur.state = { ...payload };
                latest.set(guildId, cur);
            }
        }
        if (guildId && methodsByGuild.has(guildId) && payload.user_id === client.user?.id) {
            const buf = bufferFor(guildId);
            buf.state = payload;
            deliver(guildId);
        }
        origState(payload);
    };

    /**
     * Voice packets (op 4 join/leave) that could not be sent because the main
     * gateway shard was not READY at that moment.
     *
     * @discordjs/voice treats `sendPayload() === false` as AdapterUnavailable:
     * it puts the connection in "disconnected" and never retries by itself.
     * The old bridge returned false whenever the shard was reconnecting, so a
     * join issued during a shard reconnect was silently dropped and every
     * later play() timed out with "Koneksi voice belum siap".
     *
     * Queue the packet instead and flush it as soon as the shard is READY.
     */
    const pendingPayloads = new Map(); // guildId -> [data]

    function flushPending(guildId = null) {
        const ids = guildId ? [guildId] : [...pendingPayloads.keys()];
        for (const gid of ids) {
            const list = pendingPayloads.get(gid);
            if (!list || !list.length) continue;
            const shard = client.guilds.cache.get(gid)?.shard;
            if (!shard || shard.status !== SHARD_READY) continue;
            pendingPayloads.delete(gid);
            for (const data of list) {
                try { shard.send(data); } catch { continue; }
                if (data?.op === 4 && data?.d?.channel_id) {
                    setTimeout(() => { try { bridge.prime(gid); } catch {} }, 0);
                }
            }
        }
    }

    // The shard may not be in the cache yet at boot (guild not received) —
    // flush on every readiness transition, not just the first one.
    for (const ev of ["shardReady", "shardResume", "ready"]) {
        client.on(ev, () => flushPending());
    }

    const bridge = {
        /**
         * v14-style adapter creator for @discordjs/voice.
         *
         * `sendPayload` carries the gateway voice packets (op 4 = join /
         * leave voice state) over the MAIN gateway shard — exactly what the
         * stock discord.js adapter does.
         */
        adapterCreator(guildId) {
            return (methods) => {
                methodsByGuild.set(guildId, methods);
                return {
                    sendPayload: (data) => {
                        const s = client.guilds.cache.get(guildId)?.shard;
                        if (!s) return false;
                        if (s.status !== SHARD_READY) {
                            // Shard is reconnecting/resuming: keep the packet
                            // instead of reporting AdapterUnavailable (which
                            // @discordjs/voice never retries) and send it the
                            // moment the shard is READY again.
                            const list = pendingPayloads.get(guildId) || [];
                            list.push(data);
                            pendingPayloads.set(guildId, list);
                            return true;
                        }
                        s.send(data);
                        // Join (op 4 with a channel): if Discord already gave
                        // us voice credentials for this guild, prime the new
                        // connection right away. A handoff while still in the
                        // channel produces no fresh VOICE_SERVER_UPDATE.
                        if (data?.op === 4 && data?.d?.channel_id) {
                            setTimeout(() => { try { bridge.prime(guildId); } catch {} }, 0);
                        }
                        return true;
                    },
                    destroy: () => {
                        methodsByGuild.delete(guildId);
                        buffers.delete(guildId);
                        pendingPayloads.delete(guildId);
                    },
                };
            };
        },

        /** Last voice credentials Discord sent for this guild (or null). */
        getLatest(guildId) {
            const e = latest.get(guildId);
            if (!e?.state?.session_id || !e?.server?.token || !e?.server?.endpoint) return null;
            return { state: { ...e.state }, server: { ...e.server } };
        },

        /**
         * Replay cached credentials into the connection that just opened.
         * Only when both packets are known; the real packets still win later
         * (a fresh VOICE_SERVER_UPDATE reconfigures networking).
         */
        prime(guildId) {
            const methods = methodsByGuild.get(guildId);
            const e = latest.get(guildId);
            if (!methods || !e?.state?.session_id || !e?.server?.token || !e?.server?.endpoint) {
                return false;
            }
            try {
                methods.onVoiceStateUpdate(e.state);
                methods.onVoiceServerUpdate(e.server);
                return true;
            } catch {
                return false;
            }
        },

        /** Test/diagnostic helper: is a guild's voice handshake complete? */
        hasPending(guildId) {
            const buf = buffers.get(guildId);
            return !!(buf && (buf.state || buf.server));
        },
    };

    client.__sbmVoiceBridge = bridge;
    return bridge;
}

/**
 * Convenience accessor used by the engines: returns the bridge for a client,
 * installing it on first use.
 */
function adapterCreatorFor(client, guildId) {
    const bridge = installVoiceBridge(client);
    return bridge.adapterCreator(guildId);
}

module.exports = { installVoiceBridge, adapterCreatorFor };
