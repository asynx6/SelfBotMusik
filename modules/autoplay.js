"use strict";

/**
 * Autoplay with prefetch.
 *
 * Lavalink has no collaborative-filtering API, so "Spotify-like" here means:
 * seed from the track that is playing, ask the node for a *pool* of related
 * tracks, throw away anything that is the same song, then pick a varied set
 * (one per artist) and keep it ready while the current track finishes.
 *
 * The previous version failed in a very specific way: its queries contained the
 * seed title ("Artist - Title similar songs") and its scorer rewarded shared
 * title words. YouTube answers that with the same song from a different
 * uploader, which then outranked everything else — so autoplay played
 * "What If I Call", then "What If I Call (Lyric Video)", then
 * "What If I Call (Visualizer)". Shared title words are now a duplicate signal
 * (negative), not a similarity signal, and same-song detection ignores the
 * uploader entirely.
 */

const DEFAULT_BUFFER = 3;
const STOP_WORDS = new Set([
    "official", "video", "audio", "lyrics", "lyric", "remaster", "remastered",
    "the", "feat", "ft", "with", "hd", "hq", "mv", "cover",
]);
// How many extra "artist mix" searches a single prepare() may run to add
// variety. Each one is a network round-trip to the node.
const MAX_ARTIST_HOPS = 2;
// Two titles are the same song when they share this share of the shorter one.
const SAME_SONG_THRESHOLD = 0.8;

// Rows that can never be played (they came from old tests/demos): empty or
// "Unknown title" names, the SoundHelix/samplelib demo mp3s, expired SoundCloud
// HLS links, and the absurd duration the node reports for those. Autoplay used
// to pick them and then burn three skips on unplayable tracks.
const JUNK_URI_RE = /(soundhelix\.com|samplelib\.com|playback\.media-streaming\.soundcloud\.cloud)/i;
const JUNK_TITLE_RE = /^(unknown( title)?|soundhelix.*|.*\.mp3)$/i;

function isJunkCandidate(track) {
    if (!track) return true;
    const title = String(track.title || "").trim();
    if (!title || JUNK_TITLE_RE.test(title)) return true;
    if (JUNK_URI_RE.test(String(track.uri || ""))) return true;
    const dur = Number(track.duration_ms ?? track.info?.length ?? 0);
    if (Number.isFinite(dur) && dur > 3600000 * 3) return true; // 9223372036854775807-style
    return false;
}

function normaliseKey(track) {
    if (!track) return "";
    return String(
        track.source_key || track.uri || track.encoded
        || `${track.artist || track.author || ""}|${track.title || ""}`
    ).toLowerCase().trim();
}

function tokens(text) {
    return String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Title with the uploader decoration removed: "[Official Video]", "(Lyrics)",
 * " - Topic", "| 4K Remaster". What is left is the song name.
 */
function stripDecorations(title) {
    return String(title || "")
        .replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, " ")
        .replace(/\s+[-–—]\s*(topic|official[^-]*|lyrics?[^-]*|audio|video|visuali[sz]er|mv|m\/v)\s*$/gi, " ")
        .replace(/\b(official|lyrics?|visuali[sz]er|remaster(ed)?)\b/gi, " ");
}

function titleSignature(title) {
    return new Set(tokens(stripDecorations(title)));
}

/** True when two signatures describe the same song, whatever the uploader. */
function sameSignature(a, b) {
    if (!a || !b || a.size === 0 || b.size === 0) return false;
    let shared = 0;
    for (const word of a) if (b.has(word)) shared += 1;
    return shared / Math.min(a.size, b.size) >= SAME_SONG_THRESHOLD;
}

function sameSong(a, b) {
    return sameSignature(titleSignature(a?.title), titleSignature(b?.title));
}

