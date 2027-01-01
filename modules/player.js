"use strict";

const stateMod = require("./state");

// The PlayerController is the ONLY loop owner. These adapters remain as a
// compatibility fallback, but they must never call Poru's `player.setLoop()`:
// that starts a second internal scheduler which fights the controller's queue
// and replays tracks (the "loop QUEUE still broken" symptom).
const LOOP_LABELS = ["OFF", "TRACK", "QUEUE"];

function getLoop() { return stateMod.State.loop || 0; }

async function cycleLoop() {
    const next = (getLoop() + 1) % 3;
    stateMod.patch({ loop: next });
    return { mode: next, label: LOOP_LABELS[next] };
}

async function setLoop(mode) {
    const idx = Number(mode);
    if (!Number.isInteger(idx) || idx < 0 || idx > 2) {
        throw new Error("Invalid loop mode (0..2)");
    }
    stateMod.patch({ loop: idx });
    return { mode: idx, label: LOOP_LABELS[idx] };
}

// --- Search ---

/**
 * Wrap `poru.resolve` so a broken upstream node cannot poison the caller.
 *
 * Public/free Lavalink nodes sit behind reverse proxies that answer with an
 * HTML error page (502/500) instead of JSON. Poru feeds that string straight
 * into its Response class, producing the useless error
 * "Cannot create property 'loadType' on string '<html>…'".
 * Translate it into something a human can act on.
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
        // Poru throws "No nodes are available." when the only node's socket is
        // down. Say what the operator can act on, keep the raw reason.
        if (/No nodes are available/i.test(msg)) {
            throw new Error("Lavalink node terputus — sambungkan ulang: Pengaturan → Koneksi → Hubungkan ke Voice, atau Simpan Lavalink untuk konek ulang");
        }
        throw e;
    }
    // Some node versions return the raw body instead of a Response object.
    if (!res || typeof res !== "object" || typeof res.loadType !== "string") {
        throw new Error("Node Lavalink membalas data yang tidak valid — coba lagi atau ganti node");
    }
    return res;
}

// A public node can drop its WS for a second mid-request. Retry once before
// surfacing "not connected" — a transient blip must not look like a broken
// dashboard. (Auto-reconnect is disabled; a truly dead node stays dead.)
const RECONNECTABLE_ERROR = /not connected|disconnected|node.*lavalink|lavalink.*node|websocket/i;

// Stateless REST fallback for SEARCH only: when the connected node keeps
// answering `empty` (overloaded public node), resolve the query directly on a
// fallback node's REST API. The encoded track string is node-agnostic, so the
// result still plays through the connected node's player. Playback itself is
// never routed here — only loadtracks.
const SEARCH_FALLBACK_NODES = [
    { host: "lavalinkv4.serenetia.com", port: 443, password: "https://seretia.link/discord", secure: true },
    { host: "lavalink.naig.me", port: 443, password: "naig1229", secure: true },
    { host: "freelavalinkvinster.in", port: 443, password: "youshallnotpass", secure: true },
];

async function _searchViaFallbackRest(bareQuery, source = "ytsearch") {
    const identifier = `${source}:${bareQuery}`;
    // Node cadangan dari UI (settings.lavalink_nodes) lebih dulu, lalu daftar
    // default hardcoded. Semua diambil dari DB supaya "semua node bisa diatur
    // di UI" berlaku juga untuk failover search.
    let nodes = SEARCH_FALLBACK_NODES;
    try {
        const saved = require("./config").loadNodes();
        if (saved.length) nodes = [...saved, ...SEARCH_FALLBACK_NODES];
    } catch { /* config not wired */ }
    for (const node of nodes) {
        try {
            const base = `${node.secure ? "https" : "http"}://${node.host}:${node.port}`;
            const ctrl = AbortSignal.timeout(12000);
            const res = await fetch(`${base}/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
                headers: { Authorization: node.password },
                signal: ctrl,
            });
            if (!res.ok) continue;
            const data = await res.json();
            if (data?.loadType === "search" && Array.isArray(data.data) && data.data.length) {
                console.log(`[search] fallback ${node.host} mengembalikan ${data.data.length} hasil (node utama macet)`);
                return data.data;
            }
        } catch { /* try the next fallback node */ }
    }
    return null;
}
async function retryOnceOnNodeDrop(fn) {
    try {
        return await fn();
    } catch (e) {
        if (!RECONNECTABLE_ERROR.test(String(e?.message || e))) throw e;
        await new Promise((r) => setTimeout(r, 350));
        return fn();
    }
}

// The http source reports "Unknown title" for direct URLs (no ID3 read).
// Use the file name so /api/state and playbackError show something real.
function _fixUrlTitle(track, query) {
    if (!track || !track.info) return track;
    if (!/^https?:\/\//i.test(String(query || ""))) return track;
    const title = String(track.info.title || "").trim();
    if (title && !/^unknown( title)?$/i.test(title)) return track;
    try {
        let name = decodeURIComponent(new URL(query).pathname.split("/").filter(Boolean).pop() || "");
        name = name.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
        if (name) track.info.title = name;
    } catch {}
    return track;
}

async function _searchTracks(poru, query, requester, opts = {}) {
    const node = [...poru.nodes.values()].find((n) => n.isConnected);
    if (!node) throw new Error("Lavalink node terputus — sambungkan ulang: Pengaturan → Koneksi → Hubungkan ke Voice, atau Simpan Lavalink untuk konek ulang");

    let q = String(query || "").trim();
    if (/^https?:\/\//i.test(q)) {
        // pass URL as-is (YouTube, Spotify, SoundCloud links resolved by Lavalink plugins)
    } else {
        q = q.replace(/^(ytsearch|ytmsearch|spsearch|dzsearch|amsearch|scsearch):/i, "");
        if (!q) throw new Error("Empty query");
    }
    const res = await safeResolve(poru, { query: q, source: "ytsearch", requester });
    if (!res) throw new Error("Lavalink did not respond");
    if (res.loadType === "empty" || res.loadType === "error") {
        // Overloaded public nodes intermittently return `empty` for perfectly
        // valid queries (observed on millohost: same query succeeds seconds
        // later). Retry with a short backoff before giving up — a transient
        // empty is not "no results".
        for (let attempt = 1; attempt <= 3; attempt++) {
            await new Promise((r) => setTimeout(r, 500 * attempt));
            const retry = await safeResolve(poru, { query: q, source: "ytsearch", requester });
            if (retry && retry.loadType === "search" && retry.tracks?.length) return [retry.tracks[0]];
            if (retry && retry.loadType === "track") return [retry.tracks[0]];
            if (retry && retry.loadType === "playlist") return opts.all ? retry.tracks : [retry.tracks[0]];
        }
        // Node keeps answering empty: resolve on a fallback node's REST API.
        // The encoded string is node-agnostic, so it still plays here.
        const alt = await _searchViaFallbackRest(q, "ytsearch");
        if (alt?.length) return opts.all ? alt : [alt[0]];
        // YouTube is login-gated from this IP and intermittently answers empty
        // even for valid queries; SoundCloud search still works here. Last
        // resort before telling the user "No results".
        for (const src of ["scsearch", "ytmsearch"]) {
            const sc = await safeResolve(poru, { query: q, source: src, requester });
            if (sc && (sc.loadType === "search" || sc.loadType === "track") && sc.tracks?.length) {
                console.log(`[search] "${q}" dijawab kosong oleh ytsearch — pakai ${src}`);
                return opts.all ? sc.tracks : [sc.tracks[0]];
            }
        }
        throw new Error("No results");
    }
    if (res.loadType === "track") return [_fixUrlTitle(res.tracks[0], q)];
    // A text query resolves to N candidates. The dashboard user picks ONE —
    // returning a wall of near-duplicates is wrong. Keep `all` as an explicit
    // opt-in only for callers that truly want a playlist's full track list;
    // plain `search` responses are always trimmed to the best match.
    if (res.loadType === "search") return [res.tracks[0]];
    if (res.loadType === "playlist") return opts.all ? res.tracks : [res.tracks[0]];
    return [];
}

// --- Search with auto-source fallback (chat requests) ---
// Tries, in order: the query as-is (URLs pass through), then explicit
// search prefixes for sources the default search may miss. Returns ALL
// resolved tracks — playlists return their full track list.
// `opts.all` also keeps every search result instead of the single best match;
// autoplay needs the whole pool to choose from (and to reject duplicates).
async function _searchTracksAuto(poru, query, requester, extraSources = [], opts = {}) {
    const attempts = [];
    if (/^https?:\/\//i.test(query)) {
        attempts.push({ q: query, source: undefined });
    } else {
        const bare = String(query).replace(/^(ytsearch|ytmsearch|spsearch|dzsearch|amsearch|scsearch):/i, "").trim();
        attempts.push({ q: bare, source: "ytsearch" });
        for (const src of extraSources) {
            attempts.push({ q: bare, source: src });
        }
    }

    // Overloaded public nodes intermittently return `empty` for valid queries;
    // re-resolve each attempt with a short backoff so one flaky response does
    // not abort the whole auto-source chain.
    for (let retryNo = 0; retryNo < 2; retryNo++) {
        if (retryNo > 0) await new Promise((r) => setTimeout(r, 600 * retryNo));
        let lastError = null;
        for (const attempt of attempts) {
            const node = [...poru.nodes.values()].find((n) => n.isConnected);
            if (!node) throw new Error("Lavalink node terputus — sambungkan ulang: Pengaturan → Koneksi → Hubungkan ke Voice, atau Simpan Lavalink untuk konek ulang");
            try {
                const res = await safeResolve(poru, {
                    query: attempt.q,
                    ...(attempt.source ? { source: attempt.source } : {}),
                    requester,
                });
                if (!res || res.loadType === "empty" || res.loadType === "error") {
                    lastError = new Error("No results");
                    continue;
                }
                if (res.loadType === "track") return { tracks: [_fixUrlTitle(res.tracks[0], attempt.q)], playlistName: null };
                if (res.loadType === "search") {
                    return {
                        tracks: opts.all ? res.tracks : [res.tracks[0]],
                        playlistName: null,
                    };
                }
                if (res.loadType === "playlist") {
                    return { tracks: res.tracks, playlistName: res.playlist?.name || null };
                }
            } catch (e) {
                lastError = e;
            }
        }
        if (lastError && !/No results/i.test(String(lastError?.message || ""))) throw lastError;
    }
    // Every source answered empty: resolve on a fallback node's REST API.
    const bare = String(query).replace(/^(ytsearch|ytmsearch|spsearch|dzsearch|amsearch|scsearch):/i, "").trim();
    const alt = await _searchViaFallbackRest(bare, "ytsearch");
    if (alt?.length) return { tracks: opts.all ? alt : [alt[0]], playlistName: null };
    throw lastError || new Error("No results");
}

async function searchTracks(poru, query, requester, opts = {}) {
    return retryOnceOnNodeDrop(() => _searchTracks(poru, query, requester, opts));
}

async function searchTracksAuto(poru, query, requester, extraSources = [], opts = {}) {
    return retryOnceOnNodeDrop(() => _searchTracksAuto(poru, query, requester, extraSources, opts));
}

// --- queue-append vs start-fresh logic ---
async function enqueue(poru, query, requester, ensurePoru, joinVC, Runtime) {
    await ensurePoru();
    const tracks = await searchTracks(poru, query, requester);
    if (!tracks.length) throw new Error("No results from Lavalink");

    // Attach requester to all tracks.
    for (const tr of tracks) {
        if (tr && typeof tr === "object" && "info" in tr) tr.requester = requester;
    }
    const firstTrack = tracks[0];
    const firstInfo = firstTrack?.info || {};
    const isBatch = tracks.length > 1;

    if (!Runtime.guildId || !Runtime.channelId) {
        throw new Error("Set Guild ID & Voice Channel first (Settings → Connect)");
    }
    const player = poru.players.get(Runtime.guildId);
    if (!player) {
        await joinVC(Runtime.guildId, Runtime.channelId);
    }
    const p2 = poru.players.get(Runtime.guildId);
    if (!p2) throw new Error("Failed to create player");

    const hadAnythingPlaying = !!(p2.currentTrack || (p2.queue && p2.queue.length > 0));
    if (!hadAnythingPlaying) {
        // First track: start it directly. Remaining go to queue.
        p2.queue.add(firstTrack);
        try { await p2.play(); } catch (e) { console.error("enqueue play() failed:", e.message); }
        // If batch (playlist), queue the rest.
        for (let i = 1; i < tracks.length; i++) {
            p2.queue.add(tracks[i]);
        }
    } else {
        for (const tr of tracks) {
            p2.queue.add(tr);
        }
    }

    return {
        title: firstInfo.title || "Unknown",
        author: firstInfo.author || "Unknown",
        duration: firstInfo.length || 0,
        uri: firstInfo.uri || "",
        thumbnail: firstInfo.artworkUrl || (firstInfo.identifier ? `https://i.ytimg.com/vi/${firstInfo.identifier}/hqdefault.jpg` : ""),
        encoded: firstTrack?.track || "",
        requester,
        queued: hadAnythingPlaying,
        queuePosition: hadAnythingPlaying ? (p2.queue.length - tracks.length) : 0,
        playing: !hadAnythingPlaying,
        batch: isBatch ? tracks.length : undefined,
    };
}

async function skipTrack(poru, Runtime) {
    const p = poru.players.get(Runtime.guildId);
    if (!p) throw new Error("No active player");
    if (!p.currentTrack) throw new Error("Nothing is playing");
    const hadMore = (p.queue?.length || 0) > 0;
    await p.skip();
    // If queue is empty after skip, the player would loop on nothing. Force-stop
    // so position + state clear out cleanly.
    if (!hadMore) {
        try { await p.stop(); } catch {}
        stateMod.patch({ playing: null, queue: [], paused: false, position: 0 });
        return { ok: true, remaining: 0, ended: true };
    }
    // Sync state from player — the now-playing track has changed.
    const queue = [];
    if (p.currentTrack) queue.push(serializeTrack(p.currentTrack, Runtime, true));
    if (Array.isArray(p.queue)) for (const t of p.queue) queue.push(serializeTrack(t, Runtime, false));
    stateMod.patch({ playing: queue[0] || null, queue, paused: false, position: 0 });
    return { ok: true, remaining: p.queue?.length || 0, ended: false };
}

async function stopAll(poru, Runtime) {
    try {
        const p = poru.players.get(Runtime.guildId);
        if (p) {
            try { p.queue.length = 0; } catch {}
            try { await p.stop(); } catch {}
        }
    } catch { /* ignore */ }
    stateMod.patch({ playing: null, queue: [], paused: false, position: 0 });
}

async function togglePause(poru, Runtime) {
    const p = poru.players.get(Runtime.guildId);
    if (!p) throw new Error("No player");
    if (!p.currentTrack) throw new Error("Nothing is playing");
    if (p.isPlaying) await p.pause(true);
    else if (p.isPaused) await p.pause(false);
    return { paused: !!p.isPaused };
}

async function setVolume(poru, Runtime, v) {
    stateMod.patch({ volume: Math.max(0, Math.min(200, Number(v) || 0)) });
    const p = poru.players.get(Runtime.guildId);
    if (p) { try { await p.setVolume(stateMod.State.volume); } catch {} }
    return { volume: stateMod.State.volume };
}

async function removeAt(poru, Runtime, idx) {
    const p = poru.players.get(Runtime.guildId);
    if (!p) return { removed: 0 };
    if (idx === 0) throw new Error("Cannot remove the currently playing track — Use Stop");
    const realIdx = idx - 1;
    const upcoming = Array.isArray(p.queue) ? p.queue : [];
    if (realIdx < 0 || realIdx >= upcoming.length) throw new Error("Index out of range");
    upcoming.splice(realIdx, 1);
    return { removed: 1, remaining: upcoming.length };
}

async function clearQueue(poru, Runtime) {
    const p = poru.players.get(Runtime.guildId);
    if (!p) return { cleared: 0, kept: 1 };
    const upcoming = Array.isArray(p.queue) ? p.queue : [];
    const removed = upcoming.length;
    try { upcoming.length = 0; } catch {}
    return { cleared: removed, kept: p.currentTrack ? 1 : 0 };
}

// Returns the playback snapshot to send clients.
function getSnapshot(poru, Runtime) {
    const p = poru.players.get(Runtime.guildId);
    if (!p) return { playing: null, queue: [] };
    const queueSnap = [];
    if (p.currentTrack) {
        const cur = p.currentTrack;
        queueSnap.push(serializeTrack(cur, Runtime, true));
    }
    if (Array.isArray(p.queue)) {
        for (const t of p.queue) {
            queueSnap.push(serializeTrack(t, Runtime, false));
        }
    }
    return { playing: queueSnap[0] || null, queue: queueSnap };
}

function serializeTrack(track, Runtime, isCurrent) {
    const info = track?.info || {};
    return {
        title: info.title || "Unknown",
        author: info.author || "Unknown",
        duration: info.length || 0,
        uri: info.uri || "",
        thumbnail: info.artworkUrl || (info.identifier ? `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg` : ""),
        encoded: track?.track || "",
        requester: track?.requester?.tag || track?.requester || "—",
        isCurrent,
    };
}

function getPlayer(poru, Runtime) {
    return poru.players.get(Runtime.guildId) || null;
}

module.exports = {
    LOOP_LABELS,
    cycleLoop,
    setLoop,
    enqueue,
    searchTracks,
    searchTracksAuto,
    skipTrack,
    stopAll,
    togglePause,
    setVolume,
    removeAt,
    clearQueue,
    getSnapshot,
    getPlayer,
};
