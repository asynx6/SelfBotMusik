"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");

const LOOP_MODES = {
    OFF: 0,
    TRACK: 1,
    QUEUE: 2
};

/**
 * Drop already-played items once this many have piled up.
 *
 * `_skipForward` / `next` only advance `currentIndex`; nothing ever removes the
 * consumed entries, so the array grows for the whole uptime of the process.
 * Each state snapshot serializes the entire array (~240 B per track), which
 * turns a long autoplay session into megabytes of JSON per push, twice a
 * second — GC churn that never settles and RSS that keeps climbing.
 */
const QUEUE_COMPACT_THRESHOLD = 64;
// 100 = full scale. Lavalink's volume is a linear multiplier with no limiter,
// so sending more than this clips the samples.
const UNITY_VOLUME = 100;

function serializeTrack(item, isCurrent = false) {
    if (!item) return null;
    const track = item.track || item;
    const info = track.info || {};
    const rawReq = item.requester || track.requester || "—";

    const title = track.title || info.title || "Unknown";
    const author = track.artist || track.author || info.author || "Unknown";
    const duration = track.duration_ms ?? track.duration ?? info.length ?? 0;
    const uri = track.uri || info.uri || "";
    const thumbnail = track.cover_url
        || info.artworkUrl
        || (info.identifier ? `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg` : "")
        || (track.identifier ? `https://i.ytimg.com/vi/${track.identifier}/hqdefault.jpg` : "")
        || "";
    const encoded = track.encoded || track.track || "";

    let requester = "—";
    if (typeof rawReq === "string") {
        requester = rawReq;
    } else if (rawReq && typeof rawReq === "object") {
        requester = rawReq.tag || rawReq.username || "—";
    }

    return {
        id: track.id ?? null,
        title,
        author,
        duration,
        uri,
        thumbnail,
        encoded,
        downloaded: Boolean(track.file_path),
        requester,
        isCurrent: Boolean(isCurrent)
    };
}

class PlayerController extends EventEmitter {
    constructor({
        library,
        createLavalinkEngine,
        createLocalEngine,
        db,
        dataDir,
        getVoiceTarget,
        onIntentionalDisconnect,
        isLavalinkReady,
        isLocalLavalink,
        autoplayEnabled,
        loudness
    } = {}) {
        super();
        this.library = library || null;
        this.createLavalinkEngine = createLavalinkEngine || null;
        this.createLocalEngine = createLocalEngine || null;
        this.db = db || null;
        this.dataDir = dataDir || null;
        this.getVoiceTarget = getVoiceTarget || null;
        this.onIntentionalDisconnect = onIntentionalDisconnect || null;
        this.isLavalinkReady = isLavalinkReady || null;
        // True when the Lavalink node runs on THIS machine (127.0.0.1/localhost)
        // and can therefore fetch our /api/stream/:id. A remote/public node
        // cannot reach loopback, so a downloaded file must play from disk via
        // LocalEngine instead of being re-resolved from YouTube.
        this.isLocalLavalink = typeof isLocalLavalink === "function" ? isLocalLavalink : () => false;
        this.autoplayEnabled = autoplayEnabled !== false; // default: true
        this.loudness = loudness || null;
        this._onTrackEndAutoplay = null; // returns one prepared track (pure)
        this._onAutoplayPrefetch = null; // fills the autoplay buffer in advance

        this.queue = [];
        this.currentIndex = -1;
        this.currentEngine = null;
        this.currentEngineType = null;
        this.volume = 100;
        this.loop = LOOP_MODES.OFF;
        this.paused = false;
        // Frozen position while paused (null = not paused).
        this._pausedAtMs = null;
        // A pause pressed while /api/play is still resolving (search + fallback
        // take seconds) runs IMMEDIATELY — no play transition is queued yet —
        // and the later playCurrent() would overwrite it with paused:false.
        // The flag carries the request into playCurrent instead.
        this._pauseRequested = false;
        this.lastError = null;
        // `lastError` is a persistent record of the last failure (tests and
        // audit rely on it). `currentError` is the copy the dashboard shows;
        // it is cleared as soon as a track plays successfully.
        this.currentError = null;

        this._stopping = false;
        // Stall watchdog timer: proves audio actually flows (see _startStallWatchdog).
        this._stallTimer = null;
        // Generation counter: a reload starts a new watchdog, and the old
        // interval must not keep acting on the track it was created for.
        this._stallGen = 0;
        // The queue entry the retry budget below belongs to. A reload re-enters
        // playCurrent() with the SAME entry, so comparing references is what
        // separates "same track, retrying" from "next track, fresh budget".
        this._stallTrackRef = null;
        // How many times the current track was reloaded after a stall. Reset on
        // every new track; one reload recovers a transient node hiccup without
        // silently burning through the queue.
        this._stallRetries = 0;
        // Autoplay candidates that failed to load in a row (bounded retry so a
        // book of dead links cannot spin forever).
        this._autoplayRetries = 0;
        // Guards against two track-switch triggers running at once (see _wireEngineListeners).
        this._switching = false;
        // Polls the node for a fresh position (~2 s) so the dashboard advances
        // smoothly instead of jumping in 5 s Poru-update steps (F5).
        this._livePosTimer = setInterval(() => {
            if (this.paused || !this.currentEngine || !this._livePosTimer) return;
            void Promise.resolve(this.currentEngine.getLivePositionMs?.())
                .then((v) => {
                    if (!this.paused && Number.isFinite(v) && v > 0) {
                        this.currentEngine.lastKnownPositionMs = v;
                        this._emitState();
                    }
                })
                .catch(() => {});
        }, 2000);
        if (this._livePosTimer.unref) this._livePosTimer.unref();
        // Serializes engine handoffs (see _activateEngine).
        this._engineChain = null;
        // Serializes track transitions (skip/next/jump/playNow/stop/stall):
        // rapid skip clicks, track-end events and the stall watchdog must
        // never run playCurrent() concurrently.
        this._transitionChain = null;
        // Manual skips currently queued/in-flight. A natural "end" event that
        // lands in this window belongs to the track being skipped — advancing
        // for both would skip two tracks for one click.
        this._pendingSkips = 0;
    }

