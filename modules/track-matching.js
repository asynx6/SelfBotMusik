"use strict";

/**
 * Match metadata (Spotify & friends) against search candidates from a source
 * the Lavalink node can actually stream.
 *
 * The old mirror took `tracks[0]` from a text search. YouTube's first result
 * for "Artist Title" is frequently a remix, cover, live version or a different
 * song entirely — the user pasted a Spotify link and heard the wrong song.
 *
 * This module is pure: no network, no timers. The engine collects candidates
 * and asks `pickBestCandidate()` to score and accept/reject them.
 */

const DURATION_TOLERANCE_MS = 5000;
const MIN_TITLE_SIMILARITY = 0.6;
const MIN_ARTIST_SIMILARITY = 0.5;
const MIN_SCORE = 0.6;

// Version markers. A candidate carrying one of these is rejected unless the
// original title carries the same marker (a remix of a remix is fine).
const VERSION_MARKERS = [
    { key: "remix", re: /\bremix(ed|es)?\b/i },
    { key: "cover", re: /\bcover(s|ed)?\b/i },
    { key: "live", re: /\blive\b/i },
    { key: "karaoke", re: /\bkaraoke\b/i },
    { key: "sped up", re: /\bsped[- ]?up\b|\bspeed[- ]?up\b|\bspedup\b/i },
    { key: "slowed", re: /\bslowed\b|\breverb(ed)?\b/i },
    { key: "nightcore", re: /\bnightcore\b/i },
    { key: "instrumental", re: /\binstrumental\b/i },
    { key: "8d", re: /\b8d(\s+audio)?\b/i },
    { key: "mashup", re: /\bmash[- ]?up\b/i },
    { key: "parody", re: /\bparody\b/i },
    { key: "lofi", re: /\blo[- ]?fi\b/i },
    { key: "bass boosted", re: /\bbass[- ]?boost(ed)?\b/i },
    { key: "chipmunk", re: /\bchipmunk(s)?\b/i },
    { key: "piano version", re: /\bpiano\s+(version|cover)\b/i },
    { key: "acoustic version", re: /\bacoustic\s+(version|cover)\b/i },
];

const STOP_WORDS = new Set([
    "official", "video", "audio", "lyrics", "lyric", "visualizer", "visualiser",
    "mv", "m", "v", "hd", "hq", "4k", "8k", "topic", "music", "vevo",
    "the", "a", "an", "and", "of", "in", "on", "to", "for", "with", "feat",
    "ft", "featuring", "prod", "by",
]);

function stripDecorations(title) {
    return String(title || "")
        .replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, " ")
        .replace(/\s+[-–—]\s*(topic|official[^-]*|lyrics?[^-]*|audio|video|visuali[sz]er|mv|m\/v)\s*$/gi, " ")
        .replace(/\b(official|lyrics?|visuali[sz]er|remaster(ed)?)\b/gi, " ");
}

function normaliseText(text) {
    return String(text || "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function compactText(text) {
    return normaliseText(text).replace(/\s+/g, "");
}

/** Significant title tokens (decorations + stop words removed). */
function titleTokens(title) {
    const tokens = normaliseText(stripDecorations(title)).split(" ").filter(Boolean);
    const filtered = tokens.filter((w) => w.length > 1 && !STOP_WORDS.has(w));
    // If the title is only stop words ("Live", "The"), fall back to all tokens
    // so an empty signature never matches everything.
    return filtered.length ? filtered : tokens;
}

function tokenSimilarity(aTitle, bTitle) {
    const a = new Set(titleTokens(aTitle));
    const b = new Set(titleTokens(bTitle));
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const t of a) if (b.has(t)) shared += 1;
    // Symmetric Dice alone punishes a candidate title that carries the artist
    // prefix ("Artist - Title"): the extra words halve the score even though
    // every word of the original title is present. Blend with coverage of the
    // ORIGINAL title's tokens so "Artist - Title" scores high while a different
    // song from the same artist still scores low.
    const dice = (2 * shared) / (a.size + b.size);
    const coverage = shared / a.size;
    return 0.5 * dice + 0.5 * coverage;
}

/** Split "A, B & C feat. D" into normalised artist names. */
function parseArtists(raw) {
    return String(raw || "")
        .replace(/\s+-\s*topic\s*$/i, "")
        .split(/,|&|;|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b/gi)
        .map((s) => normaliseText(s))
        .filter((s) => s.length > 0);
}

