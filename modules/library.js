"use strict";

const fs = require("fs");
const path = require("path");
const { db, DATA_DIR } = require("./database");

const FILE_NAME_REGEX = /^\d+\.[A-Za-z0-9]{1,8}$/;

const ALLOWED_AUDIO_EXTENSIONS = new Set([
    "mp3", "m4a", "opus", "ogg", "wav", "flac", "webm", "aac", "oga"
]);

const ALLOWED_COVER_EXTENSIONS = new Set([
    "jpg", "jpeg", "png", "webp", "gif"
]);

function getLibraryDir() {
    const dir = path.join(DATA_DIR, "library");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function getCoversDir() {
    const dir = path.join(DATA_DIR, "covers");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// Ensure folders exist on boot
getLibraryDir();
getCoversDir();

function resolveFilePath(filePath) {
    if (!filePath || typeof filePath !== "string" || !FILE_NAME_REGEX.test(filePath)) {
        throw new Error(`Invalid file path / path traversal detected: ${filePath}`);
    }
    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
        throw new Error(`Disallowed audio extension: ${ext}`);
    }
    return path.join(getLibraryDir(), filePath);
}

function resolveCoverPath(coverPath) {
    if (!coverPath || typeof coverPath !== "string" || !FILE_NAME_REGEX.test(coverPath)) {
        throw new Error(`Invalid cover path / path traversal detected: ${coverPath}`);
    }
    const ext = path.extname(coverPath).slice(1).toLowerCase();
    if (!ALLOWED_COVER_EXTENSIONS.has(ext)) {
        throw new Error(`Disallowed cover extension: ${ext}`);
    }
    return path.join(getCoversDir(), coverPath);
}

function getById(id) {
    if (id === null || id === undefined) return null;
    const row = db.prepare("SELECT * FROM tracks WHERE id = ?").get(id);
    return row ?? null;
}

function findBySourceKey(sourceKey) {
    if (!sourceKey) return null;
    const row = db.prepare("SELECT * FROM tracks WHERE source_key = ?").get(sourceKey);
    return row ?? null;
}

function findBySha256(sha256) {
    if (!sha256) return null;
    const row = db.prepare("SELECT * FROM tracks WHERE sha256 = ?").get(sha256);
    return row ?? null;
}

function upsertFromLavalink(info) {
    if (!info || !info.sourceName || !info.identifier) {
        throw new Error("Invalid lavalink track info: sourceName and identifier required");
    }
    const sourceKey = `${info.sourceName}:${info.identifier}`;
    const encoded = typeof info.encoded === "string" && info.encoded ? info.encoded : null;
    const existing = findBySourceKey(sourceKey);
    if (existing) {
        // A placeholder title persisted earlier ("Unknown title" from the http
        // source) must be healed on the next sighting with a real name.
        let row = existing;
        const freshTitle = String(info.title || "").trim();
        if (/^unknown( title)?$/i.test(String(row.title || "").trim())
            && freshTitle && !/^unknown( title)?$/i.test(freshTitle)) {
            try {
                db.prepare("UPDATE tracks SET title = ? WHERE id = ?").run(freshTitle, row.id);
                row = getById(row.id) || row;
            } catch {}
        }
        // A row created before the encoded cache existed gains it the first time
        // the track is seen again — no extra resolve needed later.
        if (encoded && !row.encoded) return attachEncoded(row.id, encoded);
        return row;
    }

    const title = info.title || "Unknown";
    const artist = info.author || null;
    const album = info.album || null;
    const durationMs = info.length ?? null;
    const uri = info.uri || null;
    const coverUrl = info.artworkUrl || null;
    const createdAt = Date.now();

    const insert = db.prepare(`
        INSERT OR IGNORE INTO tracks (
            source_key, source_type, source_name, identifier,
            title, artist, album, duration_ms, uri, cover_url, encoded, created_at
        ) VALUES (?, 'lavalink', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const res = insert.run(
        sourceKey,
        info.sourceName,
        info.identifier,
        title,
        artist,
        album,
        durationMs,
        uri,
        coverUrl,
        encoded,
        createdAt
    );

    if (res.changes === 0) {
        return findBySourceKey(sourceKey);
    }
    return getById(res.lastInsertRowid);
}

/**
 * Cache the encoded track the node accepted for this row.
 *
 * Encoded tracks are what makes `updatePlayer` possible without a resolve.
 * Storing one costs a few kB and removes a network round-trip from every later
 * play of the same song — and removes the failure mode where a rate-limited
 * node answers with HTML and the track is skipped as "tidak ada encoded track".
 */
function attachEncoded(id, encoded) {
    if (!id || typeof encoded !== "string" || !encoded) return null;
    try {
        db.prepare("UPDATE tracks SET encoded = ? WHERE id = ?").run(encoded, id);
    } catch {
        return null;
    }
    return getById(id);
}

function getMapping(trackId) {
    if (!trackId) return null;
    try {
        return db.prepare("SELECT * FROM track_mappings WHERE track_id = ?").get(trackId) || null;
    } catch {
        return null; // table missing on an old/minimal schema
    }
}

function saveMapping(trackId, mapping) {
    if (!trackId || !mapping || !mapping.encoded) return null;
    try {
        db.prepare(`
            INSERT INTO track_mappings (track_id, source, identifier, uri, encoded, title, author, length, score, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                source = excluded.source,
                identifier = excluded.identifier,
                uri = excluded.uri,
                encoded = excluded.encoded,
                title = excluded.title,
                author = excluded.author,
                length = excluded.length,
                score = excluded.score,
                created_at = excluded.created_at
        `).run(
            trackId,
            mapping.source || "",
            mapping.identifier || "",
            mapping.uri || "",
            mapping.encoded,
            mapping.title || "",
            mapping.author || "",
            Number(mapping.length) || 0,
            Number.isFinite(Number(mapping.score)) ? Number(mapping.score) : null,
            Date.now()
        );
        return getMapping(trackId);
    } catch {
        return null;
    }
}

function deleteMapping(trackId) {
    if (!trackId) return false;
    try {
        return db.prepare("DELETE FROM track_mappings WHERE track_id = ?").run(trackId).changes > 0;
    } catch {
        return false;
    }
}

function list({ query, filter = "all", limit = 50, offset = 0 } = {}) {
    const conditions = [];
    const params = [];

    if (filter === "local") {
        conditions.push("file_path IS NOT NULL");
    } else if (filter === "reference") {
        conditions.push("file_path IS NULL");
    }

    if (query && typeof query === "string" && query.trim().length > 0) {
        const pattern = `%${query.trim()}%`;
        conditions.push("(title LIKE ? OR artist LIKE ? OR album LIKE ?)");
        params.push(pattern, pattern, pattern);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countSql = `SELECT COUNT(*) AS total FROM tracks ${whereClause}`;
    const total = db.prepare(countSql).get(...params).total;

    const lim = Number.isInteger(Number(limit)) && Number(limit) >= 0 ? Number(limit) : 50;
    const off = Number.isInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : 0;

    const listSql = `SELECT * FROM tracks ${whereClause} ORDER BY id ASC LIMIT ? OFFSET ?`;
    const tracks = db.prepare(listSql).all(...params, lim, off);

    return { tracks, total };
}

function attachFile(id, { filePath, fileSize, format, sha256 } = {}) {
    if (!filePath || !FILE_NAME_REGEX.test(filePath)) {
        throw new Error(`Invalid file path: ${filePath}`);
    }
    const ext = (format || path.extname(filePath).slice(1) || "").toLowerCase().replace(/^\./, "");
    if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
        throw new Error(`Disallowed audio format: ${ext}`);
    }
    const downloadedAt = Date.now();
    db.prepare(`
        UPDATE tracks
        SET file_path = ?, file_size = ?, format = ?, sha256 = ?, downloaded_at = ?
        WHERE id = ?
    `).run(filePath, fileSize ?? null, ext, sha256 ?? null, downloadedAt, id);

    return getById(id);
}

function removeFile(id) {
    const track = getById(id);
    if (!track) return null;

    if (track.file_path) {
        try {
            const absPath = resolveFilePath(track.file_path);
            if (fs.existsSync(absPath)) {
                fs.unlinkSync(absPath);
            }
        } catch {
            // Ignore missing or unresolvable file, continue resetting columns
        }
    }

    db.prepare(`
        UPDATE tracks
        SET file_path = NULL, file_size = NULL, format = NULL, sha256 = NULL, downloaded_at = NULL
        WHERE id = ?
    `).run(id);

    return getById(id);
}

function remove(id) {
    const track = getById(id);
    if (track) {
        if (track.file_path) {
            try {
                const absPath = resolveFilePath(track.file_path);
                if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
            } catch { /* best effort */ }
        }
        if (track.cover_path) {
            try {
                const absCover = resolveCoverPath(track.cover_path);
                if (fs.existsSync(absCover)) fs.unlinkSync(absCover);
            } catch { /* best effort */ }
        }
        db.prepare("DELETE FROM tracks WHERE id = ?").run(id);
    }
    return { deleted: true };
}

function diskUsage() {
    const dir = getLibraryDir();
    let bytes = 0;
    let count = 0;
    if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isFile()) {
                try {
                    const st = fs.statSync(path.join(dir, entry.name));
                    bytes += st.size;
                    count++;
                } catch { /* file removed during scan */ }
            }
        }
    }
    const mb = Number((bytes / (1024 * 1024)).toFixed(2));
    const gb = Number((bytes / (1024 * 1024 * 1024)).toFixed(2));
    const result = { bytes, mb, gb, count };
    const promise = Promise.resolve(result);
    Object.assign(promise, result);
    return promise;
}

/**
 * Free bytes on the volume that holds `dir` (defaults to the library folder).
 *
 * The library quota only bounds the tracks themselves; it says nothing about
 * the disk the whole server lives on. On a small panel (900 MB is common) an
 * unrelated temp file or a half-finished download can fill the volume and take
 * the process down, so callers check real free space before writing.
 *
 * Returns `null` when the platform or filesystem cannot report it, so callers
 * can degrade to the quota check instead of failing closed.
 */
async function freeDiskBytes(dir) {
    const target = dir || getLibraryDir();
    try {
        const stats = await fs.promises.statfs(target);
        return Number(stats.bavail) * Number(stats.bsize);
    } catch {
        return null;
    }
}

module.exports = {
    upsertFromLavalink,
    attachEncoded,
    getMapping,
    saveMapping,
    deleteMapping,
    getById,
    list,
    attachFile,
    removeFile,
    remove,
    findBySourceKey,
    findBySha256,
    diskUsage,
    freeDiskBytes,
    resolveFilePath,
    resolveCoverPath,
    getLibraryDir,
    getCoversDir,
    ALLOWED_AUDIO_EXTENSIONS,
    ALLOWED_COVER_EXTENSIONS,
    FILE_NAME_REGEX,
};