    /**
     * Run a track transition exclusively. Every entry point that may change
     * the current track goes through here; internal helpers (playCurrent,
     * _skipForward, _stopInternal) assume they already hold the lock.
     */
    _runTransition(fn) {
        const next = (this._transitionChain || Promise.resolve()).then(fn, fn);
        this._transitionChain = next.catch(() => {});
        // Expose "busy" so the dashboard can show a loading state while a
        // play/skip/stop transition resolves (search can take seconds on a
        // busy node) instead of a frozen UI the user thinks is stuck.
        // Only the LAST transition clears it: comparing the token avoids an
        // older transition's finally() clearing the flag of a newer one.
        this._busyToken = (this._busyToken || 0) + 1;
        const token = this._busyToken;
        this._busy = true;
        next.finally(() => {
            if (this._busyToken !== token) return;
            this._busy = false;
            // The snapshot must be re-broadcast or the dashboard keeps the
            // last "loading: true" frame it received.
            try { this._emitState(); } catch { /* best effort */ }
        }).catch(() => {});
        return next;
    }

    _hasLocalFile(track) {
        if (!track?.file_path) return false;
        const fullPath = path.isAbsolute(track.file_path)
            ? track.file_path
            : path.join(this.dataDir || "", "library", track.file_path);
        return fs.existsSync(fullPath);
    }

    _resolveEngineType(track) {
        if (!track) return null;

        const lavalinkReady = typeof this.createLavalinkEngine === "function"
            && (!this.isLavalinkReady || this.isLavalinkReady());
        const hasFile = this._hasLocalFile(track);

        // A downloaded file is a local resource. Only a node on this machine
        // can stream it over http://127.0.0.1 — a remote/public node resolves
        // loopback against ITSELF, so routing a downloaded track there silently
        // turns "offline playback" into another YouTube resolve (and stalls
        // when that node cannot stream). Play from disk via LocalEngine unless
        // the node is local.
        if (hasFile) {
            if (lavalinkReady && this.isLocalLavalink()) return "lavalink";
            return "local";
        }

        // Online-only track: Lavalink is the only engine that can fetch it.
        if (lavalinkReady) return "lavalink";

        return null;
    }

    setAutoplayProvider(providerFn) {
        this._onTrackEndAutoplay = typeof providerFn === "function" ? providerFn : null;
    }

    /** Called (fire-and-forget) while a track plays, so candidates are ready. */
    setAutoplayPrefetcher(prefetchFn) {
        this._onAutoplayPrefetch = typeof prefetchFn === "function" ? prefetchFn : null;
    }

    /** Map a dashboard queue index (0 = current) to the internal array index. */
    fromUiIndex(index) {
        const i = Number(index);
        if (!Number.isInteger(i)) return i;
        return this.currentIndex >= 0 ? this.currentIndex + i : i;
    }

    /**
     * Activate an engine, destroying the previous one only when the type
     * actually changes. Keeping the same engine is what keeps the bot inside
     * the voice channel across skip / track-end.
     *
     * Serialized: a fast double-click on "next" can start a second handoff
     * while the first one is still awaiting destroy/create; both would destroy
     * and create engines at once and leave an orphan voice connection. The
     * chain makes the second call wait and then re-check the engine type.
     */
    _activateEngine(targetType) {
        const run = async () => {
            if (this.currentEngineType === targetType) return;

            this.onIntentionalDisconnect?.(true);
            try {
                if (this.currentEngine) {
                    // Handoff, not a disconnect: the outgoing engine must NOT send
                    // an op-4 leave. A leave makes the bot visibly drop out of the
                    // channel, fires voiceStateUpdate, and triggers the auto-rejoin
                    // watchdog mid-switch (the "rejoin every time I change song"
                    // report). The incoming engine joins the same channel instead.
                    await this.currentEngine.destroy({ leaveVoice: false });
                    this.currentEngine = null;
                    this.currentEngineType = null;
                }

                // Prefer the latest voice target so a fresh LocalEngine connects
                // to the channel the user actually selected.
                const vt = typeof this.getVoiceTarget === "function" ? this.getVoiceTarget() : null;
                const newEngine = targetType === "local"
                    ? await this.createLocalEngine({ channelId: vt?.channelId })
                    : await this.createLavalinkEngine();

                if (!newEngine) throw new Error(`Failed to instantiate ${targetType} engine`);

                this.currentEngine = newEngine;
                this.currentEngineType = targetType;
                this._wireEngineListeners(newEngine);
            } finally {
                // Genuine drops after the handoff must trigger auto-rejoin again.
                this.onIntentionalDisconnect?.(false);
            }
        };
        const next = (this._engineChain || Promise.resolve()).then(run, run);
        this._engineChain = next.catch(() => {});
        return next;
    }

    _logAudit(event, detail) {
        if (this.db && typeof this.db.prepare === "function") {
            try {
                this.db.prepare("INSERT INTO audit_log (ts, event, detail) VALUES (?, ?, ?)").run(
                    Date.now(),
                    event,
                    detail ? String(detail).slice(0, 500) : null
                );
            } catch {}
        }
    }

    /**
     * Measure the current track's loudness in the background so the NEXT
     * playback of it is levelled.
     *
     * Deliberately does NOT re-apply the volume: nudging the gain while the
     * track is already playing is audible as "suara tiba-tiba besar lalu
     * kecil". The cached LUFS feeds `effectiveVolume()` on the next play.
     */
    _measureLoudness(track) {
        if (!this.loudness || !track || typeof this.loudness.measure !== "function") return;
        if (this.loudness.enabled === false) return;
        if (this.loudness.getCached?.(track) !== null) return; // already known
        // Measuring is not free: an un-downloaded track spawns yt-dlp + ffmpeg
        // and pulls up to 45 s of audio through them. Starting that in the same
        // tick as playback put a decoder on the same box right when the user
        // pressed play, which is felt as a sluggish dashboard. Give playback a
        // head start, and skip the work entirely if the user moved on.
        const timer = setTimeout(() => {
            if (this.queue[this.currentIndex]?.track !== track) return;
            Promise.resolve()
                .then(() => this.loudness.measure(track))
                .then(() => { /* cached only; never touch the live volume */ })
                .catch(() => {});
        }, 8000);
        if (typeof timer.unref === "function") timer.unref();
    }

