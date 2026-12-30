"use strict";

const { BaseEngine } = require("./base");

/**
 * `poru.resolve` throws the useless
 * "Cannot create property 'loadType' on string '<html>…'" when a node sits
 * behind a reverse proxy that answers with an HTML error page instead of JSON.
 * Surface the real cause instead.
 */
async function safeResolve(poru, payload) {
    let res;
    try {
        res = await poru.resolve(payload);
    } catch (e) {
        const msg = String(e?.message || e);
        if (/Cannot create property 'loadType'|<html|Unexpected token|is not valid JSON/i.test(msg)) {
            throw new Error("Node Lavalink membalas halaman error (bukan JSON) — node sedang down atau dibatasi");
        }
        if (/No nodes are available/i.test(msg)) {
            throw new Error("Lavalink node terputus — sambungkan ulang: Pengaturan → Koneksi → Hubungkan ke Voice, atau Simpan Lavalink untuk konek ulang");
        }
        throw e;
    }
    if (!res || typeof res !== "object" || typeof res.loadType !== "string") {
        throw new Error("Node Lavalink membalas data yang tidak valid — coba lagi atau ganti node");
    }
    return res;
}

class LavalinkEngine extends BaseEngine {
    /**
     * Sources whose tracks are metadata only on a node without mirroring
     * configured: lavasrc hands back a valid `encoded` string, Lavalink accepts
     * updatePlayer, then never sends one audio frame. Verified against the
     * production node — Spotify resolves, plays nothing, position stays 0.
     */
    static METADATA_ONLY_SOURCES = new Set(["spotify", "applemusic", "deezer", "tidal", "qobuz", "yandexmusic", "jiosaavn"]);

    constructor({ poru, guildId } = {}) {
        super();
        this.name = "lavalink";
        this.poru = poru;
        this.guildId = guildId;

        this._listenersWired = false;
        this._trackEnded = false;
        this._activePlayer = null;
        this._onTrackEnd = null;
        this._onQueueEnd = null;
        this._onTrackError = null;
        this._onTrackStuck = null;
        this._onPlayerTrackEnd = null;
        this._onPlayerTrackError = null;
        this._onPlayerTrackStuck = null;
    }

    // Reasons that mean *we* ended the track (skip / play-now / jump / stop),
    // not that it finished. They must never be reported as an end: the latch
    // below is one-shot, so letting "replaced" through made the NEXT real end
    // invisible — music stopped with tracks still queued.
    static IGNORED_END_REASONS = new Set(["replaced", "cleanup", "stop"]);

    _emitEnd(reason = "finished") {
        if (LavalinkEngine.IGNORED_END_REASONS.has(reason)) return;
        if (this._trackEnded) return;
        this._trackEnded = true;
        this.emit("end", { reason });
    }

    _getPlayer() {
        return this.poru?.players?.get(this.guildId) || null;
    }

    /**
     * True when the Lavalink node runs on this machine, so `127.0.0.1:3434`
     * actually points at our HTTP stream. Public/remote nodes must never be
     * given a loopback URL — they would resolve it against their own host.
     */
    _isLocalNode() {
        const opts = this.poru?.nodes?.get?.("main")?.options || {};
        const host = String(opts.host || "").toLowerCase();
        if (process.env.STREAM_BASE_URL) return true; // explicit override wins
        return host === "127.0.0.1" || host === "localhost" || host === "::1";
    }

    /**
     * Resolve a library row through the node by its original URI (or by
     * "artist - title" when the row has none).
     *
     * This is what makes a track from History / Library playable at all: the
     * SQLite row stores metadata, not an encoded Lavalink track, so the node
     * has to look it up again.
     */
    _isMetadataOnly(track, trackRow) {
        const source = String(
            track?.info?.sourceName || trackRow?.source_name || ""
        ).toLowerCase();
        if (LavalinkEngine.METADATA_ONLY_SOURCES.has(source)) return true;
        // lavasrc also serves mirrored tracks under `identifier` schemes it owns.
        const uri = String(track?.info?.uri || trackRow?.uri || "");
        return /open\.spotify\.com|music\.apple\.com|deezer\.com|tidal\.com|qobuz\.com/i.test(uri);
    }