function artistPresent(artist, hayNormalised, hayCompact) {
    if (!artist) return false;
    const re = new RegExp(`(^|\\s)${artist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|\\s)`);
    if (re.test(hayNormalised)) return true;
    const compactArtist = artist.replace(/\s+/g, "");
    if (compactArtist.length >= 4 && hayCompact.includes(compactArtist)) return true;

    // Small spelling differences in metadata are common ("SIENNA SPRIO" vs
    // "SIENNA SPIRO"). Accept a token-level near match (edit distance 1, or 2
    // for long names) as long as every token of the artist is present.
    const artistTokens = artist.split(" ").filter(Boolean);
    if (!artistTokens.length) return false;
    const hayTokens = hayNormalised.split(" ").filter(Boolean);
    for (const at of artistTokens) {
        if (at.length <= 2) {
            if (!hayTokens.includes(at)) return false;
            continue;
        }
        const maxDist = at.length >= 6 ? 2 : 1;
        const found = hayTokens.some((ht) => {
            if (ht === at) return true;
            if (Math.abs(ht.length - at.length) > maxDist) return false;
            return editDistance(at, ht) <= maxDist;
        });
        if (!found) return false;
    }
    return true;
}

/** Optimal string alignment distance (Levenshtein + adjacent transposition). */
function editDistance(a, b) {
    const m = a.length;
    const n = b.length;
    const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) d[i][0] = i;
    for (let j = 0; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
            }
        }
    }
    return d[m][n];
}

/**
 * Fraction of the original artists found in the candidate's title/author.
 * "Artist - Topic" and "ArtistVEVO" channels both count as a match.
 */
function artistSimilarity(artists, candidateTitle, candidateAuthor) {
    if (!artists || !artists.length) return 0.5; // nothing to compare — neutral
    const hayNorm = normaliseText(`${candidateTitle || ""} ${candidateAuthor || ""}`);
    const hayCompact = compactText(`${candidateTitle || ""} ${candidateAuthor || ""}`);
    let found = 0;
    for (const artist of artists) {
        if (artistPresent(artist, hayNorm, hayCompact)) found += 1;
    }
    return found / artists.length;
}

function durationOk(originalMs, candidateMs, tolerance = DURATION_TOLERANCE_MS) {
    const a = Number(originalMs);
    const b = Number(candidateMs);
    if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(b) || b <= 0) return true;
    return Math.abs(a - b) <= tolerance;
}

function badVersion(originalTitle, candidateTitle) {
    const orig = String(originalTitle || "");
    const cand = String(candidateTitle || "");
    for (const marker of VERSION_MARKERS) {
        if (marker.re.test(cand) && !marker.re.test(orig)) return marker.key;
    }
    return null;
}

function normaliseIsrc(value) {
    return String(value || "").replace(/[^a-z0-9]/gi, "").toUpperCase();
}

function isIsrc(value) {
    return /^[A-Z0-9]{12}$/.test(normaliseIsrc(value));
}

/** Original metadata for a track row (library row wins over mirror info). */
function extractOriginal(track, trackRow) {
    const info = track?.info || {};
    const title = trackRow?.title || info.title || track?.title || "";
    const artistRaw = trackRow?.artist || trackRow?.author || info.author || track?.artist || "";
    const durationMs = Number(
        trackRow?.duration_ms ?? info.length ?? trackRow?.duration ?? track?.duration_ms ?? 0
    ) || 0;
    let isrc = trackRow?.isrc || info.isrc || track?.isrc || "";
    if (!isrc && isIsrc(trackRow?.identifier)) isrc = trackRow.identifier;
    return {
        title,
        artists: parseArtists(artistRaw),
        artistRaw,
        durationMs,
        isrc: normaliseIsrc(isrc) || null,
    };
}

/**
 * Score one candidate against the original metadata.
 * Returns { accepted, score, titleSim, artistSim, durationDiff, reason }.
 */