    /**
     * Persist the encoded track the node accepted, so the next play of this row
     * needs no network resolve. Best effort: a failure here must never affect
     * playback.
     */
    _cacheEncoded(track, encoded) {
        if (!track?.id || !encoded || track.encoded === encoded) return;
        track.encoded = encoded;
        try { this.library?.attachEncoded?.(track.id, encoded); } catch { /* best effort */ }
    }

    _recordPlay(track) {
        if (!track) return;
        const now = Date.now();
        if (this.library && typeof this.library.recordPlay === "function") {
            try { return this.library.recordPlay(track); } catch {}
        }
        if (this.db && typeof this.db.prepare === "function") {
            try {
                if (track.id) {
                    this.db.prepare("UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE id = ?").run(now, track.id);
                    this.db.prepare("INSERT INTO history (track_id, played_at, ms_played) VALUES (?, ?, 0)").run(track.id, now);
                } else if (track.source_key) {
                    this.db.prepare("UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE source_key = ?").run(now, track.source_key);
                }
            } catch {}
        }
    }

    _wireEngineListeners(engine) {
        if (!engine || typeof engine.on !== "function") return;

        engine.on("end", async ({ reason } = {}) => {
            if (this._stopping || reason === "stop" || this.currentEngine !== engine) return;

            // `replaced` / `cleanup` mean Lavalink ended the track because WE
            // loaded another one (skip, play-now, jump). Advancing the queue
            // again here double-advances: press skip once and the next track is
            // skipped too, which cascades through the whole queue.
            // NOT here: the direct-url fallback replaces the track underneath a
            // paused player (engine keeps paused:true), so resetting paused on
            // "replaced" resumed a track the user paused — pause_long regressed.
            if (reason === "replaced" || reason === "cleanup") return;

            // A manual skip is already handling the advance; a natural end in
            // the same window must not advance a second time.
            if (this._pendingSkips > 0) return;

            // The track ended on its own (e.g. it finished while the user had
            // it paused). A stale paused flag would then leave the UI stuck in
            // pause with the next song already loaded.
            if (this.paused) {
                this.paused = false;
                this._pausedAtMs = null;
            }

            // Re-entrancy guard: trackEnd + watchdog + an explicit skip can all
            // land in the same tick. Only the first switch wins.
            if (this._switching) return;
            this._switching = true;
            try {
                await this.next();
            } finally {
                this._switching = false;
            }
        });

        engine.on("error", async (err) => {
            if (this._stopping || this.currentEngine !== engine) return;
            this.lastError = err;
            this.currentError = err;
            this._logAudit("track_error", err?.message || String(err));
            if (this._switching) return;
            this._switching = true;
            try {
                await this._skipForward(this.queue[this.currentIndex]);
            } finally {
                this._switching = false;
            }
        });

        engine.on("stuck", async (data) => {
            if (this._stopping || this.currentEngine !== engine) return;
            this.lastError = new Error("Track stuck in playback");
            this.currentError = this.lastError;
            this._logAudit("track_stuck", data ? JSON.stringify(data) : "Track stuck");
            if (this._switching) return;
            this._switching = true;
            try {
                await this._skipForward(this.queue[this.currentIndex]);
            } finally {
                this._switching = false;
            }
        });
    }

    _emitState() {
        const snap = this.getSnapshot();
        this.emit("state", snap);
        this.emit("change", snap);
    }

    enqueue(tracks, requester = "—") {
        return this._runTransition(() => this._enqueueInternal(tracks, requester));
    }

    async _enqueueInternal(tracks, requester = "—") {
        const list = Array.isArray(tracks) ? tracks : (tracks ? [tracks] : []);
        if (list.length === 0) {
            throw new Error("No tracks provided to enqueue");
        }

        const initialLength = this.queue.length;
        const wasPlaying = this.currentIndex >= 0 && this.currentIndex < initialLength && this.currentEngine !== null && !this._stopping;

        for (const track of list) {
            this.queue.push({ track, requester });
        }

        if (!wasPlaying) {
            this.currentIndex = initialLength;
            await this.playCurrent();
        } else {
            this._emitState();
        }

        const firstItem = this.queue[initialLength];
        const serialized = serializeTrack(firstItem, !wasPlaying);

        return {
            queued: wasPlaying,
            queuePosition: wasPlaying ? initialLength : 0,
            playing: !wasPlaying,
            batch: list.length > 1 ? list.length : undefined,
            track: serialized,
            ...serialized
        };
    }

    /**
     * "Putar Sekarang": start this selection immediately instead of appending
     * it to the end of the queue. The first selected track becomes the current
     * one (top of the dashboard queue); anything that was waiting stays behind
     * it, and the engine/voice session is reused so the bot never leaves VC.
     */
    playNow(tracks, requester = "Web") {
        return this._runTransition(() => this._playNowInternal(tracks, requester));
    }

    async _playNowInternal(tracks, requester = "Web") {
        const list = Array.isArray(tracks) ? tracks : (tracks ? [tracks] : []);
        if (!list.length) throw new Error("No tracks provided to play");

        // Nothing is playing: enqueue already starts playback immediately.
        if (!this.currentEngine || this.currentIndex < 0 || this.currentIndex >= this.queue.length) {
            return await this._enqueueInternal(list, requester);
        }

        const items = list.map((track) => ({ track, requester }));
        const insertAt = this.currentIndex + 1;
        this.queue.splice(insertAt, 0, ...items);
        this.currentIndex = insertAt;
        await this.playCurrent();

        const serialized = serializeTrack(this.queue[insertAt], true);
        return {
            queued: false,
            queuePosition: 0,
            playing: true,
            batch: list.length > 1 ? list.length : undefined,
            track: serialized,
            ...serialized,
        };
    }

    /**
     * Discard entries that have already finished playing and re-base
     * `currentIndex` to 0. Called before playback starts, which is the only
     * moment nothing needs to look back at earlier entries — `next()` resolves
     * its autoplay seed before calling into `playCurrent()`.
     */
    /**
     * Move the currently playing entry to the tail of the queue and keep the
     * index pointing at whatever is now in its place. Used by QUEUE loop so a
     * finished track reappears at the bottom of the dashboard list instead of
     * disappearing when `getSnapshot()` slices from `currentIndex`.
     */
    _rotateCurrentToEnd() {
        if (this.queue.length === 0) return;
        const idx = (this.currentIndex >= 0 && this.currentIndex < this.queue.length)
            ? this.currentIndex
            : 0;
        const [item] = this.queue.splice(idx, 1);
        this.queue.push(item);
        // Everything after `idx` shifted one slot left; the next track now
        // occupies the slot the rotated item used to fill.
        this.currentIndex = (idx >= this.queue.length - 1) ? 0 : idx;
    }