function artistKey(track) {
    return String(track?.artist || track?.author || "")
        .toLowerCase()
        .replace(/\s+-\s*topic\s*$/, "")
        .replace(/\s+/g, " ")
        .trim();
}

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Do these two artist strings describe the same act?
 *
 * A plain `includes()` is wrong here: the artist "X" is a substring of
 * "alex crichton", which handed a 40-point same-artist bonus to every
 * one-letter act and let unrelated uploads outrank real candidates. Match on
 * word boundaries and ignore very short names unless they are identical.
 */
function artistMatch(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (short.length < 4) return false;
    return new RegExp(`(^|\\s)${escapeRegex(short)}($|\\s)`).test(long);
}

function similarity(seed, candidate, context = {}) {
    const seedArtist = artistKey(seed);
    const candArtist = artistKey(candidate);
    let score = 0;

    if (artistMatch(seedArtist, candArtist)) score += 40;

    // Shared title words with the seed mean "this is the same song", which is
    // the one thing autoplay must not pick. Penalise, never reward.
    const seedTitle = titleSignature(seed?.title);
    const candTitle = titleSignature(candidate?.title);
    let overlap = 0;
    for (const word of candTitle) if (seedTitle.has(word)) overlap += 1;
    score -= overlap * 10;

    if (candidate?.file_path) score += 10;
    if (candidate?.liked || candidate?.is_liked) score += 8;
    if (candidate?.play_count >= 2) score += 4;

    // Diversity: a second track from an artist already in the buffer is worth
    // less than a new one. This is what makes the run feel like radio instead
    // of an album shuffle.
    if (candArtist && context.usedArtists?.has(candArtist)) score -= 30;

    return score;
}

function buildQueries(seed) {
    const artist = String(seed?.artist || seed?.author || "").trim();
    const title = String(seed?.title || "").trim();
    const queries = [];
    // Ask for a body of work, not for the song itself. "Artist mix" is what
    // YouTube Music answers with a station of that artist plus neighbours;
    // "Artist - Title similar songs" only ever returns that same song.
    if (artist) queries.push(`${artist} mix`);
    if (artist) queries.push(`${artist} radio`);
    if (!queries.length && title) queries.push(`${title} similar songs`);
    return queries.slice(0, 2);
}

