"use strict";

const { BaseEngine } = require("./base");
const matching = require("../track-matching");
const ytdlp = require("../ytdlp-resolver");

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
     * Node identities whose youtube-source answered "This video requires
     * login" for every client. Process-wide (an engine object is recreated on
     * every reconnect) so the skip survives a voice reconnect. YouTube rows on
     * such a node go straight to yt-dlp: no TrackException round-trip.
     */
    static YOUTUBE_BLOCKED_NODES = new Set();
    static _blockedLoaded = false;

    /** Reload the persisted blocked-node list once per process (restart). */
    static _loadBlockedNodes() {
        if (LavalinkEngine._blockedLoaded) return;
        LavalinkEngine._blockedLoaded = true;
        try {
            const db = require("../database");
            const raw = db.getSetting("yt_blocked_nodes", "");
            for (const k of String(raw || "").split("\n")) {
                if (k.trim()) LavalinkEngine.YOUTUBE_BLOCKED_NODES.add(k.trim());
            }
        } catch { /* settings are best-effort */ }
    }

    /** Remember a node whose YouTube source is login-blocked, across restarts. */
    static markYoutubeBlocked(key) {
        if (LavalinkEngine.YOUTUBE_BLOCKED_NODES.has(key)) return;
        LavalinkEngine.YOUTUBE_BLOCKED_NODES.add(key);
        console.log(`[lavalink] node youtube login-blocked → ${key} (YouTube lewat yt-dlp)`);
        try {
            const db = require("../database");
            db.setSetting("yt_blocked_nodes", [...LavalinkEngine.YOUTUBE_BLOCKED_NODES].join("\n"));
        } catch { /* best-effort */ }
    }

    /**
     * Sources whose tracks are metadata only on a node without mirroring
     * configured: lavasrc hands back a valid `encoded` string, Lavalink accepts
     * updatePlayer, then never sends one audio frame. Verified against the
     * production node — Spotify resolves, plays nothing, position stays 0.
     */
    static METADATA_ONLY_SOURCES = new Set(["spotify", "applemusic", "deezer", "tidal", "qobuz", "yandexmusic", "jiosaavn"]);

    constructor({ poru, guildId, library = null, streamToken = null, nativeVerifyMs, nativePollMs } = {}) {
        super();
        this.name = "lavalink";
        this.poru = poru;
        this.guildId = guildId;
        this.library = library;
        this.streamToken = streamToken || process.env.STREAM_TOKEN || null;
        // How long to watch playback before deciding a node's native Spotify
        // stream really produces audio. Injectable so tests stay fast.
        this._nativeVerifyMs = Number(nativeVerifyMs ?? process.env.LAVALINK_NATIVE_VERIFY_MS ?? 7000);
        this._nativePollMs = Number(nativePollMs ?? process.env.LAVALINK_NATIVE_POLL_MS ?? 300);
        this._nodeInfo = null;
        this._nodeInfoFor = null;
        // Session id of a node that advertised native metadata mirroring but
        // never produced audio; skip the 7s probe on later tracks.
        this._nativeMirrorFailedFor = null;

        this._listenersWired = false;
        this._trackEnded = false;
        // Row currently loaded, kept for the yt-dlp direct-URL fallback.
        this._currentRow = null;
        this._directFallbackTried = false;
        this._directFallbackInFlight = false;
        this._directFallbackRecovered = false;
        this._recoveredAt = 0;
        this._fallbackGen = 0;
        // startMs of the current play() call. The yt-dlp fallback swaps the
        // track underneath us and must resume HERE, not at 0: a stall reload
        // at 210 s was restarting the song because resumeAt only honoured a
        // user pause.
        this._pendingStartMs = 0;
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
     * True when the track comes from a metadata-only provider (Spotify,
     * Apple Music, Deezer, …) or its URI points at one. Such a track may be
     * playable natively if the node mirrors it (verified at playback time) or
     * must be matched to a playable source via `_findMirror`.
     */
    _isMetadataSource(track, trackRow) {
        const source = String(
            track?.info?.sourceName || trackRow?.source_name || ""
        ).toLowerCase();
        if (matching.isMetadataSourceName(source)) return true;
        const uri = String(track?.info?.uri || trackRow?.uri || "");
        return matching.isMetadataUri(uri);
    }

    async _getNodeInfo(player) {
        const rest = player?.node?.rest;
        const key = player?.node?.sessionId || "node";
        if (this._nodeInfo && this._nodeInfoFor === key) return this._nodeInfo;
        if (!rest || typeof rest.get !== "function") return null;
        try {
            const info = await rest.get("/v4/info");
            if (info && typeof info === "object") {
                this._nodeInfo = info;
                this._nodeInfoFor = key;
                return info;
            }
        } catch { /* node did not answer /v4/info */ }
        return null;
    }

    _nodeAdvertisesSource(info, sourceName) {
        const want = String(sourceName || "").toLowerCase().replace(/_/g, "");
        if (!want) return false;
        const list = Array.isArray(info?.sourceManagers) ? info.sourceManagers : [];
        return list.some((s) => String(s || "").toLowerCase().replace(/_/g, "") === want);
    }

    /**
     * Watch the player for real progress after loading a metadata track.
     * `updatePlayer` returning 200 only means the node accepted the command;
     * a node that only has metadata answers OK and sends zero frames. Position
     * moving is the only proof the native mirror actually streams audio.
     */
    async _verifyPlaybackProgress(player) {
        const timeout = Math.max(0, Number(this._nativeVerifyMs) || 0);
        const poll = Math.max(1, Number(this._nativePollMs) || 300);
        const deadline = Date.now() + timeout;
        let lastLiveCheck = 0;
        for (;;) {
            const cached = typeof player?.position === "number" ? player.position : 0;
            if (cached >= 500) return true;
            const now = Date.now();
            if (now - lastLiveCheck >= Math.max(1000, poll * 4)) {
                lastLiveCheck = now;
                try {
                    const live = await this.getLivePositionMs();
                    if (Number.isFinite(live) && live >= 500) return true;
                } catch { /* node has no live-position endpoint */ }
            }
            if (now >= deadline) return false;
            await new Promise((r) => setTimeout(r, Math.min(poll, Math.max(1, deadline - Date.now()))));
        }
    }

    _mappingToTrack(mapping) {
        if (!mapping?.encoded) return null;
        return {
            track: mapping.encoded,
            info: {
                title: mapping.title || "Unknown",
                author: mapping.author || "Unknown",
                length: mapping.length || 0,
                uri: mapping.uri || "",
                identifier: mapping.identifier || "",
                sourceName: mapping.source || "youtube",
                isSeekable: true,
                isStream: false,
            },
        };
    }

    /**
     * Find a playable mirror for a metadata-only track.
     *
     * Queries ISRC first (when known), then ytmsearch / ytsearch / scsearch.
     * Every candidate is scored on title similarity, artist match and duration
     * difference; remixes/covers/live/sped-up variants and >5 s duration
     * mismatches are rejected. When nothing passes this throws a clear error —
     * playing the wrong song is worse than failing.
     */
    async _findMirror(track, trackRow, original) {
        const queries = matching.buildSearchQueries(original);
        const candidates = [];
        for (const { source, query } of queries) {
            try {
                const res = await safeResolve(this.poru, { query, source, requester: this.requester });
                if (res && Array.isArray(res.tracks) && res.tracks.length) {
                    candidates.push(...res.tracks.slice(0, 10));
                }
            } catch { /* try the next source */ }
            if (candidates.length >= 30) break;
        }

        const { best, scored } = matching.pickBestCandidate(original, candidates);
        if (!best) {
            const tried = scored.slice(0, 3).map((s) =>
                `"${s.candidate?.info?.title || "?"}" (${s.verdict.reason || "ditolak"})`);
            throw new Error(
                `Tidak menemukan versi yang cocok untuk "${original.title || trackRow?.title || "Unknown"}"`
                + `${original.artistRaw ? ` — ${original.artistRaw}` : ""}: `
                + `tidak ada mirror/sumber lain yang lolos`
                + `${tried.length ? ` [${tried.join("; ")}]` : ""}`
            );
        }

        const info = best.candidate.info || {};
        if (trackRow?.id && typeof this.library?.saveMapping === "function") {
            try {
                this.library.saveMapping(trackRow.id, {
                    source: info.sourceName || "",
                    identifier: info.identifier || "",
                    uri: info.uri || "",
                    encoded: best.candidate.track,
                    title: info.title || "",
                    author: info.author || "",
                    length: info.length || 0,
                    score: Number(best.verdict.score.toFixed(4)),
                });
            } catch { /* mapping cache is best-effort */ }
        }

        console.log(
            `[lavalink] mirror ${track?.info?.sourceName || trackRow?.source_name || "?"} → ${info.sourceName || "?"} `
            + `untuk "${original.title || "?"}" → "${info.title || "?"}" `
            + `(skor ${best.verdict.score.toFixed(2)}, `
            + `Δdurasi ${best.verdict.durationDiff === null ? "?" : `${Math.round(best.verdict.durationDiff / 1000)}s`})`
        );
        return best.candidate;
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

        const original = matching.extractOriginal(null, trackRow);
        const errors = [];
        for (const query of candidates) {
            const isUrl = /^https?:\/\//i.test(query);
            try {
                const res = await safeResolve(this.poru, { query, requester: this.requester });
                if (res.loadType === "track" && res.tracks?.length) return res.tracks[0];
                if (res.loadType === "playlist" && res.tracks?.length) return res.tracks[0];
                if (res.loadType === "search" && res.tracks?.length) {
                    if (isUrl) return res.tracks[0];
                    // Text search: take the candidate that actually matches the
                    // row's title/artist/duration, never blindly tracks[0].
                    const { best } = matching.pickBestCandidate(original, res.tracks);
                    if (best) return best.candidate;
                    errors.push(`${query}: tidak ada kandidat yang cocok`);
                    continue;
                }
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
                // loadFailed: the node could not actually play it (YouTube
                // bot-check / SoundCloud HLS). One direct-URL retry via yt-dlp
                // before the controller treats the song as dead. Lavalink sends
                // trackError AND trackEnd(loadFailed) for the same failure, so
                // both events must be swallowed while the retry is in flight —
                // otherwise the second one advances the queue and kills the song.
                if (reason === "loadFailed" && this._directFallbackTried) return;
                if (reason === "loadFailed") {
                    this._startDirectFallback(reason);
                    return;
                }
                if (this._isRecoveryNoise()) return;
                this._emitEnd(reason);
            };

            this._onQueueEnd = (p) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                // Poru sends queueEnd right after a failed trackEnd (and again
                // when the retried track's own node-side failure lands). After a
                // direct-URL retry for this track the queue is still owned by
                // PlayerController — advancing here would start autoplay and
                // replace the song we just recovered.
                if (this._directFallbackTried && !this._trackEnded) return;
                this._emitEnd("finished");
            };

            this._onTrackError = (p, track, data) => {
                if (p?.guildId && p.guildId !== this.guildId) return;
                const err = data?.exception || data || new Error("Lavalink track error");
                const msg = String(err?.message || err);
                // YouTube/SoundCloud load failures are node-side and permanent on
                // this IP (bot-check / unparsable HLS). Retry the SAME song from a
                // direct yt-dlp media URL before giving up.
                if (/All clients failed|requires login|Did not detect any supported formats|Something broke when playing/i.test(msg)) {
                    // The Poru event message is only "(yts.version: …) All clients
                    // failed to load the item." — "requires login" sits in the cause.
                    // Either one means this node's youtube source is blocked —
                    // also when the row is a metadata row (Spotify) whose
                    // cached mapping points at YouTube: the failing client is
                    // this node's youtube-source either way.
                    if (/requires login|All clients failed/i.test(msg)) {
                        LavalinkEngine.markYoutubeBlocked(this._nodeKey());
                    }
                    if (this._directFallbackTried) return;
                    this._startDirectFallback(err instanceof Error ? err : new Error(String(msg)));
                    return;
                }
                if (this._isRecoveryNoise()) return;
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
                // Same guard as the Poru-level listener: the node reports a
                // load failure twice, and the second one must not advance the
                // queue while the direct-URL retry is playing.
                if (reason === "loadFailed" && this._directFallbackTried) return;
                if (reason === "loadFailed") {
                    this._startDirectFallback(reason);
                    return;
                }
                if (this._isRecoveryNoise()) return;
                this._emitEnd(reason);
            };

            this._onPlayerTrackError = (track, data) => {
                const err = (data && data.exception) || data || track || new Error("Lavalink track error");
                const msg = String(err?.message || err);
                if (/All clients failed|requires login|Did not detect any supported formats|Something broke when playing/i.test(msg)) {
                    // The Poru event message is only "(yts.version: …) All clients
                    // failed to load the item." — "requires login" sits in the cause.
                    // Either one means this node's youtube source is blocked —
                    // also when the row is a metadata row (Spotify) whose
                    // cached mapping points at YouTube: the failing client is
                    // this node's youtube-source either way.
                    if (/requires login|All clients failed/i.test(msg)) {
                        LavalinkEngine.markYoutubeBlocked(this._nodeKey());
                    }
                    if (this._directFallbackTried) return;
                    this._startDirectFallback(err instanceof Error ? err : new Error(String(msg)));
                    return;
                }
                if (this._isRecoveryNoise()) return;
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
        this._currentRow = trackRow;
        this._directFallbackTried = false;
        this._directFallbackInFlight = false;
        this._directFallbackRecovered = false;
        this._recoveredAt = 0;
        this._pendingStartMs = Math.max(0, Number(startMs) || 0);
        this.lastKnownPositionMs = this._pendingStartMs;
        this._fallbackGen += 1;
        // Set by this call only; the controller uses it to cache the encoded
        // blob so the next play needs no network resolve at all.
        this.lastResolvedEncoded = null;
        let mirrored = false;

        const metadataRow = this._isMetadataSource(null, trackRow);
        const originalFromRow = matching.extractOriginal(null, trackRow);

        // A previously accepted mirror mapping is authoritative: reuse it
        // before touching the network. Replays of the same row therefore play
        // the exact same song even if the node's search ranking changes.
        let mappedTrack = null;
        // The cached mapping points at YouTube; on a login-blocked node that
        // blob can never load — treat the cache as unusable and go to yt-dlp
        // before the node throws TrackException.
        let mappedYoutubeBlocked = false;
        if (metadataRow && trackRow?.id && typeof this.library?.getMapping === "function") {
            try {
                const mapping = this.library.getMapping(trackRow.id);
                mappedTrack = mapping ? this._mappingToTrack(mapping) : null;
                if (mappedTrack && this._isYoutubeBlockedNode()
                    && /youtube/i.test(String(mapping.source || mapping.uri || ""))) {
                    console.log(
                        `[lavalink] mapping cache dilewati (node youtube login-blocked): "${mapping.title}"`
                    );
                    mappedYoutubeBlocked = true;
                    mappedTrack = null;
                }
                if (mappedTrack) {
                    console.log(
                        `[lavalink] mapping cache: "${originalFromRow.title}" → "${mapping.title}" `
                        + `(skor ${mapping.score ?? "?"})`
                    );
                }
            } catch { mappedTrack = null; }
        }

        let track = mappedTrack || null;
        if (mappedTrack) mirrored = true;

        // The node's youtube-source is login-blocked (proven by an earlier
        // "This video requires login"): skip the resolve that is guaranteed to
        // throw and go straight to yt-dlp. Saves the TrackException + reload
        // round-trip on every single song.
        if (!track && (this._isDirectPrimaryRow(trackRow) || mappedYoutubeBlocked)) {
            try {
                await this._tryDirectFallback(this._fallbackGen, { verify: false });
                if (this._directFallbackRecovered) {
                    this._directFallbackTried = true;
                    if (typeof volume === "number" && typeof player.setVolume === "function") {
                        try { await player.setVolume(volume); } catch { /* best effort */ }
                    }
                    return;
                }
            } catch (e) {
                console.warn(`[lavalink] direct-primary gagal: ${e.message} — resolve normal`);
            }
        }

        if (!track) {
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
                    const streamUrl = `${baseUrl}/api/stream/${trackRow.id}`
                        + `${this.streamToken ? `?token=${encodeURIComponent(this.streamToken)}` : ""}`;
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
            if (!track?.track) {
                track = await this._resolveWithRetry(trackRow);
            }
        }

        if (!track?.track) {
            throw new Error(
                `Lavalink tidak bisa memutar "${trackRow.title || "Unknown"}": `
                + "tidak ada encoded track (resolve gagal atau node tidak mengembalikan lagu)"
            );
        }

        const original = matching.extractOriginal(track, trackRow);
        const metadataSource = metadataRow || this._isMetadataSource(track, trackRow);

        // Play the track DIRECTLY through the node instead of pushing it onto
        // Poru's own player.queue (Poru's queue is a second scheduler).
        if (player.node?.rest?.updatePlayer) {
            const load = async (candidate) => {
                // Set the track BEFORE updatePlayer: TrackStartEvent can arrive
                // before the HTTP reply resolves and Poru emits it with
                // player.currentTrack (was null → "Now playing: ?").
                player.position = 0;
                player.isPlaying = true;
                player.paused = false;
                player.currentTrack = candidate;
                if (player.queue) {
                    try {
                        if (typeof player.queue.clear === "function") player.queue.clear();
                        player.queue.length = 0;
                    } catch { /* best effort */ }
                }
                // `paused: false` is mandatory: Lavalink keeps the pause flag on
                // the player and a paused player loads every later track but
                // sends zero audio frames.
                await player.node.rest.updatePlayer({
                    guildId: this.guildId,
                    data: { track: { encoded: candidate.track }, paused: false },
                });
            };

            if (metadataSource) {
                let loaded = false;
                if (mappedTrack) {
                    try {
                        await load(mappedTrack);
                        loaded = true;
                        mirrored = true;
                    } catch (e) {
                        // Stale mapping (video removed / node changed): drop it
                        // and resolve again from scratch.
                        console.warn(`[lavalink] mapping cache ditolak node (${e.message}) — resolve ulang`);
                        try { this.library?.deleteMapping?.(trackRow.id); } catch {}
                        mirrored = false;
                    }
                }
                if (!loaded) {
                    const sourceKey = String(track?.info?.sourceName || trackRow.source_name || "").toLowerCase();
                    const nodeKey = player?.node?.sessionId || "node";
                    const info = await this._getNodeInfo(player);
                    let nativeOk = false;
                    if (this._nodeAdvertisesSource(info, sourceKey)
                        && this._nativeMirrorFailedFor !== nodeKey) {
                        await load(track);
                        nativeOk = await this._verifyPlaybackProgress(player);
                        if (nativeOk) {
                            console.log(`[lavalink] native mirror ${sourceKey} → "${original.title}" (posisi bergerak)`);
                        } else {
                            this._nativeMirrorFailedFor = nodeKey;
                            console.warn(`[lavalink] native ${sourceKey} tidak menghasilkan audio untuk "${original.title}" — cari mirror`);
                        }
                    }
                    if (!nativeOk) {
                        const mirror = await this._findMirror(track, trackRow, original);
                        track = mirror;
                        mirrored = true;
                        await load(track);
                    }
                }
                // Metadata rows never cache their encoded blob in tracks.encoded:
                // a native blob is node-specific and a mirror blob belongs to a
                // different source. Consistency is owned by track_mappings.
                this.lastResolvedEncoded = null;
            } else {
                try {
                    await load(track);
                } catch (e) {
                    // A cached encoded blob can go stale (video removed, node
                    // rebuilt its source). Drop it and resolve once more instead
                    // of skipping a track that is perfectly available.
                    if (!trackRow.encoded) throw e;
                    console.warn(`[lavalink] encoded cache ditolak node (${e.message}) — resolve ulang`);
                    delete trackRow.encoded;
                    this.lastResolvedEncoded = null;
                    track = await this._resolveWithRetry(trackRow);
                    await load(track);
                    mirrored = false;
                }
                if (!mirrored) this.lastResolvedEncoded = track.track || null;
            }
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

    /** True while the yt-dlp direct-URL retry is running for this track. */
    isRecovering() {
        return this._directFallbackInFlight === true;
    }

    /**
     * True once the direct-URL retry succeeded for the current track. Late
     * failure events from the abandoned original are noise: acting on them
     * re-loads the broken row and loops (position 0, "Now playing" twice).
     */
    _isRecoveryNoise() {
        return this._directFallbackRecovered === true;
    }

    /** Node identity, used to key per-node capability flags. */
    _nodeKey() {
        const n = this._getPlayer()?.node;
        return n?.restURL || n?.name || n?.sessionId || "node";
    }

    /** True when this node's youtube-source is known to be login-blocked. */
    _isDirectPrimaryRow(trackRow) {
        if (!this._isYoutubeBlockedNode()) return false;
        if (trackRow?.file_path) return false;
        return this._isYoutubeRow(trackRow);
    }

    _isYoutubeBlockedNode() {
        LavalinkEngine._loadBlockedNodes();
        return LavalinkEngine.YOUTUBE_BLOCKED_NODES.has(this._nodeKey());
    }

    _isYoutubeRow(trackRow) {
        const src = String(trackRow?.source_name || trackRow?.info?.sourceName || "").toLowerCase();
        const uri = String(trackRow?.uri || "");
        return src === "youtube" || /youtube\.com|youtu\.be/i.test(uri);
    }

    /**
     * One-shot: true the first time it is asked after a successful retry, so
     * the stall watchdog can restart its window exactly once. Repeat calls must
     * not re-trigger, or the watchdog would reset itself forever.
     */
    /** ms timestamp when the current track was recovered via a direct URL (0 = never). */
    recoveredAtMs() {
        return this._directFallbackRecovered ? (this._recoveredAt || 0) : 0;
    }

    /**
     * Start the direct-URL retry once per track. While it runs, further
     * failure events for the same track are ignored — the controller must not
     * advance the queue until the retry itself has failed.
     */
    _startDirectFallback(rootErr) {
        if (this._directFallbackTried) return;
        this._directFallbackTried = true;
        this._directFallbackInFlight = true;
        this._startedAt = Date.now();
        const gen = this._fallbackGen;
        const isErr = rootErr instanceof Error;
        this._tryDirectFallback(gen)
            .then(() => { if (gen === this._fallbackGen) this._directFallbackInFlight = false; })
            .catch((e) => {
                if (gen !== this._fallbackGen) return; // a newer play() took over
                this._directFallbackInFlight = false;
                console.warn(`[lavalink] direct-url fallback gagal: ${e.message}`);
                if (isErr) this.emit("error", rootErr);
                else this._emitEnd(rootErr || "loadFailed");
            });
    }

    /**
     * Retry the current song from a direct media URL produced by yt-dlp.
     *
     * Lavalink's YouTube source is login-blocked from this host and its
     * SoundCloud source cannot parse SoundCloud's HLS formats, but a direct
     * media URL (http source) streams fine — verified position advances.
     */
    async _tryDirectFallback(gen, { verify = true } = {}) {
        const row = this._currentRow;
        const player = this._getPlayer();
        if (!row || !player?.node?.rest?.updatePlayer) return;
        // Title-first: the dashboard row's title already names the song, and
        // prepending the artist duplicates it ("Tulus TULUS - Monokrom …")
        // which scsearch1 then matches to the wrong track.
        const title = String(row.title || "").trim();
        const query = (title && !/^unknown/i.test(title) ? title : "")
            || [row.artist || row.author, row.title].filter(Boolean).join(" ").trim()
            || "";
        if (!query) throw new Error("Baris tidak punya judul untuk di-resolve");
        const hit = await ytdlp.resolveAudioUrl(query);
        if (!hit?.url) throw new Error(`yt-dlp tidak menemukan audio untuk "${query}"`);

        let loaded = null;
        try {
            const res = await safeResolve(this.poru, { query: hit.url, requester: this.requester });
            if (res?.loadType === "track" && res.tracks?.length) loaded = res.tracks[0];
        } catch (e) {
            console.warn(`[lavalink] direct url resolve gagal: ${e.message}`);
        }
        if (!loaded) throw new Error("Node tidak bisa memuat URL langsung dari yt-dlp");
        // A skip / new play happened while yt-dlp was running: that track is
        // gone. Pushing this one now would hijack the new song.
        if (gen !== this._fallbackGen || this._currentRow !== row) return;

        // The user may have pressed pause while yt-dlp was resolving. Swapping
        // the track underneath them must not clear the pause flag or lose the
        // position they paused at — recovery follows the user, not the other
        // way around.
        const wasPaused = player.paused === true || player.isPaused === true;
        // Resume where the caller asked us to start: after a stall reload the
        // controller passes the frozen position as startMs, and the original
        // (YouTube) track dies immediately before seek() ran — without this the
        // recovered track restarted at 0.
        const pending = Math.max(0, Number(this._pendingStartMs) || 0);
        this._pendingStartMs = 0;
        const resumeAt = Math.max(
            wasPaused ? Math.max(0, Number(player.position) || 0) : 0,
            pending
        );
        // The player's position is only as fresh as the last playerUpdate; the
        // fallback load itself restarts the track, so take the request value.
        if (pending > 0) player.position = pending;

        // The http source reports "Unknown title"/"Unknown artist"; keep the
        // song name the user asked for in the dashboard.
        try {
            if (loaded.info) {
                if (row.title) loaded.info.title = row.title;
                if (row.artist || row.author) loaded.info.author = row.artist || row.author;
            }
        } catch { /* info may be frozen */ }

        console.log(`[lavalink] direct-url fallback → "${row.title || hit.title}" (${hit.file})`);
        // The downloaded file's real duration can be far shorter than the
        // library row's metadata (F3: row said 20 min, file was 214 s). Cache
        // it so the watchdog reads the real end instead of reloading forever.
        if (Number.isFinite(hit.durationMs) && hit.durationMs > 0) {
            this._fallbackDurationMs = hit.durationMs;
        } else {
            this._fallbackDurationMs = 0;
        }
        player.position = resumeAt;
        player.isPlaying = !wasPaused;
        player.paused = wasPaused;
        player.currentTrack = loaded;
        // `paused` must mirror the user: a paused player that gets `paused:false`
        // here would start the recovered track behind the user's back.
        await player.node.rest.updatePlayer({
            guildId: this.guildId,
            data: {
                track: { encoded: loaded.track },
                paused: wasPaused,
                ...(resumeAt > 0 ? { position: resumeAt } : {}),
            },
        });
        this.lastResolvedEncoded = null;
        this._directFallbackRecovered = true;
        this._recoveredAt = Date.now();
        // Verify the node really switched: a stale voice session answers OK and
        // sends no frames, and the watchdog needs to know recovery "succeeded"
        // only when position actually moves.
        if (!wasPaused && verify) {
            // The http fallback stream needs an extra second or two to ship its
            // first frames on a busy node — the 7 s native verify produced a
            // false "belum bergerak" warning on songs that then played fine
            // (QA F5). Give the fallback its own, longer window.
            const prevVerify = this._nativeVerifyMs;
            this._nativeVerifyMs = Math.max(prevVerify, 10000);
            let moving = false;
            try {
                moving = await this._verifyPlaybackProgress(player);
            } finally {
                this._nativeVerifyMs = prevVerify;
            }
            if (!moving) console.warn(`[lavalink] fallback "${row.title}" dimuat tapi posisi belum bergerak`);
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
        // Fire and forget: the dashboard must not wait 3 s for the check, and
        // a slow node would otherwise make the resume button feel broken.
        this._resumeVerify = this._verifyResumed(player).catch(() => {});
    }

    /**
     * After a resume the node can answer 200 to `paused:false` and still send
     * no audio frames (long pause -> stale stream). Nothing noticed until the
     * 15 s stall watchdog fired. Watch the live position for a few seconds and
     * if it does not move re-issue `paused:false` (no seek: a laggy playerUpdate
     * must not rewind audible audio) so recovery happens in ~4 s.
     */
    async _verifyResumed(player, timeoutMs = 3000) {
        const rest = player?.node?.rest;
        if (!rest?.updatePlayer) return; // mocks / no REST client: nothing to ask
        const pausedAt = Math.max(0, Number(player.position) || 0);
        // A track that never reached a real position (pausedAt 0 / stuck) is
        // not a "stale pause flag": re-issuing paused:false against it just
        // re-arms a dead stream, and the controller's stall watchdog must own
        // recovery instead (QA F1: this fired 3x at pos 0 before fallback).
        if (pausedAt <= 0) return;
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const live = await this.getLivePositionMs();
            if (live === null) return; // node cannot be asked: leave it to the watchdog
            if (live > pausedAt + 100) return; // moving: resume really worked
            if (Date.now() >= deadline) break;
            await new Promise((r) => setTimeout(r, 600));
        }
        console.warn(`[lavalink] resume tidak bergerak (pos ${pausedAt}) — kirim ulang paused:false`);
        try {
            await rest.updatePlayer({ guildId: this.guildId, data: { paused: false } });
        } catch { /* watchdog still covers a node that refuses */ }
    }

    async stop() {
        this.cancelPending();
        const player = this._getPlayer();
        if (!player) return;
        if (typeof player.stop === "function") {
            await player.stop();
        } else if (typeof player.skip === "function") {
            await player.skip();
        }
    }

    /**
     * Invalidate any yt-dlp fallback still resolving for the current track.
     * Without this a stop() that lands while the fallback awaits yt-dlp lets
     * the stale resolve call updatePlayer afterwards and restart playback on
     * a player the user already stopped (QA: stop 200, playing back at t=10 s).
     */
    cancelPending() {
        this._fallbackGen += 1;
        this._currentRow = null;
        this._directFallbackInFlight = false;
        this._directFallbackTried = false;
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
        // The live-position poller refreshes this between Poru's ~5 s
        // playerUpdate frames so the dashboard advances smoothly.
        const polled = Number(this.lastKnownPositionMs) || 0;
        const cached = typeof player.position === "number" ? player.position : 0;
        return Math.max(polled, cached);
    }

    /**
     * Length the node reports for the track it actually has loaded.
     *
     * After the yt-dlp fallback this is the downloaded file's duration (e.g.
     * 218618 ms), while the library row still says 1211000 ms. The watchdog
     * uses this to tell "finished" from "stalled".
     */
    getLoadedDurationMs() {
        // After a yt-dlp fallback the loaded http track's metadata length is
        // authoritative (often 0), so prefer the resolved file's real duration.
        const fb = Number(this._fallbackDurationMs) || 0;
        if (fb > 0) return fb;
        const player = this._getPlayer();
        const len = Number(player?.currentTrack?.info?.length) || 0;
        return len > 0 ? len : 0;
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