    _compactQueue() {
        if (this.currentIndex < QUEUE_COMPACT_THRESHOLD) return 0;
        if (this.currentIndex >= this.queue.length) return 0;

        const dropped = this.currentIndex;
        this.queue.splice(0, dropped);
        this.currentIndex = 0;
        return dropped;
    }

    async playCurrent({ startMs = 0 } = {}) {
        this._compactQueue();
        if (this.currentIndex < 0 || this.currentIndex >= this.queue.length) {
            await this._stopInternal();
            return;
        }

        const item = this.queue[this.currentIndex];
        // Fresh retry budget for a new entry. The reload path calls playCurrent()
        // again with the same entry, so its budget (and the fact it already
        // spent one reload) survives — which is exactly what we want.
        if (this._stallTrackRef !== item) {
            this._stallTrackRef = item;
            this._stallRetries = 0;
        }
        const targetType = this._resolveEngineType(item.track);

        if (!targetType) {
            const lavalinkReady = !this.isLavalinkReady || this.isLavalinkReady();
            const reason = (item.track && !item.track.file_path && !lavalinkReady)
                ? `Track online butuh Lavalink tapi tidak ada node Lavalink yang terhubung — `
                  + `atur Lavalink di Pengaturan, atau unduh lagunya untuk diputar offline`
                : `Tidak ada engine untuk lagu: ${item.track?.title || "Unknown"}`;
            this.lastError = new Error(reason);
            this.currentError = this.lastError;
            this._logAudit("track_skip", this.lastError.message);
            this._emitState();
            return await this._skipForward(item);
        }

        try {
            await this._activateEngine(targetType);

            try {
                await this.currentEngine.play(item.track, { volume: this.effectiveVolume(), startMs });
            } catch (err) {
                // A remote Lavalink node cannot reach /api/stream/:id and may
                // also fail to resolve by URL. A downloaded file is still
                // playable — fall back instead of skipping the track.
                if (targetType === "lavalink" && this._hasLocalFile(item.track)
                    && typeof this.createLocalEngine === "function") {
                    console.warn(`[player] Lavalink gagal: ${err.message} — fallback LocalEngine`);
                    await this._activateEngine("local");
                    await this.currentEngine.play(item.track, { volume: this.effectiveVolume(), startMs: 0 });
                } else {
                    throw err;
                }
            }

            // A pause that arrived while this play was resolving (no transition
            // was queued, _pauseInternal already ran and set the flag) must win
            // over the fresh paused:false — the user pressed pause after play.
            this.paused = false;
            this._pausedAtMs = null;
            if (this._pauseRequested) {
                this._pauseRequested = false;
                console.log("[player] pause tertunda selama resolve play — diterapkan setelah track dimuat");
                await this._pauseInternal();
            }
            // A successful play clears the banner. `lastError` stays as the
            // persistent record of the previous failure.
            this.currentError = null;
            this._autoplayRetries = 0;
            // Cache the blob the node accepted: the next play of this row is a
            // local lookup instead of a resolve that can fail on a busy node.
            this._cacheEncoded(item.track, this.currentEngine?.lastResolvedEncoded);
            this._recordPlay(item.track);
            // play() resolving is not proof of audio. Only position moving is.
            this._startStallWatchdog();

            // Levelling: measure this track (once ever, cached in SQLite) and
            // re-apply the volume once the real loudness is known. Runs after
            // playback starts so a slow measurement never delays the audio.
            this._measureLoudness(item.track);
            this._emitState();

            // Prepare similar candidates while this track plays, so an empty
            // queue never waits for a network search at track end.
            if (this.autoplayEnabled && this._onAutoplayPrefetch
                && this.currentIndex >= this.queue.length - 1) {
                Promise.resolve()
                    .then(() => this._onAutoplayPrefetch(item.track))
                    .catch((e) => console.warn("[autoplay] prefetch:", e.message));
            }
        } catch (err) {
            this.lastError = err;
            this.currentError = err;
            this._logAudit("track_error", err?.message || String(err));
            this._emitState();
            return await this._skipForward(item);
        }
    }

    // Skip past the current track, bypassing TRACK loop so an unplayable
    // track can't recurse playCurrent -> next -> playCurrent forever.
    // failedItem guards the QUEUE-loop wrap: if the wrap lands back on the
    // item that just failed (e.g. single-track queue), stop instead of looping.
    async _skipForward(failedItem = null) {
        if (this.queue.length === 0) {
            await this._stopInternal();
            return;
        }
        this.currentIndex++;
        if (this.currentIndex < this.queue.length) {
            await this.playCurrent();
        } else if (this.loop === LOOP_MODES.QUEUE) {
            if (failedItem && this.queue[0] === failedItem) {
                await this._stopInternal();
                return;
            }
            this.currentIndex = 0;
            await this.playCurrent();
        } else if (this.autoplayEnabled && this._onTrackEndAutoplay && failedItem
            && String(failedItem.requester || "").toLowerCase() === "autoplay"
            && this._autoplayRetries < 2) {
            // The autoplay pick itself failed to load (library rows with dead
            // YouTube links are common). Try another candidate instead of
            // ending playback on the first dud — bounded to 2 retries.
            this._autoplayRetries += 1;
            let nextTrack = null;
            try { nextTrack = await this._onTrackEndAutoplay(failedItem.track || null); } catch (e) {
                console.error("Autoplay error:", e.message);
            }
            if (nextTrack) {
                this.queue.push({ track: nextTrack, requester: "Autoplay" });
                this.currentIndex = this.queue.length - 1;
                await this.playCurrent();
                return;
            }
            await this._stopInternal();
        } else {
            this._autoplayRetries = 0;
            await this._stopInternal();
        }
    }

    next() {
        return this._runTransition(() => this._nextInternal());
    }

