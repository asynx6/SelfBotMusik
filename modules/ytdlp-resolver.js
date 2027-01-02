"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execFile, execFileSync } = require("child_process");
const binaries = require("./binaries");

/**
 * Last-resort audio resolver.
 *
 * On this VPS YouTube answers every Lavalink client with "This video requires
 * login" (bot-check), and lavaplayer's SoundCloud path cannot parse the HLS
 * formats SoundCloud now returns ("Did not detect any supported formats").
 * yt-dlp still resolves SoundCloud fine.
 *
 * Handing the node yt-dlp's `-g` URL does NOT work: SoundCloud only offers HLS
 * (playlist.m3u8), which Lavalink loads as an endless stream (duration
 * 9.2e18) and then plays zero frames — the "posisi tetap 0" stall. Measured:
 * the same song as m3u8 stays at position 0 forever, while a progressively
 * downloaded file served over HTTP advances 0 → 5340 → 20340 ms.
 *
 * So: download the audio once into a bounded cache and give the node a plain
 * HTTP URL for that file (served by GET /api/audio/:name next to the dashboard).
 *
 * Returns { url, title, durationMs, file } or null. Never throws.
 */

const DOWNLOAD_TIMEOUT_MS = 90000;
const CACHE_MAX_BYTES = 150 * 1024 * 1024;

function cacheDir() {
    const dir = path.join(__dirname, "..", "data", "audio-cache");
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    return dir;
}

function baseUrl() {
    return process.env.STREAM_BASE_URL
        || `http://127.0.0.1:${Number(process.env.WEB_PORT || 3434)}`;
}

function ytdlpPath() {
    try {
        return binaries.resolveYtdlpPath({ dbValue: process.env.YTDLP_PATH || "" });
    } catch {
        return "yt-dlp";
    }
}

/**
 * Keep the cache bounded: the disk sits near full and every cached song is a
 * few MB. Oldest files go first once the limit is crossed.
 */
function pruneCache(keepFile) {
    const dir = cacheDir();
    let entries;
    try {
        entries = fs.readdirSync(dir)
            .map((name) => {
                const p = path.join(dir, name);
                try {
                    const st = fs.statSync(p);
                    return { p, size: st.size, at: st.mtimeMs };
                } catch { return null; }
            })
            .filter(Boolean)
            .sort((a, b) => a.at - b.at);
    } catch {
        return;
    }
    let total = entries.reduce((n, e) => n + e.size, 0);
    for (const e of entries) {
        if (e.p !== keepFile && e.p.endsWith(".ytdl")) {
            try { fs.unlinkSync(e.p); total -= e.size; } catch { /* ignore */ }
            continue;
        }
        if (total <= CACHE_MAX_BYTES) break;
        if (e.p === keepFile) continue;
        try { fs.unlinkSync(e.p); total -= e.size; } catch { /* ignore */ }
    }
}

function findCached(stem) {
    const dir = cacheDir();
    try {
        for (const name of fs.readdirSync(dir)) {
            if (name.startsWith(`${stem}.`)) {
                const p = path.join(dir, name);
                const st = fs.statSync(p);
                if (st.size > 0) return { file: p, name };
            }
        }
    } catch { /* ignore */ }
    return null;
}

/**
 * Real duration of an audio file in ms (ffprobe), 0 when unknown. Used so the
 * watchdog knows where the downloaded file actually ends even when the library
 * row's metadata is wrong (F3).
 */
function probeDurationMs(file) {
    try {
        const out = execFileSync(
            process.env.FFPROBE_PATH || "ffprobe",
            ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file],
            { timeout: 10_000, maxBuffer: 64 * 1024 },
        );
        const sec = parseFloat(String(out).trim());
        return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
    } catch {
        return 0;
    }
}
/**
 * Resolve `query` (title/artist text or a URL) to an HTTP audio URL served by
 * this process: download once via yt-dlp, then hand the node the cache URL.
 */