function createAutoplayService({
    searchOnline,             // async (query) => row-like tracks
    getLibraryCandidates,     // async (seed)  => row-like tracks
    isLavalinkReady = () => false,
    getActiveKeys = () => [], // keys already present in the explicit queue
    bufferSize = DEFAULT_BUFFER,
} = {}) {
    const buffer = [];
    const seen = new Set();
    // Title signatures of everything already played, so the same song coming
    // back from another channel is still recognised as a repeat.
    const playedTitles = [];
    // Candidates that were collected but not picked yet. A buffer refill only
    // needs one track, so re-running every search for it hammered the node
    // (a public node answers with HTML when it feels abused). Reuse first,
    // search only when the station pool runs dry.
    let leftover = [];
    let pending = null;
    let preparingFor = "";

    function notePlayed(track) {
        const key = normaliseKey(track);
        if (key) seen.add(key);
        const sig = titleSignature(track?.title);
        if (sig.size) {
            playedTitles.push(sig);
            if (playedTitles.length > 200) playedTitles.shift();
        }
        if (seen.size > 200) seen.clear(); // bound memory, accept rare repeats
    }

    function excluded(track, seed) {
        if (isJunkCandidate(track)) return true;
        const key = normaliseKey(track);
        if (!key || seen.has(key)) return true;
        if (seed && key === normaliseKey(seed)) return true;
        if (buffer.some((c) => normaliseKey(c) === key)) return true;
        // Same song from a different uploader — the bug this file exists for.
        if (seed && sameSong(track, seed)) return true;
        const sig = titleSignature(track?.title);
        if (playedTitles.some((t) => sameSignature(t, sig))) return true;
        try {
            if (getActiveKeys().includes(key)) return true;
        } catch { /* best effort */ }
        return false;
    }

    async function collectOnline(pool, query) {
        if (typeof searchOnline !== "function" || !isLavalinkReady()) return;
        try {
            const found = await searchOnline(query);
            if (Array.isArray(found)) pool.push(...found);
        } catch (e) {
            console.warn(`[autoplay] pencarian gagal ("${query}"): ${e.message}`);
        }
    }

    /** Fill the buffer from a pool, one track per artist, then fill the rest. */
    function pickFromPool(pool, seed) {
        const usedArtists = new Set(buffer.map((c) => artistKey(c)).filter(Boolean));
        const seedArtist = artistKey(seed);
        pool.sort((a, b) => similarity(seed, b, { usedArtists }) - similarity(seed, a, { usedArtists }));

        const pass = (respectArtistCap) => {
            for (const candidate of pool) {
                if (buffer.length >= bufferSize) return;
                if (excluded(candidate, seed)) continue;
                const artist = artistKey(candidate);
                if (respectArtistCap && artist && usedArtists.has(artist)) continue;
                buffer.push(candidate);
                if (artist) usedArtists.add(artist);
            }
        };

        // First pass keeps the run varied; the second fills any remaining slot
        // rather than handing back a short buffer.
        pass(true);
        if (buffer.length < bufferSize) pass(false);
        return { usedArtists, seedArtist };
    }

    async function prepare(seed) {
        if (!seed || buffer.length >= bufferSize) return null;
        if (pending) return pending;
        const seedKey = normaliseKey(seed);
        if (seedKey && seedKey === preparingFor) return null;
        preparingFor = seedKey;

        pending = (async () => {
            const pool = [];
            if (leftover.length) {
                pool.push(...leftover);
                leftover = [];
            }
            if (typeof getLibraryCandidates === "function") {
                try {
                    const local = await getLibraryCandidates(seed);
                    if (Array.isArray(local)) pool.push(...local);
                } catch (e) {
                    console.warn("[autoplay] kandidat library gagal:", e.message);
                }
            }
            // Refresh the station only when the leftover pool is running thin —
            // enough to refill the buffer twice over is plenty.
            if (pool.length < bufferSize * 2) {
                for (const query of buildQueries(seed)) {
                    if (pool.length >= bufferSize * 8) break;
                    await collectOnline(pool, query);
                }
            }

            let { usedArtists, seedArtist } = pickFromPool(pool, seed);

            // Second hop: take the most promising *new* artists found so far and
            // pull their own mixes in. This is the step that turns "more of the
            // same artist" into a station.
            if (buffer.length < bufferSize) {
                const hopArtists = [...new Set(pool.map(artistKey))]
                    .filter((a) => a && a !== seedArtist && !usedArtists.has(a))
                    .slice(0, MAX_ARTIST_HOPS);
                for (const artist of hopArtists) {
                    if (buffer.length >= bufferSize) break;
                    const extra = [];
                    await collectOnline(extra, `${artist} mix`);
                    if (extra.length) {
                        pool.push(...extra);
                        pickFromPool(extra, seed);
                        usedArtists = new Set(buffer.map((c) => artistKey(c)).filter(Boolean));
                    }
                }
            }

            leftover = pool.filter((c) => !excluded(c, seed)).slice(0, 40);
        })()
            .catch((e) => console.warn("[autoplay] prepare:", e.message))
            .finally(() => {
                pending = null;
                preparingFor = "";
            });
        return pending;
    }

    async function take(seed) {
        if (!buffer.length) await prepare(seed);
        // Drop anything the user queued in the meantime; explicit queue wins.
        while (buffer.length) {
            const candidate = buffer.shift();
            if (!excluded(candidate, seed)) {
                notePlayed(candidate);
                return candidate;
            }
        }
        return null;
    }

    function clear() {
        buffer.length = 0;
        seen.clear();
        playedTitles.length = 0;
        leftover = [];
        preparingFor = "";
    }

    return {
        prepare,
        take,
        notePlayed,
        clear,
        get size() { return buffer.length; },
    };
}

module.exports = {
    createAutoplayService,
    isJunkCandidate,
    similarity,
    buildQueries,
    normaliseKey,
    sameSong,
    titleSignature,
    stripDecorations,
};