    async _nextInternal() {
        if (this.queue.length === 0) {
            await this._stopInternal();
            return;
        }

        if (this.loop === LOOP_MODES.TRACK) {
            await this.playCurrent();
            return;
        }

        if (this.loop === LOOP_MODES.QUEUE) {
            // ponytail: QUEUE loop is a ring, not an index wrap. The finished
            // item moves to the tail so the dashboard queue keeps showing every
            // track instead of silently dropping the ones already played.
            // Upgrade path: keep a `playedAt` stamp and sort by it if users ever
            // need the exact original order back.
            this._rotateCurrentToEnd();
            await this.playCurrent();
            return;
        }

        // loop OFF: an explicitly queued next track always wins over autoplay.
        const upcoming = this.currentIndex + 1;
        if (upcoming < this.queue.length) {
            this.currentIndex = upcoming;
            await this.playCurrent();
            return;
        }

        // Queue exhausted: consume a candidate that was prepared in advance.
        if (this.autoplayEnabled && this._onTrackEndAutoplay) {
            const lastTrack = this.queue[this.currentIndex]?.track || null;
            try {
                const nextTrack = await this._onTrackEndAutoplay(lastTrack);
                if (nextTrack) {
                    // Append exactly once. The old code called playNext() both
                    // here and inside the provider, duplicating every track and
                    // leaving the index pointing past the new item.
                    this.queue.push({ track: nextTrack, requester: "Autoplay" });
                    this.currentIndex = this.queue.length - 1;
                    await this.playCurrent();
                    return;
                }
            } catch (e) {
                console.error("Autoplay error:", e.message);
            }
        }
        await this._stopInternal();
    }

    /**
     * User-initiated skip ("next track"). Unlike `next()` (natural track end),
     * skip bypasses TRACK loop: pressing skip in TRACK loop must advance one
     * track instead of replaying the same song. The loop mode itself stays
     * TRACK and applies to the new track when it ends.
     */
    skip() {
        this._pendingSkips += 1;
        return this._runTransition(() => this._skipInternal())
            .finally(() => { this._pendingSkips = Math.max(0, this._pendingSkips - 1); });
    }

    async _skipInternal() {
        if (this.queue.length === 0) {
            await this._stopInternal();
            return { skipped: false };
        }

        if (this.loop === LOOP_MODES.QUEUE) {
            this._rotateCurrentToEnd();
            await this.playCurrent();
            return { skipped: true };
        }

        const upcoming = this.currentIndex + 1;
        if (upcoming < this.queue.length) {
            this.currentIndex = upcoming;
            await this.playCurrent();
            return { skipped: true };
        }

        // Last track: autoplay next (if enabled) or stop — never replay the
        // track the user just skipped.
        if (this.autoplayEnabled && this._onTrackEndAutoplay) {
            const lastTrack = this.queue[this.currentIndex]?.track || null;
            try {
                const nextTrack = await this._onTrackEndAutoplay(lastTrack);
                if (nextTrack) {
                    this.queue.push({ track: nextTrack, requester: "Autoplay" });
                    this.currentIndex = this.queue.length - 1;
                    await this.playCurrent();
                    return { skipped: true };
                }
            } catch (e) {
                console.error("Autoplay error:", e.message);
            }
        }
        await this._stopInternal();
        return { skipped: false };
    }

    jumpTo(index) {
        return this._runTransition(() => this._jumpToInternal(index));
    }