function scoreCandidate(original, candidate) {
    const info = candidate?.info || candidate || {};
    const candTitle = info.title || candidate?.title || "";
    const candAuthor = info.author || info.artist || candidate?.artist || "";
    const candLength = Number(info.length ?? candidate?.duration_ms ?? candidate?.duration ?? 0) || 0;
    const candIsrc = normaliseIsrc(info.isrc || candidate?.isrc || "");

    const titleSim = tokenSimilarity(original.title, candTitle);
    const artistSim = artistSimilarity(original.artists, candTitle, candAuthor);
    const diff = (original.durationMs > 0 && candLength > 0)
        ? Math.abs(original.durationMs - candLength)
        : null;
    const durationScore = diff === null ? 0.5 : Math.max(0, 1 - diff / 15000);
    const isrcMatch = !!(original.isrc && candIsrc && original.isrc === candIsrc);
    const score = 0.55 * titleSim + 0.30 * artistSim + 0.15 * durationScore + (isrcMatch ? 0.2 : 0);

    const base = { score, titleSim, artistSim, durationDiff: diff, isrcMatch, accepted: false, reason: null };

    const bad = badVersion(original.title, candTitle);
    if (bad) return { ...base, reason: `versi ${bad}` };

    if (!durationOk(original.durationMs, candLength)) {
        return { ...base, reason: `selisih durasi ${Math.round(diff / 1000)}s` };
    }

    if (!isrcMatch) {
        if (titleSim < MIN_TITLE_SIMILARITY) {
            return { ...base, reason: "judul tidak cocok" };
        }
        if (original.artists.length && artistSim < MIN_ARTIST_SIMILARITY) {
            return { ...base, reason: "artis tidak cocok" };
        }
        if (score < MIN_SCORE) {
            return { ...base, reason: "skor rendah" };
        }
    } else if (titleSim < 0.5) {
        return { ...base, reason: "judul tidak cocok" };
    }

    return { ...base, accepted: true, reason: null };
}

/**
 * Score and pick the best candidate.
 * @returns {{ best: object|null, scored: Array }}
 */
function pickBestCandidate(original, candidates) {
    const scored = [];
    for (const candidate of candidates || []) {
        if (!candidate?.track) continue; // not loadable
        const info = candidate.info || {};
        const sourceName = String(info.sourceName || "").toLowerCase();
        if (isMetadataSourceName(sourceName)) continue; // still metadata-only
        const verdict = scoreCandidate(original, candidate);
        scored.push({ candidate, verdict });
    }
    scored.sort((a, b) => {
        if (b.verdict.score !== a.verdict.score) return b.verdict.score - a.verdict.score;
        const da = a.verdict.durationDiff === null ? Infinity : a.verdict.durationDiff;
        const db = b.verdict.durationDiff === null ? Infinity : b.verdict.durationDiff;
        return da - db;
    });
    const winner = scored.find((s) => s.verdict.accepted) || null;
    return { best: winner, scored };
}

const METADATA_SOURCE_NAMES = new Set([
    "spotify", "applemusic", "apple_music", "deezer", "tidal", "qobuz",
    "yandexmusic", "jiosaavn", "amazonmusic", "gaana",
]);

function isMetadataSourceName(sourceName) {
    return METADATA_SOURCE_NAMES.has(String(sourceName || "").toLowerCase());
}

const METADATA_URI_RE = /open\.spotify\.com|music\.apple\.com|deezer\.com|tidal\.com|qobuz\.com|yandex\.com\/music|jiosaavn\.com/i;

function isMetadataUri(uri) {
    return METADATA_URI_RE.test(String(uri || ""));
}

/** Ordered search queries: ISRC first (when known), then ytm/yt/sc. */
function buildSearchQueries(original) {
    const queries = [];
    const seen = new Set();
    const add = (source, query) => {
        const q = String(query || "").trim();
        if (!q) return;
        const key = `${source}|${q.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        queries.push({ source, query: q });
    };
    if (original.isrc) add("ytmsearch", original.isrc);
    const base = [original.artistRaw || original.artists.join(" "), original.title]
        .filter(Boolean).join(" ").trim();
    if (base) {
        add("ytmsearch", base);
        add("ytsearch", base);
        add("scsearch", base);
    } else if (original.title) {
        add("ytsearch", original.title);
    }
    return queries;
}

module.exports = {
    DURATION_TOLERANCE_MS,
    MIN_TITLE_SIMILARITY,
    MIN_ARTIST_SIMILARITY,
    MIN_SCORE,
    VERSION_MARKERS,
    stripDecorations,
    normaliseText,
    titleTokens,
    tokenSimilarity,
    parseArtists,
    artistSimilarity,
    durationOk,
    badVersion,
    isIsrc,
    extractOriginal,
    scoreCandidate,
    pickBestCandidate,
    isMetadataSourceName,
    isMetadataUri,
    buildSearchQueries,
};