    /**
     * Resolve a playable stream for a metadata-only track.
     *
     * Spotify/Deezer/Apple rows carry metadata plus an `encoded` blob that only
     * describes the metadata — the node cannot stream it without mirroring
     * configured. Searching a source the node can decode is the only reliable
     * fallback, and it is what the dashboard shows anyway (title + artist).
     */
    async _mirrorToPlayable(track, trackRow) {
        const title = track?.info?.title || trackRow?.title || "";
        const artist = track?.info?.author || trackRow?.artist || trackRow?.author || "";
        const query = [artist, title].filter(Boolean).join(" ").trim()
            || title
            || track?.info?.uri
            || trackRow?.uri
            || "";
        if (!query) return null;

        for (const source of ["ytsearch", "scsearch"]) {
            try {
                const res = await safeResolve(this.poru, { query, source, requester: this.requester });
                if ((res.loadType === "search" || res.loadType === "track") && res.tracks?.length) {
                    const candidate = res.tracks[0];
                    if (candidate?.track && !this._isMetadataOnly(candidate, null)) return candidate;
                }
            } catch { /* try the next source */ }
        }
        return null;
    }

    async _resolveRemote(trackRow) {
        const uri = trackRow.uri || trackRow.identifier || "";
        const titleQuery = [trackRow.artist || trackRow.author, trackRow.title]
            .filter(Boolean).join(" - ");
        // Prefer the stored URL: it points at the exact video the user saved.
        const candidates = [uri, titleQuery].filter(Boolean);
        if (!candidates.length) {
            throw new Error(
                `Tidak bisa memutar "${trackRow.title || "Unknown"}": `
                + "baris perpustakaan tidak punya URI maupun judul"
            );
        }

        const errors = [];
        for (const query of candidates) {
            try {
                const res = await safeResolve(this.poru, { query, requester: this.requester });
                if (res.loadType === "track" && res.tracks?.length) return res.tracks[0];
                if (res.loadType === "search" && res.tracks?.length) return res.tracks[0];
                if (res.loadType === "playlist" && res.tracks?.length) return res.tracks[0];
                errors.push(`${query}: loadType=${res.loadType}`);
            } catch (e) {
                errors.push(`${query}: ${e.message}`);
            }
        }
        throw new Error(
            `Tidak bisa memutar "${trackRow.title || "Unknown"}" — node Lavalink gagal me-resolve `
            + `(${errors.join(" | ")})`
        );
    }

    /**
     * `_resolveRemote` with one retry for node hiccups.
     *
     * Public nodes answer with an HTML error page when they rate-limit, and
     * that arrives as an ordinary exception. A single short retry turns a
     * transient 502 into a playing track instead of a skipped one.
     */
    async _resolveWithRetry(trackRow) {
        try {
            return await this._resolveRemote(trackRow);
        } catch (e) {
            const msg = String(e?.message || e);
            if (!/halaman error|dibatasi|not connected|disconnected|tidak valid|gagal me-resolve/i.test(msg)) {
                throw e;
            }
            await new Promise((r) => setTimeout(r, 700));
            return this._resolveRemote(trackRow);
        }
    }

    _setupListeners(player) {
        if (this._listenersWired) return;

        // Wire Poru-level events (standard Poru architecture)
        if (this.poru && typeof this.poru.on === "function") {
            this._onTrackEnd = (p, track, data) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                const reason = data?.reason || track?.reason || "finished";
                this._emitEnd(reason);
            };

            this._onQueueEnd = (p) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                this._emitEnd("finished");
            };