/**
 * Search candidates, most specific first. SoundCloud search returns zero
 * entries for long "LAGU POP TRENDING 2026" style titles, so fall back to the
 * artist/title head of the string.
 */
function queryCandidates(q) {
    const out = [q];
    if (/^https?:\/\//i.test(q)) return out;
    const head = q.split(/\s+(?:ll|\||\/)\s+|\s+\|\s+/i)[0];
    const dash = head.split(/\s+-\s+/);
    const tidy = (s) => String(s || "").replace(/[()\[\]]/g, " ").replace(/\s+/g, " ").trim();
    if (dash.length > 2) out.push(tidy(dash.slice(0, 2).join(" ")));
    if (dash.length > 1) out.push(tidy(dash[0] + " " + dash[1].split(/\s+/).slice(0, 2).join(" ")));
    if (head.length < q.length) out.push(tidy(head));
    // scsearch1 answers nothing for long "TITLE - ARTIST feat X [ LIVE … )"
    // strings, so keep the bare title and, for title-only rows, the first few
    // words as last-resort queries.
    if (dash.length > 1 && tidy(dash[0]).split(/\s+/).length >= 2) out.push(tidy(dash[0]));
    const words = tidy(head).split(/\s+/).filter(Boolean);
    if (words.length > 3) out.push(words.slice(0, 3).join(" "));
    return [...new Set(out.filter((s) => s && s.length >= 3))];
}

function resolveAudioUrl(query) {
    const q = String(query || "").trim();
    if (!q) return Promise.resolve(null);
    const candidates = queryCandidates(q);
    for (const c of candidates) {
        const s = crypto.createHash("sha1").update(c.toLowerCase()).digest("hex").slice(0, 20);
        const hit = findCached(s);
        if (!hit) continue;
        // Touch so pruning treats a song that is still in use as fresh.
        try { fs.utimesSync(hit.file, new Date(), new Date()); } catch { /* ignore */ }
        return Promise.resolve({
            url: `${baseUrl()}/api/audio/${encodeURIComponent(hit.name)}`,
            title: "",
            durationMs: probeDurationMs(hit.file),
            file: hit.name,
            cached: true,
        });
    }
    return downloadFirst(candidates);
}

function downloadFirst(candidates) {
    return candidates.reduce(
        (chain, c) => chain.then((hit) => hit || download(c)),
        Promise.resolve(null),
    );
}

function download(q) {
    const stem = crypto.createHash("sha1").update(q.toLowerCase()).digest("hex").slice(0, 20);

    // SoundCloud search is what actually works from this IP; a direct URL is
    // passed through as-is.
    const target = /^https?:\/\//i.test(q) ? q : `scsearch1:${q}`;
    const template = path.join(cacheDir(), `${stem}.%(ext)s`);
    // SoundCloud's `bestaudio` is HLS; yt-dlp downloads it into a real file
    // (remuxing the fragmented mp4), which is what the node can stream.
    const args = [
        "-f", "bestaudio/best",
        "--no-playlist",
        "--no-warnings",
        "--no-part",
        "-o", template,
        "--print", "after_move:filepath",
        "--print", "after_move:%(title)s",
        target,
    ];

    return new Promise((resolve) => {
        execFile(ytdlpPath(), args, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
            if (err) return resolve(null);
            const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const filePath = lines.find((l) => path.isAbsolute(l) && fs.existsSync(l));
            if (!filePath) return resolve(null);
            const title = lines.find((l) => l !== filePath) || "";
            pruneCache(filePath);
            resolve({
                url: `${baseUrl()}/api/audio/${encodeURIComponent(path.basename(filePath))}`,
                title: title.slice(0, 200),
                durationMs: probeDurationMs(filePath),
                file: path.basename(filePath),
                cached: false,
            });
        });
    });
}

module.exports = { resolveAudioUrl, cacheDir, CACHE_MAX_BYTES };