    async _jumpToInternal(index) {
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= this.queue.length) {
            throw new RangeError("Index out of range");
        }
        this.currentIndex = idx;
        await this.playCurrent();
    }

    /**
     * How long a track may sit at position ~0 before we call it stalled.
     *
     * `engine.play()` resolving only means the command was accepted — Lavalink
     * answers "OK" and then transmits nothing when the stream cannot be decoded
     * (SABR-only format, login-gated client, dead voice UDP). Position is the
     * only honest signal we have.
     *
     * The window must stay comfortably longer than the node's `playerUpdate`
     * cadence, measured at ~5 s on the public node. At 7 s a track that was
     * still buffering was indistinguishable from a dead one: the watchdog
     * reloaded a healthy song, which the listener hears as "awalnya bunyi,
     * lalu berhenti".
     */
    static STALL_TIMEOUT_MS = 15000;
    static STALL_POSITION_MS = 500;
    /**
     * Shorter window for a track that NEVER reached a real position.
     *
     * A track that started and then froze may still be buffering — 15 s
     * protects it from a false reload. But a track stuck at 0 ms from the
     * very first tick is not buffering: the node accepted it and ships no
     * frames (local-node voice race / dead stream). Waiting the full 15 s
     * here is what made the FIRST play after a restart silent for ~15 s
     * before the LocalEngine fallback kicked in (QA F1: TTFP 15-21 s on
     * every node). A never-started track gets 6 s, so recovery begins at
     * ~6 s instead of ~15 s while started tracks keep their 15 s window.
     */
    static STALL_FIRST_START_MS = 6000;

    _startStallWatchdog() {
        this._clearStallWatchdog();
        const startedAt = Date.now();
        const engine = this.currentEngine;
        // A reload starts a new watchdog; the old interval must not act on the
        // track it was created for.
        const gen = ++this._stallGen;
        let handling = false;
        // Last observed position and when it last moved. Position must KEEP
        // growing; standing still anywhere (0 or 1500 ms) is a stall.
        let lastPos = null;
        let lastProgressAt = startedAt;
        // Async body: a stalled track is reloaded once, which needs await.
        this._stallTimer = setInterval(async () => {
            if (handling) return;
            // Ignore stale timers from a previous track / engine / reload.
            // Must NOT clear here: `this._stallTimer` already points at the
            // NEW timer, and clearing it would silently disarm the watchdog
            // for the track that is actually playing.
            if (this._stopping || this.currentEngine !== engine || gen !== this._stallGen) {
                return;
            }
            // A pause the user asked for is not a stall. Give the full window
            // again after resume.
            if (this.paused) { lastProgressAt = Date.now(); return; }

            let pos = 0;
            try {
                pos = engine?.getPositionMs?.() || 0;
            } catch {
                pos = 0;
            }
            // The engine may be recovering this track itself (yt-dlp direct URL
            // resolve takes several seconds), and once it has recovered the
            // track started later than `startedAt` — restart the window instead
            // of counting the resolve time against playback.
            if (engine?.isRecovering?.()) return;
            const since = Math.max(startedAt, Number(engine?.recoveredAtMs?.()) || 0);
            if (since > lastProgressAt) lastProgressAt = since;
            // Progress, not a threshold: a track frozen at 1500 ms (buffer
            // decoded, then the stream died) is as silent as one frozen at 0.
            // Only a growing position proves frames are flowing, so any value
            // that stops moving for STALL_TIMEOUT_MS is a stall.
            if (lastPos === null) lastPos = pos;
            else if (pos > lastPos + 100) { lastPos = pos; lastProgressAt = Date.now(); }
            // A track that has never moved at all uses the shorter window:
            // "position is still 0" is not buffering, it is silence (see
            // STALL_FIRST_START_MS above). QA F1: first play after a restart
            // stayed silent ~15 s with the full window on every node.
            const windowMs = (pos <= PlayerController.STALL_POSITION_MS
                && lastProgressAt === startedAt)
                ? PlayerController.STALL_FIRST_START_MS
                : PlayerController.STALL_TIMEOUT_MS;
            if (Date.now() - lastProgressAt < windowMs) return;

            // Second opinion straight from the node. Poru's `player.position`
            // is only as fresh as the last playerUpdate it received, and on a
            // busy node that lags. Asking the node turns "our cache is empty"
            // into "the track really is silent" — the difference between a
            // reload that fixes playback and one that interrupts a good song.
            let live = null;
            handling = true;
            try {
                try { live = await engine?.getLivePositionMs?.(); } catch { live = null; }
                if (this._stopping || this.currentEngine !== engine || gen !== this._stallGen) return;
                // Live progress counts as progress — but a frozen position
                // (even above 500 ms) does not clear the watchdog; it is the
                // exact case we are hunting.
                if (Number.isFinite(live) && lastPos !== null && live > lastPos + 100) {
                    lastPos = live;
                    lastProgressAt = Date.now();
                    return;
                }

                const curItem = this.queue[this.currentIndex];
                // The end of the loaded file is not a stall. The library row's
                // duration comes from YouTube metadata and can be far longer
                // than the file the yt-dlp fallback downloaded (row 285: 1211 s
                // vs a 214 s m4a), and the node often sends no trackEnd at EOF —
                // so the watchdog fired at the last second and reloaded the
                // same finished track forever. Advance instead.
                const loadedMs = Number(engine?.getLoadedDurationMs?.()) || 0;
                const posNow = Number.isFinite(live) && live > 0 ? live : Number(lastPos) || 0;
                const frozenMs = Math.max(0, Math.round(posNow));
                if (loadedMs > 0 && frozenMs >= loadedMs - 8000) {
                    await this._runTransition(async () => {
                        if (this._stopping || this.paused) return;
                        if (this.currentEngine !== engine || gen !== this._stallGen) return;
                        if (this.currentIndex < 0 || this.queue[this.currentIndex] !== curItem) return;
                        this._clearStallWatchdog();
                        console.log(`[player] akhir track "${curItem?.track?.title || "Unknown"}" (pos ${frozenMs}/${loadedMs} ms) — lanjut`);
                        // Already inside _runTransition: next() would queue
                        // behind this same transition and deadlock.
                        await this._nextInternal();
                    });
                    return;
                }
                // Stall handling is a track transition too: a skip/stop/pause
                // that happened while we were waiting for the node must win.
                await this._runTransition(async () => {
                    if (this._stopping || this.paused) return;
                    if (this.currentEngine !== engine || gen !== this._stallGen) return;
                    if (this.currentIndex < 0 || this.queue[this.currentIndex] !== curItem) return;

                    this._clearStallWatchdog();
                    const title = curItem?.track?.title || "Unknown";
                    const frozenAt = Math.max(0, Math.round(Number(lastPos) || 0));
                    const err = new Error(
                        `Audio tidak keluar untuk "${title}" (posisi tetap ${frozenAt} ms selama `
                        + `${Math.round(PlayerController.STALL_TIMEOUT_MS / 1000)} detik) — `
                        + `node Lavalink menerima track tapi tidak mengirim frame audio`
                    );
                    this.lastError = err;
                    this.currentError = err;
                    this._logAudit("track_stalled", err.message);
                    this._emitState();
                    // Reload once before giving up on the track. A stalled player is
                    // usually a stale pause flag or a dropped stream on the node; a
                    // fresh updatePlayer with paused:false fixes both without losing
                    // the song the user actually asked for.
                    const curTrack = curItem?.track;
                    if (this._stallRetries < 1) {
                        this._stallRetries++;
                        // A downloaded file that is stalling through Lavalink (local
                        // node stream) is still on disk: play it directly instead of
                        // retrying the broken stream. This is the last line of defense
                        // for "lagu offline tidak berbunyi".
                        if (this.currentEngineType === "lavalink" && this._hasLocalFile(curTrack)
                            && typeof this.createLocalEngine === "function") {
                            console.log(`[player] stall — fallback LocalEngine untuk "${title}"`);
                            try {
                                await this._activateEngine("local");
                                await this.currentEngine.play(curTrack, { volume: this.effectiveVolume(), startMs: 0 });
                                this.paused = false;
                                this.currentError = null;
                                this._startStallWatchdog();
                                this._emitState();
                                return;
                            } catch (e2) {
                                console.warn(`[player] fallback LocalEngine gagal: ${e2.message}`);
                            }
                        }
                        // Resume from where it stopped: a full reload from 0
                        // made a mid-song hiccup restart the song (and re-resolve).
                        console.log(`[player] stall — reload sekali untuk "${title}" dari ${frozenAt} ms`);
                        try {
                            await this.playCurrent({ startMs: frozenAt });
                            return;
                        } catch (e2) {
                            console.warn(`[player] reload gagal: ${e2.message}`);
                        }
                    }
                    this._stallRetries = 0;
                    await this._skipForward(curItem);
                });
            } finally {
                handling = false;
            }
        }, 1000);
        // Never hold the process open for a timer.
        if (typeof this._stallTimer.unref === "function") this._stallTimer.unref();
    }

    _clearStallWatchdog() {
        if (this._stallTimer) {
            clearInterval(this._stallTimer);
            this._stallTimer = null;
        }
    }

    stop() {
        return this._runTransition(() => this._stopInternal());
    }

    async _stopInternal() {
        this._clearStallWatchdog();
        this._stopping = true;
        try {
            if (this.currentEngine && typeof this.currentEngine.stop === "function") {
                await this.currentEngine.stop();
            }
            // Keep the engine and its voice session alive. A natural queue end
            // must NOT make the bot leave the channel — only disconnect()
            // (Stop button / Disconnect) tears the voice connection down.
        } finally {
            this.currentIndex = -1;
            this.queue = [];
            this.paused = false;
            this._pausedAtMs = null;
            this._pauseRequested = false;
            this._stopping = false;
            this._emitState();
        }
    }

    /**
     * Tear down the active engine and, with it, the Discord voice session.
     *
     * The LocalEngine owns the real voice connection for offline playback, so
     * destroying the engine is what actually makes the bot leave the channel.
     * `stop()` alone is not enough: it silences playback but leaves the voice
     * connection open.
     */
    disconnect() {
        return this._runTransition(() => this._disconnectInternal());
    }

    async _disconnectInternal() {
        this._clearStallWatchdog();
        const engine = this.currentEngine;
        this.currentEngine = null;
        this.currentEngineType = null;
        if (engine && typeof engine.destroy === "function") {
            try { await engine.destroy(); } catch (e) {
                this._logAudit("engine_destroy_error", e?.message || String(e));
            }
        }
        this.currentIndex = -1;
        this.queue = [];
        this.paused = false;
        this.currentError = null;
        this._emitState();
    }

    /**
     * Pause/resume go through _runTransition so a pause pressed while a play
     * is still resolving (yt-dlp fallback takes 5-8 s) runs AFTER playCurrent
     * finishes. Otherwise playCurrent's `this.paused = false` overwrote the
     * user's pause 1.5-5 s later and the song started playing on its own.
     */
    pause() {
        // A pause/resume pressed while /api/play is still resolving arrives
        // with no play transition queued: _pauseInternal runs immediately and
        // the later playCurrent() would overwrite paused with false. Set
        // _pauseRequested BEFORE queueing so playCurrent honours it.
        //
        // ONLY while a transition is in flight. Setting it on an ordinary pause
        // (track already playing) left the flag true forever: the NEXT play
        // consumed it and instantly paused itself, so every song after a pause
        // sat at position 0 with no error — the "kadang mati, posisi mentok 0"
        // stall chain the harness kept reporting.
        if (this._busy) this._pauseRequested = true;
        return this._runTransition(() => this._pauseInternal());
    }

    resume() {
        return this._runTransition(() => this._resumeInternal());
    }

    async _pauseInternal() {
        // Capture the position BEFORE the pause command: the node keeps
        // advancing until it processes `paused:true`, and asking afterwards
        // (the old code) recorded a position up to a second late — which then
        // showed as "position advanced while paused".
        let before = null;
        try {
            const live = await this.currentEngine?.getLivePositionMs?.();
            before = Number.isFinite(live) ? live : (this.currentEngine?.getPositionMs?.() ?? null);
        } catch {
            before = this.currentEngine?.getPositionMs?.() ?? null;
        }
        if (this.currentEngine && typeof this.currentEngine.pause === "function") {
            await this.currentEngine.pause();
        }
        this.paused = true;
        this._pausedAtMs = Number.isFinite(before) ? before : (this.currentEngine?.getPositionMs?.() ?? null);
        console.log(`[player] paused at ${this._pausedAtMs ?? "?"} ms`);
        this._emitState();
        return { paused: this.paused };
    }

    async _resumeInternal() {
        const from = this._pausedAtMs;
        if (this.currentEngine && typeof this.currentEngine.resume === "function") {
            await this.currentEngine.resume();
        }
        // An explicit resume cancels any pending "pause when the play lands".
        this._pauseRequested = false;
        this.paused = false;
        this._pausedAtMs = null;
        console.log(`[player] resumed from ${from ?? "?"} ms`);
        this._emitState();
        return { paused: this.paused };
    }

    async togglePause() {
        // Nothing loaded (track died while paused, queue finished, engine gone):
        // flipping the flag only created a ghost pause the UI could never leave
        // — POST /api/pause answered {paused:true} with playing=null forever.
        const hasTrack = this.currentIndex >= 0
            && this.currentIndex < this.queue.length
            && !!this.currentEngine;
        if (!hasTrack) {
            if (this.paused) {
                this.paused = false;
                this._emitState();
            }
            return { paused: false, noop: true };
        }
        if (this.paused) {
            return await this.resume();
        } else {
            return await this.pause();
        }
    }

    async setVolume(vol) {
        const num = Number(vol);
        // Cap at 100: Lavalink's volume is a linear multiplier, so anything
        // above 100 is unclipped digital gain and sounds distorted. Older
        // clients could still post 200, so the ceiling lives here too.
        const clamped = Math.max(0, Math.min(100, Number.isNaN(num) ? 100 : num));
        this.volume = clamped;
        this._emitState();

        // Do NOT await the node here. One updatePlayer to a remote node costs a
        // full HTTPS round-trip (~250 ms measured), and every slider step paid
        // it: the user dragged, nothing happened, then the audio jumped. Apply
        // in the background and let a newer value replace an older one still in
        // flight, so a drag sends the latest value and nothing else.
        this._scheduleVolumeApply();
        return { volume: this.volume };
    }

    /**
     * Volume actually sent to the engine: user volume scaled by loudness
     * levelling, hard-capped at unity.
     *
     * The cap is the whole trick. Lavalink multiplies samples by this number
     * with no limiter, so >100 clips and sounds harsh/buzzy. Levelling is
     * therefore allowed to boost a quiet track only as far as the slider has
     * headroom: at volume 100 there is none (level-matched, no clipping), at
     * volume 60 the boost can use the missing 40%. Loud tracks are always
     * turned down, so the result is consistent loudness without distortion.
     */
    effectiveVolume() {
        const base = this.volume;
        const factor = this.loudness ? this.loudness.factorFor(this.queue[this.currentIndex]?.track) : 1;
        if (!Number.isFinite(factor) || factor <= 0) return base;
        const target = Math.round(base * factor);
        return Math.max(0, Math.min(UNITY_VOLUME, target));
    }

    _scheduleVolumeApply() {
        this._volumePending = true;
        if (this._volumeTimer) return;
        const run = async () => {
            this._volumeTimer = null;
            try {
                while (this._volumePending) {
                    this._volumePending = false;
                    const target = this.effectiveVolume();
                    if (process.env.DEBUG_VOLUME === "1") {
                        console.log(`[volume] slider=${this.volume} -> engine=${target}`);
                    }
                    if (this.currentEngine && typeof this.currentEngine.setVolume === "function") {
                        await this.currentEngine.setVolume(target);
                    }
                    // A value that arrived during the request is applied next.
                }
            } catch (err) {
                console.warn("[volume] apply failed:", err?.message || err);
            }
        };
        this._volumeTimer = setTimeout(run, 40);
        if (typeof this._volumeTimer.unref === "function") this._volumeTimer.unref();
    }

    setLoop(mode) {
        const idx = Number(mode);
        if (!Number.isInteger(idx) || idx < 0 || idx > 2) {
            throw new Error("Invalid loop mode (0..2)");
        }
        this.loop = idx;
        this._emitState();
        return { mode: this.loop };
    }

    cycleLoop() {
        const next = (this.loop + 1) % 3;
        return this.setLoop(next);
    }

    removeAt(index) {
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= this.queue.length) {
            throw new Error("Index out of range");
        }
        if (idx === this.currentIndex) {
            throw new Error("Cannot remove currently playing track");
        }
        const [removed] = this.queue.splice(idx, 1);
        if (idx < this.currentIndex) {
            this.currentIndex--;
        }
        this._emitState();
        return { removed: 1, remaining: this.queue.length, track: removed };
    }

    clearQueue() {
        let cleared = 0;
        if (this.currentIndex >= 0 && this.currentIndex < this.queue.length) {
            const currentItem = this.queue[this.currentIndex];
            cleared = this.queue.length - 1;
            this.queue = [currentItem];
            this.currentIndex = 0;
        } else {
            cleared = this.queue.length;
            this.queue = [];
            this.currentIndex = -1;
        }
        this._emitState();
        return { cleared, remaining: this.queue.length };
    }

    playNext(tracks, requester = "Web") {
        if (!tracks) return { added: 0 };
        const list = Array.isArray(tracks) ? tracks : [tracks];
        const valid = list.filter(Boolean);
        if (!valid.length) return { added: 0 };

        const items = valid.map((t) => ({ track: t, requester }));
        const insertPos = this.currentIndex >= 0 ? this.currentIndex + 1 : 0;
        this.queue.splice(insertPos, 0, ...items);

        if (this.currentIndex === -1) {
            this.currentIndex = 0;
            this._runTransition(() => this.playCurrent()).catch(() => {});
        }
        this._emitState();
        return { added: items.length, position: insertPos };
    }

    shuffle() {
        if (this.queue.length <= 1) return { shuffled: false, count: this.queue.length };

        // Keep currently playing track in place, shuffle the upcoming tracks
        const startIdx = this.currentIndex >= 0 ? this.currentIndex + 1 : 0;
        const upcoming = this.queue.slice(startIdx);

        // Fisher-Yates shuffle
        for (let i = upcoming.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [upcoming[i], upcoming[j]] = [upcoming[j], upcoming[i]];
        }

        this.queue = this.queue.slice(0, startIdx).concat(upcoming);
        this._emitState();
        return { shuffled: true, count: upcoming.length };
    }

    reorder(oldIndex, newIndex) {
        const from = Number(oldIndex);
        const to = Number(newIndex);
        if (!Number.isInteger(from) || !Number.isInteger(to)) {
            throw new Error("oldIndex and newIndex must be integers");
        }
        if (from < 0 || from >= this.queue.length || to < 0 || to >= this.queue.length) {
            throw new Error("Index out of bounds");
        }
        if (from === to) return { moved: false };

        // Can't move currently playing track
        if (from === this.currentIndex || to === this.currentIndex) {
            throw new Error("Cannot move to or from currently playing position");
        }

        const [item] = this.queue.splice(from, 1);
        this.queue.splice(to, 0, item);

        // Adjust currentIndex if affected
        if (from < this.currentIndex && to >= this.currentIndex) {
            this.currentIndex--;
        } else if (from > this.currentIndex && to <= this.currentIndex) {
            this.currentIndex++;
        }

        this._emitState();
        return { moved: true, from, to };
    }

    // True when the track with this library id is the currently playing item.
    isPlayingTrack(id) {
        if (this.currentIndex < 0 || this.currentIndex >= this.queue.length) return false;
        const cur = this.queue[this.currentIndex];
        return !!(cur && cur.track && cur.track.id !== undefined && Number(cur.track.id) === Number(id));
    }

    getSnapshot() {
        const currentItem = (this.currentIndex >= 0 && this.currentIndex < this.queue.length)
            ? this.queue[this.currentIndex]
            : null;

        let position = 0;
        if (this.paused && Number.isFinite(this._pausedAtMs)) {
            position = this._pausedAtMs;
        } else if (this.currentEngine && typeof this.currentEngine.getPositionMs === "function") {
            try {
                position = this.currentEngine.getPositionMs() || 0;
            } catch {
                position = 0;
            }
        }

        // The dashboard shows the current track plus what is coming up. Played
        // entries stay in the internal array (needed for QUEUE loop / history)
        // but must not accumulate in the UI list forever.
        const start = Math.max(0, this.currentIndex);
        const visibleQueue = this.queue.slice(start);

        return {
            playing: currentItem ? serializeTrack(currentItem, true) : null,
            queue: visibleQueue.map((item, idx) => serializeTrack(item, idx === 0 && !!currentItem)),
            paused: this.paused,
            volume: this.volume,
            loop: this.loop,
            position,
            // True while a play/skip/stop transition is resolving — the
            // dashboard shows a loading indicator instead of a frozen UI.
            loading: !!this._busy,
            // Surfaced to the dashboard so a track that could not play shows a
            // reason instead of silently disappearing.
            lastError: this.currentError ? String(this.currentError.message || this.currentError) : null
        };
    }

    async destroy() {
        if (this._livePosTimer) {
            clearInterval(this._livePosTimer);
            this._livePosTimer = null;
        }
        await this.stop();
        if (this.currentEngine && typeof this.currentEngine.destroy === "function") {
            try { await this.currentEngine.destroy(); } catch {}
            this.currentEngine = null;
            this.currentEngineType = null;
        }
        this.removeAllListeners();
    }
}

PlayerController.PlayerController = PlayerController;
PlayerController.serializeTrack = serializeTrack;
PlayerController.LOOP_MODES = LOOP_MODES;

module.exports = PlayerController;