            this._onTrackError = (p, track, data) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                const err = data?.exception || data || new Error("Lavalink track error");
                this.emit("error", err instanceof Error ? err : new Error(String(err?.message || err)));
            };

            this._onTrackStuck = (p, track, thresholdMs) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                this.emit("stuck", { thresholdMs, track });
            };

            this.poru.on("trackEnd", this._onTrackEnd);
            this.poru.on("queueEnd", this._onQueueEnd);
            this.poru.on("trackError", this._onTrackError);
            this.poru.on("trackStuck", this._onTrackStuck);
        }

        // Also wire player-level events if player is an EventEmitter (useful for isolated mocks)
        if (player && typeof player.on === "function" && player !== this.poru) {
            this._activePlayer = player;

            this._onPlayerTrackEnd = (track, data) => {
                const reason = (data && data.reason) || (track && track.reason) || "finished";
                this._emitEnd(reason);
            };

            this._onPlayerTrackError = (track, data) => {
                const err = (data && data.exception) || data || track || new Error("Lavalink track error");
                this.emit("error", err instanceof Error ? err : new Error(String(err?.message || err)));
            };

            this._onPlayerTrackStuck = (track, thresholdMs) => {
                this.emit("stuck", { thresholdMs, track });
            };

            player.on("trackEnd", this._onPlayerTrackEnd);
            player.on("trackError", this._onPlayerTrackError);
            player.on("trackStuck", this._onPlayerTrackStuck);
        }

        this._listenersWired = true;
    }

    _removeListeners() {
        if (!this._listenersWired) return;

        if (this.poru) {
            const remove = typeof this.poru.off === "function"
                ? this.poru.off.bind(this.poru)
                : typeof this.poru.removeListener === "function"
                    ? this.poru.removeListener.bind(this.poru)
                    : null;
            if (remove) {
                if (this._onTrackEnd) remove("trackEnd", this._onTrackEnd);
                if (this._onQueueEnd) remove("queueEnd", this._onQueueEnd);
                if (this._onTrackError) remove("trackError", this._onTrackError);
                if (this._onTrackStuck) remove("trackStuck", this._onTrackStuck);
            }
        }

        if (this._activePlayer) {
            const removeP = typeof this._activePlayer.off === "function"
                ? this._activePlayer.off.bind(this._activePlayer)
                : typeof this._activePlayer.removeListener === "function"
                    ? this._activePlayer.removeListener.bind(this._activePlayer)
                    : null;
            if (removeP) {
                if (this._onPlayerTrackEnd) removeP("trackEnd", this._onPlayerTrackEnd);
                if (this._onPlayerTrackError) removeP("trackError", this._onPlayerTrackError);
                if (this._onPlayerTrackStuck) removeP("trackStuck", this._onPlayerTrackStuck);
            }
            this._activePlayer = null;
        }

        this._listenersWired = false;
    }

    async play(trackRow, { volume, startMs } = {}) {
        if (!trackRow) {
            throw new Error("trackRow is required");
        }
        if (trackRow.source_type && trackRow.source_type !== "lavalink" && !trackRow.file_path) {
            throw new Error(`Unsupported source_type: ${trackRow.source_type}; LavalinkEngine requires source_type === 'lavalink'`);
        }

        const player = this._getPlayer();
        if (!player) {
            throw new Error(`No Poru player found for guild ${this.guildId}`);
        }

        this._setupListeners(player);
        this._trackEnded = false;
        // Set by this call only; the controller uses it to cache the encoded
        // blob so the next play needs no network resolve at all.
        this.lastResolvedEncoded = null;
        let mirrored = false;

        let track;
        if (trackRow.file_path) {
            // A downloaded file is only playable through Lavalink when the node
            // can reach this bot's HTTP stream. A remote/public node resolves
            // `127.0.0.1` to ITSELF, so the real fix there is to resolve the
            // original URI (YouTube etc.) instead of the dead loopback URL.
            // Only stream local files when the node is on this machine.
            const localNode = this._isLocalNode();
            if (!localNode) {
                track = await this._resolveRemote(trackRow);
            } else {
                const baseUrl = process.env.STREAM_BASE_URL || `http://127.0.0.1:${Number(process.env.WEB_PORT || 3434)}`;
                const streamUrl = `${baseUrl}/api/stream/${trackRow.id}`;
                let loaded = null;
                try {
                    const res = await safeResolve(this.poru, { query: streamUrl, requester: this.requester });
                    if (res && res.loadType === "track" && Array.isArray(res.tracks) && res.tracks.length) {
                        loaded = res.tracks[0];
                    }
                } catch (e) {
                    console.warn(`[lavalink] stream resolve failed (${streamUrl}): ${e.message}`);
                }
                track = loaded || await this._resolveRemote(trackRow);
            }
        } else if (trackRow.encoded || trackRow.track) {
            track = {
                track: trackRow.encoded || trackRow.track,
                info: {
                    title: trackRow.title || "Unknown",
                    author: trackRow.artist || trackRow.author || "Unknown",
                    length: trackRow.duration_ms || trackRow.duration || 0,
                    uri: trackRow.uri || "",
                    identifier: trackRow.identifier || "",
                    isSeekable: true,
                    isStream: false
                }
            };
        } else if (trackRow.info) {
            track = trackRow;
        } else {
            track = {
                info: {
                    title: trackRow.title || "Unknown",
                    author: trackRow.artist || trackRow.author || "Unknown",
                    length: trackRow.duration_ms || trackRow.duration || 0,
                    uri: trackRow.uri || "",
                    identifier: trackRow.identifier || ""
                }
            };
        }

        // Poru's Player.play() only calls updatePlayer() when the queued object
        // carries a base64 `track`. A row from the SQLite library is metadata
        // only; without resolving it here, play() resolves successfully while
        // Lavalink is never asked to play anything — the "pesan muncul tapi
        // tidak nyanyi" symptom.
        //
        // Resolving costs a round-trip to a node that may be rate-limiting, so
        // the controller caches the blob it gets back and later plays need no
        // network at all (see lastResolvedEncoded below).
        if (!track?.track) {
            track = await this._resolveWithRetry(trackRow);
        }

        if (!track?.track) {
            throw new Error(
                `Lavalink tidak bisa memutar "${trackRow.title || "Unknown"}": `
                + "tidak ada encoded track (resolve gagal atau node tidak mengembalikan lagu)"
            );
        }

        // A metadata-only track (Spotify & friends on a node without mirroring)
        // must be swapped for something the node can actually stream BEFORE it
        // is loaded. Otherwise updatePlayer succeeds, Lavalink sends no frames,
        // and the user gets "audio tidak keluar" for a perfectly healthy node.
        if (this._isMetadataOnly(track, trackRow)) {
            const mirror = await this._mirrorToPlayable(track, trackRow);
            if (!mirror?.track) {
                throw new Error(
                    `Tidak bisa memutar "${trackRow.title || track?.info?.title || "Unknown"}": `
                    + `sumber ${track?.info?.sourceName || trackRow.source_name || "?"} hanya metadata — `
                    + `node Lavalink tidak punya mirror/sumber lain yang bisa di-stream. `
                    + `Aktifkan mirroring di node, atau unduh lagunya untuk diputar offline.`
                );
            }
            console.log(
                `[lavalink] mirror ${track?.info?.sourceName || "?"} → ${mirror.info?.sourceName || "?"} `
                + `untuk "${trackRow.title || track?.info?.title || "?"}"`
            );
            track = mirror;
            mirrored = true;
        }

        // Play the track DIRECTLY through the node instead of pushing it onto
        // Poru's own player.queue.
        //
        // Poru's queue is a second scheduler running beside ours: every
        // engine.play() appended a track, and Poru replays those leftovers on
        // every TrackEndEvent regardless of what the controller wants. The tail
        // of a long session was a burst of tracks firing back to back, then
        // silence. One owner of the queue is enough — ours.
        const encoded = track.track;
        if (process.env.DEBUG_TRACK === "1") {
            console.log(
                `[lavalink] load "${trackRow.title || "?"}" → `
                + `${track.info?.title || "?"} | ${track.info?.identifier || "?"} | `
                + `${String(encoded || "").slice(0, 24)}… | session=${player.node?.sessionId || "?"}`
            );
        }
        if (player.node?.rest?.updatePlayer) {
            // Set the track BEFORE updatePlayer. Lavalink's TrackStartEvent
            // travels over the WebSocket and can arrive before the HTTP reply
            // resolves; Poru emits `trackStart` with `player.currentTrack`,
            // which was still null at that moment — the log showed
            // "Now playing: ?" and the dashboard briefly had no title.
            player.position = 0;
            player.isPlaying = true;
            player.paused = false;
            player.currentTrack = track;
            // Drop anything Poru queued earlier so it cannot replay later.
            if (player.queue) {
                try {
                    if (typeof player.queue.clear === "function") player.queue.clear();
                    player.queue.length = 0;
                } catch { /* best effort */ }
            }
            // `paused: false` is mandatory, not cosmetic. Lavalink keeps the
            // pause flag on the player, and this call only replaces the track:
            // if the player was paused before (pause button, or a stop/resume
            // race), EVERY later track loads fine, reports playing, and sends
            // zero audio frames. Measured cause of 317 "Audio tidak keluar"
            // stalls across 134 tracks on an otherwise healthy node.
            try {
                await player.node.rest.updatePlayer({
                    guildId: this.guildId,
                    data: { track: { encoded }, paused: false },
                });
            } catch (e) {
                // A cached encoded blob can go stale (video removed, node
                // rebuilt its source). Drop it and resolve once more instead of
                // skipping a track that is perfectly available.
                if (!trackRow.encoded) throw e;
                console.warn(`[lavalink] encoded cache ditolak node (${e.message}) — resolve ulang`);
                delete trackRow.encoded;
                this.lastResolvedEncoded = null;
                track = await this._resolveWithRetry(trackRow);
                player.currentTrack = track;
                await player.node.rest.updatePlayer({
                    guildId: this.guildId,
                    data: { track: { encoded: track.track }, paused: false },
                });
                mirrored = false;
            }
            // Remember what the node accepted so the controller can cache it.
            // Skipped for mirrored tracks: the blob belongs to a different
            // source than the row (Spotify row → YouTube audio), and caching it
            // would pin the row to a mirror that may not exist later.
            if (!mirrored) this.lastResolvedEncoded = track.track || null;
        } else if (typeof player.play === "function") {
            // Fallback for mocks / older Poru without a reachable rest client.
            if (player.queue && typeof player.queue.add === "function") {
                player.queue.add(track);
            } else if (Array.isArray(player.queue)) {
                player.queue.push(track);
            }
            await player.play();
        }

        if (typeof volume === "number" && typeof player.setVolume === "function") {
            await player.setVolume(volume);
        }

        if (startMs && startMs > 0) {
            if (typeof player.seek === "function") {
                await player.seek(startMs);
            } else if (typeof player.seekTo === "function") {
                await player.seekTo(startMs);
            }
        }
    }

    async pause() {
        const player = this._getPlayer();
        if (!player) return;
        if (typeof player.pause === "function") {
            await player.pause(true);
        }
    }

    async resume() {
        const player = this._getPlayer();
        if (!player) return;
        if (typeof player.resume === "function") {
            await player.resume();
        } else if (typeof player.pause === "function") {
            await player.pause(false);
        }
    }

    async stop() {
        const player = this._getPlayer();
        if (!player) return;
        if (typeof player.stop === "function") {
            await player.stop();
        } else if (typeof player.skip === "function") {
            await player.skip();
        }
    }

    async setVolume(volume) {
        const player = this._getPlayer();
        if (!player) return;
        if (typeof player.setVolume === "function") {
            await player.setVolume(volume);
        }
    }

    getPositionMs() {
        const player = this._getPlayer();
        if (!player) return 0;
        return typeof player.position === "number" ? player.position : 0;
    }

    /**
     * Authoritative position straight from the node.
     *
     * `getPositionMs()` returns Poru's cached `player.position`, which is only
     * as fresh as the last `playerUpdate` frame the node sent. That is fine for
     * a progress bar and useless for a stall check: a track that is buffering
     * and a node that has not spoken in six seconds look identical. This asks
     * the node itself, so "no audio" can be distinguished from "no news".
     *
     * Returns null when the node cannot be asked (no REST client, HTTP error,
     * unknown payload shape) — callers then fall back to the cached value.
     */
    async getLivePositionMs() {
        const player = this._getPlayer();
        const rest = player?.node?.rest;
        if (!rest || typeof rest.getAllPlayers !== "function") return null;
        try {
            const players = await rest.getAllPlayers();
            if (process.env.DEBUG_TRACK === "1") {
                const list = Array.isArray(players)
                    ? players.map((p) => ({
                        guildId: p?.guildId,
                        pos: p?.state?.position,
                        connected: p?.state?.connected,
                        ping: p?.state?.ping,
                        paused: p?.paused,
                        voice: p?.voice ? {
                            session: String(p.voice.sessionId || "").slice(0, 6),
                            channel: p.voice.channelId,
                            token: p.voice.token ? "yes" : "no",
                            endpoint: p.voice.endpoint ? "yes" : "no",
                        } : null,
                    }))
                    : players;
                console.log("[lavalink] getAllPlayers →", JSON.stringify(list));
            }
            if (!players) return null;
            const entry = Array.isArray(players)
                ? players.find((p) => p?.guildId === this.guildId)
                : players[this.guildId];
            const pos = entry?.state?.position;
            if (!Number.isFinite(pos)) return null;
            // Keep the cached copy in sync so the progress bar catches up too.
            player.position = pos;
            return pos;
        } catch {
            return null;
        }
    }

    async destroy({ leaveVoice = true } = {}) {
        this._removeListeners();
        const player = this._getPlayer();
        if (!player) return;
        if (player.queue) {
            try {
                if (typeof player.queue.clear === "function") {
                    player.queue.clear();
                }
                player.queue.length = 0;
            } catch {}
        }
        if (leaveVoice) {
            // Explicit Stop/Disconnect: Poru's destroy() sends the op-4 leave
            // so the bot actually leaves the voice channel.
            if (typeof player.stop === "function") {
                try { await player.stop(); } catch {}
            }
            if (typeof player.destroy === "function") {
                try { await player.destroy(); } catch {}
            }
            return;
        }
        // Engine handoff (Lavalink -> Local): detach the player and stop it on
        // the node WITHOUT sending op-4 leave. Poru's player.destroy() sends
        // channel_id:null, which makes the bot drop out of VC and fires the
        // auto-rejoin watchdog. The next engine joins the same channel, so the
        // bot never leaves.
        try { this.poru?.players?.delete?.(this.guildId); } catch {}
        try { player.isConnected = false; } catch {}
        const rest = player.node?.rest;
        if (rest?.destroyPlayer) {
            // Never let a slow/dead node block the handoff.
            await Promise.race([
                Promise.resolve(rest.destroyPlayer(this.guildId)).catch(() => {}),
                new Promise((r) => setTimeout(r, 1500)),
            ]);
        } else if (typeof player.stop === "function") {
            try { await player.stop(); } catch {}
        }
    }
}

module.exports = { LavalinkEngine };
