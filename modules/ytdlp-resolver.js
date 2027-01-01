"use strict";

const path = require("path");
const { execFile } = require("child_process");
const binaries = require("./binaries");

/**
 * Last-resort audio resolver.
 *
 * On this VPS YouTube answers every Lavalink client with "This video requires
 * login" (bot-check), and lavaplayer's SoundCloud path cannot parse the HLS
 * formats SoundCloud now returns ("Did not detect any supported formats").
 * yt-dlp still resolves SoundCloud fine and hands back a direct media URL that
 * a Lavalink node streams without any plugin involvement (verified: position
 * advances normally).
 *
 * Resolves `query` (title/artist text or a URL) to a direct audio URL.
 * Returns { url, title, durationMs } or null. Never throws.
 */

const TIMEOUT_MS = 25000;

function resolveAudioUrl(query) {
    const q = String(query || "").trim();
    if (!q) return Promise.resolve(null);

    let ytdlp;
    try {
        ytdlp = binaries.resolveYtdlpPath({ dbValue: process.env.YTDLP_PATH || "" });
    } catch {
        ytdlp = "yt-dlp";
    }

    // Prefer SoundCloud search: it is what actually works from this IP. A
    // direct URL is passed through as-is.
    const target = /^https?:\/\//i.test(q) ? q : `scsearch1:${q}`;
    const args = [
        "-f", "bestaudio/best",
        "--no-playlist",
        "--no-warnings",
        "--print", "%(title)s",
        "-g",
        target,
    ];

    return new Promise((resolve) => {
        execFile(ytdlp, args, { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
            if (err) return resolve(null);
            const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const url = lines.find((l) => /^https?:\/\//i.test(l));
            if (!url) return resolve(null);
            const titleLine = lines.find((l) => !/^https?:\/\//i.test(l)) || "";
            resolve({
                url,
                title: titleLine.slice(0, 200),
                durationMs: 0,
                file: path.basename(ytdlp),
            });
        });
    });
}

module.exports = { resolveAudioUrl };
