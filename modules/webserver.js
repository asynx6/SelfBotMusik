"use strict";

const path = require("path");
const express = require("express");
const http = require("http");
const cookieParser = require("cookie-parser");
const { WebSocketServer } = require("ws");

const auth = require("./auth");
const cfg = require("./config");
const stateMod = require("./state");
const db = require("./database");
const library = require("./library");
const downloads = require("./downloads");
const uploads = require("./uploads");
const playlists = require("./playlists");
const likes = require("./likes");
const history = require("./history");
const recommendations = require("./recommendations");
const { createBroadcaster } = require("./broadcaster");

// Serialize a DB track row for API responses, adding downloaded/downloading flags.
function serializeApiTrack(track) {
    if (!track) return null;
    const info = track.info || {};
    return {
        id: track.id,
        title: track.title || info.title || "Unknown",
        author: track.artist || track.author || info.author || "Unknown",
        duration: track.duration_ms ?? track.duration ?? info.length ?? 0,
        uri: track.uri || info.uri || "",
        thumbnail: track.cover_url
            || info.artworkUrl
            || (track.identifier ? `https://i.ytimg.com/vi/${track.identifier}/hqdefault.jpg` : "")
            || "",
        downloaded: !!track.file_path,
        downloading: false, // set by caller when downloads service available
    };
}

// Build the full Express app + HTTP server + WebSocket bridge.
// ctx exposes: enqueue/skip/stop/pause/setVolume/cycleLoop/setLoop/removeAt/clearQueue,
//              joinVC, leaveVC, ensurePoru, Runtime, getPlayer, stopAll, removePoruNode
function buildServer(ctx) {
    const app = express();
    // The token endpoint accepts a secret in the body: cap the payload so a
    // hostile request cannot make the process buffer megabytes, and keep the
    // dashboard from being framed or MIME-sniffed by another site.
    app.use(express.json({ limit: "64kb" }));
    // Malformed JSON must answer JSON, not the default HTML stack-trace page.
    app.use((err, _req, res, next) => {
        if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
            return res.status(400).json({ error: "JSON tidak valid" });
        }
        next(err);
    });
    app.use(cookieParser());
    app.use((_req, res, next) => {
        res.set("X-Frame-Options", "DENY");
        res.set("X-Content-Type-Options", "nosniff");
        res.set("Referrer-Policy", "no-referrer");
        res.set("Permissions-Policy", "microphone=(), camera=(), geolocation=()");
        next();
    });

    // Services: ctx can inject mocks (tests) or pre-wired instances (task 9);
    // fall back to the singleton modules for standalone use.
    const lib = ctx.library || library;
    const dl = ctx.downloads || downloads;
    const pc = ctx.playerController || null;
    const searchTracksFn = ctx.searchTracks || null;
    const pl = ctx.playlists || playlists;
    const lk = ctx.likes || likes;
    const hist = ctx.history || history;
    const rec = ctx.recommendations || recommendations;

    // Restart the bot (token / fingerprint change) only AFTER the HTTP response
    // has been written to the socket. Firing it straight after res.json() sent
    // the process into process.exit(0) while the browser was still reading the
    // body — the dashboard showed "Failed to fetch" even though the token had
    // been saved.
    function restartAfterResponse(res) {
        const fire = () => {
            if (typeof ctx.onBotTokenChanged === "function") ctx.onBotTokenChanged();
        };
        if (res.writableEnded && !res.socket?.writableLength) {
            // Already flushed (tests with a fake res, or a fast localhost).
            setImmediate(fire);
            return;
        }
        let done = false;
        const once = () => { if (!done) { done = true; setImmediate(fire); } };
        res.once("finish", once);
        res.once("close", once);
        // Safety net: never lose the restart if neither event fires.
        setTimeout(once, 1500).unref();
    }

    // Dashboard state broadcaster: coalesces bursts, drops stalled peers, and
    // keeps a ping/pong heartbeat so dead sockets cannot accumulate.
    const broadcaster = createBroadcaster({ getSnapshot: () => stateMod.snapshot() });
    const onChange = () => broadcaster.request("change");

    // Lightweight liveness probe for the local supervisor. No auth, no state
    // mutation, no secrets — it only reports whether the process is alive and
    // where its heap stands so the watchdog can recycle before an OOM.
    app.get("/healthz", (req, res) => {
        const mem = process.memoryUsage();
        res.json({
            ok: true,
            pid: process.pid,
            uptime: Math.round(process.uptime()),
            rss: mem.rss,
            heapUsed: mem.heapUsed,
            botReady: !!stateMod.State.botReady,
            voiceConnected: !!stateMod.State.voiceConnected,
            connected: !!stateMod.State.connected,
        });
    });

    // --- Auth gate: all /api/* except /api/auth/* and /api/stream/* need a valid JWT cookie. ---
    app.use("/api", (req, res, next) => {
        if (req.path.startsWith("/auth/") || req.path === "/auth") return next();
        // Allow unauthenticated internal audio streaming for local Lavalink
        if (req.path.startsWith("/stream/")) return next();
        if (req.path.startsWith("/audio/")) return next();
        if (auth.verifyToken(req)) return next();
        res.status(401).json({ error: "Unauthorized", unAuthed: true });
    });

    // --- Custom HTML gate: protect the dashboard shell BEFORE static runs. ---
    // "/index.html" is listed explicitly because express.static would otherwise
    // serve the shell straight off disk, skipping the login redirect entirely.
    const publicDir = path.join(__dirname, "..", "public");
    const indexFile = path.join(publicDir, "index.html");

    app.get(["/", "/index.html"], (req, res) => {
        if (!auth.verifyToken(req)) return res.redirect("/login");
        // Served directly: express.static below runs with `index: false`, so
        // the shell can only ever come out of this authenticated branch.
        return res.sendFile(indexFile);
    });

    // --- Pretty per-tab URLs (/antrian-putar, /perpustakaan, …). ---
    // Same shell as "/", so a bookmark or shared link opens that tab. The tab
    // itself is picked client-side from location.pathname.
    const TAB_PATHS = ["/pencarian", "/antrian-putar", "/perpustakaan", "/lagu-disukai",
        "/riwayat-putar", "/unduhan", "/pengaturan"];
    app.get(TAB_PATHS, (req, res) => {
        if (!auth.verifyToken(req)) return res.redirect("/login");
        return res.sendFile(indexFile);
    });
    // Playlist detail (/playlist/3) — same shell, the client reads the id.
    app.get("/playlist/:id", (req, res) => {
        if (!auth.verifyToken(req)) return res.redirect("/login");
        return res.sendFile(indexFile);
    });

    // --- Login + static files serving. ---
    app.get("/login", (req, res) => {
        if (auth.verifyToken(req)) return res.redirect("/");
        res.set("Content-Type", "text/html; charset=utf-8");
        res.send(renderLoginPage());
    });
    // `index: false` keeps the shell behind the gate above; assets stay public.
    app.use(express.static(publicDir, { index: false }));

    // JWT-protected login page (served from template, no static file needed)
    function renderLoginPage() {
        return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SelfBotMusic · Login</title>
    <meta name="description" content="Sign in to the SelfBotMusic dashboard." />
    <meta name="theme-color" content="#0e0f12" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet" />
    <style>
        /* Same design tokens as web/src/styles/global.css (grey + orange). */
        :root {
            --bg: #0f0f0f;
            --surface: #181818;
            --surface-2: #202020;
            --border: #333333;
            --border-hover: #404040;
            --text: #ffffff;
            --text-dim: #b3b3b3;
            --text-muted: #737373;
            --accent: #ff6b00;
            --accent-hover: #ff8533;
            --accent-soft: rgba(255, 107, 0, 0.12);
            --error: #ff3b30;
            --radius-sm: 6px;
            --radius-md: 10px;
            --radius-lg: 16px;
        }
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            margin: 0; min-height: 100vh;
            display: grid; place-items: center;
            padding: 24px;
            background:
                radial-gradient(circle at 50% 0%, rgba(255,107,0,0.07) 0, transparent 55%),
                var(--bg);
            font-family: 'Inter', system-ui, -apple-system, sans-serif;
            color: var(--text);
            -webkit-font-smoothing: antialiased;
        }
        .login-card {
            width: min(400px, 100%);
            background: var(--surface);
            border: 1px solid var(--border);
            padding: 32px 28px 28px;
            border-radius: var(--radius-lg);
            box-shadow: 0 24px 64px -24px rgba(0,0,0,0.75);
        }
        .login-logo {
            width: 52px; height: 52px;
            border-radius: var(--radius-md);
            background: var(--accent);
            color: #ffffff;
            font-size: 26px; font-weight: 800;
            display: grid; place-items: center;
            margin-bottom: 18px;
            box-shadow: 0 8px 24px -8px rgba(255,107,0,0.65);
        }
        .login-title { font-size: 21px; font-weight: 700; letter-spacing: -0.4px; }
        .login-sub { color: var(--text-muted); font-size: 13px; margin-top: 5px; }
        .login-form { margin-top: 26px; }
        .login-field { margin-bottom: 16px; }
        .login-field label {
            display: block; font-size: 11px; color: var(--text-muted);
            text-transform: uppercase; letter-spacing: 0.06em;
            font-weight: 600; margin-bottom: 7px;
        }
        .login-field input {
            width: 100%; height: 44px; padding: 0 13px;
            background: var(--surface-2); border: 1px solid var(--border);
            color: var(--text); border-radius: var(--radius-sm);
            font-size: 14px; font-family: inherit; outline: none;
            transition: border-color 150ms ease, box-shadow 150ms ease;
        }
        .login-field input::placeholder { color: var(--text-muted); }
        .login-field input:focus {
            border-color: var(--accent);
            box-shadow: 0 0 0 3px var(--accent-soft);
        }
        .login-btn {
            width: 100%; height: 44px;
            background: var(--accent); color: #ffffff; border: none;
            border-radius: var(--radius-sm); font-size: 14px; font-weight: 600;
            cursor: pointer; transition: background 150ms ease;
            margin-top: 6px;
        }
        .login-btn:hover:not(:disabled) { background: var(--accent-hover); }
        .login-btn:disabled { opacity: 0.6; cursor: not-allowed; }
        .login-error {
            display: none;
            margin-top: 14px; padding: 10px 12px;
            background: rgba(255, 59, 48, 0.1);
            border: 1px solid rgba(255, 59, 48, 0.35);
            border-radius: var(--radius-sm);
            color: #ff8a80; font-size: 12.5px; line-height: 1.5;
        }
        .login-error.visible { display: block; }
    </style>
</head>
<body>
    <div class="login-card">
        <div class="login-logo">S</div>
        <div class="login-title">SelfBotMusic</div>
        <p class="login-sub">Sign in to your dashboard</p>
        <form class="login-form" id="loginForm">
            <div class="login-field">
                <label for="password">Password</label>
                <input id="password" type="password" name="password" autocomplete="current-password" required placeholder="Enter password" />
            </div>
            <button type="submit" class="login-btn">Sign In</button>
            <div class="login-error" id="loginError" role="alert"></div>
        </form>
    </div>
    <script>
        document.getElementById('loginForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const form = e.target;
            const btn = form.querySelector('button');
            const errorBox = document.getElementById('loginError');
            const pwd = form.password.value;

            errorBox.classList.remove('visible');
            btn.disabled = true;
            btn.textContent = 'Signing in…';
            try {
                const res = await fetch('/api/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: pwd })
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok && data.ok) {
                    window.location.href = '/';
                    return;
                }
                // Inline message instead of a native alert().
                errorBox.textContent = data.error || 'Login failed';
                errorBox.classList.add('visible');
            } catch (err) {
                errorBox.textContent = 'Network error: ' + err.message;
                errorBox.classList.add('visible');
            }
            btn.disabled = false;
            btn.textContent = 'Sign In';
        });
    </script>
</body>
</html>`;
    }

    // === Auth endpoints ===
    app.get("/api/auth/status", (req, res) => {
        const rt = ctx.RuntimeSnapshot();
        const needsSetup = !rt.lavaHost || !rt.lavaPass
            || !rt.guildId || !rt.channelId;
        const verified = auth.verifyToken(req);
        if (req.query.whoami === "1") {
            return res.json({ authed: verified, role: verified ? "admin" : null });
        }
        res.json({ authed: verified, needsSetup });
    });

    app.post("/api/auth/login", (req, res) => {
        // Login rate limit key. Traffic arrives through the Cloudflare tunnel
        // from 127.0.0.1, so req.ip is always the same value for every visitor:
        // one attacker would exhaust the 10/min budget and lock the owner out.
        // Cloudflare overwrites CF-Connecting-IP on every proxied request, so
        // that header identifies the real client. Direct localhost requests
        // (dev, curl) have no header and fall back to req.ip.
        const ip = req.headers["cf-connecting-ip"] || req.ip || "?";
        if (!auth.attemptsAllowed(ip)) {
            // 10 failures per rolling minute; no separate lockout. Tell the client
            // exactly when the oldest failure drops out of the window.
            const retryAfter = auth.loginRetryAfterSeconds(ip);
            res.set("Retry-After", String(retryAfter));
            return res.status(429).json({
                error: `Too many failed attempts (${auth.LOGIN_MAX_TRIES}/minute). Try again in ${retryAfter}s.`,
                retryAfter,
            });
        }
        const pw = req.body?.password;
        if (!pw) {
            auth.recordLoginAttempt(ip, false);
            return res.status(400).json({ error: "Password required" });
        }
        if (!auth.verifyPassword("admin", pw)) {
            auth.recordLoginAttempt(ip, false);
            return res.status(401).json({ error: "Wrong password" });
        }
        auth.recordLoginAttempt(ip, true);
        auth.pruneAttempts();
        db.db.prepare("UPDATE users SET last_login = ? WHERE username = ?").run(Date.now(), "admin");
        auth.issueToken(res, req);
        db.audit("login_ok", String(ip));
        console.log(`🔐 Login from ${ip}`);
        res.json({ ok: true, role: "admin" });
    });

    app.post("/api/auth/logout", (req, res) => {
        res.clearCookie(auth.SESSION_COOKIE, { path: "/" });
        db.audit("logout", null);
        res.json({ ok: true });
    });

    app.post("/api/auth/change-password", (req, res) => {
        if (!auth.verifyToken(req)) return res.status(401).json({ error: "Unauthorized" });
        const { current, next: nextPw } = req.body || {};
        if (!current || !nextPw) return res.status(400).json({ error: "Current and new password are required" });
        if (String(nextPw).length < 4) return res.status(400).json({ error: "New password must be ≥ 4 characters" });
        if (String(nextPw).length > 256) return res.status(400).json({ error: "New password too long" });
        if (!auth.verifyPassword("admin", current)) return res.status(401).json({ error: "Current password is wrong" });
        auth.setPassword("admin", nextPw);
        db.audit("password_changed", "length=" + String(nextPw).length);
        auth.issueToken(res, req);
        res.json({ ok: true });
    });

    // === Public API ===
    app.get("/api/state", (_req, res) => {
        // needsSetup in State is a static boot default; compute it from the
        // live config like /api/auth/status does, otherwise it stays true
        // forever even after Lavalink + guild/channel are configured.
        const rt = ctx.RuntimeSnapshot();
        const needsSetup = !rt.lavaHost || !rt.lavaPass
            || !rt.guildId || !rt.channelId;
        if (pc && typeof pc.getSnapshot === "function") {
            ctx.syncStateFromPlayer?.();
            // The player snapshot carries its own `lastError` (a playback
            // failure). Spreading it last used to clobber State.lastError, so a
            // dead Discord token showed no banner: the dashboard looked "fine"
            // while the bot had never logged in. Keep the two channels separate:
            // playback failures arrive as `playbackError` via syncStateFromPlayer.
            const { lastError: _playbackError, ...playerState } = pc.getSnapshot();
            return res.json({ ...stateMod.snapshot(), ...playerState, needsSetup });
        }
        ctx.syncStateFromPlayer();
        res.json({ ...stateMod.snapshot(), needsSetup });
    });

    app.get("/api/config", (_req, res) => {
        res.json(cfg.publicConfig(ctx.RuntimeSnapshot()));
    });

    // --- Discord bot token (settable from the dashboard) ---
    // The token is validated against Discord before it is stored, so a typo
    // cannot silently knock the bot offline. It is never echoed back — the
    // response only says whether one is saved and where it came from.
    app.post("/api/bot-token", async (req, res) => {
        try {
            const raw = String(req.body?.token || "").trim().replace(/^(Bot|Bearer)\s+/i, "");
            if (!raw) return res.status(400).json({ error: "Token tidak boleh kosong" });
            if (raw.length < 40) return res.status(400).json({ error: "Token terlalu pendek — salin token lengkap dari Discord" });

            // Validate against Discord: GET /users/@me with the token.
            let me = null;
            try {
                const r = await fetch("https://discord.com/api/v10/users/@me", {
                    headers: { Authorization: raw, "User-Agent": "Mozilla/5.0" },
                });
                if (r.status === 401) return res.status(400).json({ error: "Token ditolak Discord (401 Unauthorized) — token salah atau sudah kedaluwarsa" });
                if (!r.ok) return res.status(400).json({ error: `Discord membalas ${r.status} saat memeriksa token` });
                me = await r.json();
            } catch (e) {
                return res.status(502).json({ error: `Tidak bisa memeriksa token ke Discord: ${e.message}` });
            }

            db.setSetting("discord_token", raw);
            db.audit("bot_token_set", me?.username ? `@${me.username}` : "saved");
            res.json({
                ok: true,
                user: me?.username ? { username: me.username, id: me.id } : null,
                restart: true,
            });
            // Restart AFTER the response is fully flushed. Calling the hook
            // right after res.json() raced the client: the process exited
            // while the browser was still reading the body and the dashboard
            // showed "Failed to fetch" even though the token was saved.
            restartAfterResponse(res);
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    app.delete("/api/bot-token", (req, res) => {
        try {
            db.setSetting("discord_token", "");
            db.audit("bot_token_cleared", null);
            res.json({ ok: true, restart: true });
            restartAfterResponse(res);
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    // --- Fingerprint browser untuk login token ---
    // Discord memutus sesi kalau client tidak terlihat seperti browser asal
    // token. Simpan preset / User-Agent manual ke settings; client dibuat
    // ulang saat boot, jadi perubahan memicu restart seperti ganti token.
    const fpMod = require("./fingerprint");
    app.post("/api/fingerprint", (req, res) => {
        try {
            const patch = fpMod.normalisePatch(req.body || {});
            if ("preset" in patch) db.setSetting("discord_fingerprint", patch.preset);
            if ("userAgent" in patch) db.setSetting("discord_user_agent", patch.userAgent);
            if ("build" in patch) db.setSetting("discord_build", patch.build);
            db.audit("fingerprint_set", patch.userAgent ? `ua=${patch.userAgent.slice(0, 60)}` : (patch.preset || ""));
            const fp = fpMod.buildFingerprint(fpMod.loadRaw(db));
            res.json({
                ok: true,
                restart: true,
                fingerprint: fpMod.loadRaw(db),
                applied: { browser: fp.browser, browserVersion: fp.browserVersion, os: fp.os, build: fp.clientBuild, ua: fp.ua },
            });
            restartAfterResponse(res);
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    // --- Manual connect (re-build the Poru node, wait, then joinVC) ---
    app.post("/api/connect", async (_req, res) => {
        try {
            if (!stateMod.State.botReady) return res.status(503).json({ error: "Discord bot is not ready" });
            const rt = ctx.RuntimeSnapshot();
            if (!rt.guildId || !rt.channelId) {
                return res.status(400).json({ error: "Set Guild + Voice Channel in Settings first", code: "MISSING_IDS" });
            }
            // SAFETY: confirm guild + channel + permissions BEFORE joining.
            try { await ctx.probePermissions(rt.guildId, rt.channelId); }
            catch (e) { return res.status(400).json({ error: e.message, code: e.code || "PROBE" }); }

            // Lavalink is OPTIONAL. When it is configured but unreachable, we must
            // still join voice so downloaded tracks can be played offline — a bad
            // Lavalink setting should degrade to local mode, not block Connect.
            const hasLavalinkConfig = !!(rt.lavaHost && rt.lavaPass);
            let lavalinkUp = false;
            let lavalinkError = null;
            if (hasLavalinkConfig) {
                try {
                    // Manual reconnect: force a rebuild if the previous node's
                    // socket died (auto-reconnect is disabled on purpose).
                    await ctx.ensurePoru({ force: true });
                    const t0 = Date.now();
                    while (!stateMod.State.connected && Date.now() - t0 < 15000) {
                        await new Promise((r) => setTimeout(r, 200));
                    }
                    lavalinkUp = !!stateMod.State.connected;
                    if (!lavalinkUp) lavalinkError = "Lavalink tidak merespons dalam 15 detik";
                } catch (e) {
                    lavalinkError = e.message;
                }
                if (!lavalinkUp) {
                    console.warn(`⚠️  Lavalink tidak tersedia (${lavalinkError}) — melanjutkan dalam mode lokal`);
                }
            }

            // The user wants: connect VC even if there's nothing playing yet.
            // joinVC itself is non-throwing except on permission errors.
            await ctx.joinVC(rt.guildId, rt.channelId, { lavalinkUp });
            console.log(`🔌 Manual connect → guild=${rt.guildId} channel=${rt.channelId} (${lavalinkUp ? "lavalink" : "lokal"})`);
            res.json({
                ok: true,
                guildId: rt.guildId,
                channelId: rt.channelId,
                voiceConnected: true,
                mode: lavalinkUp ? "lavalink" : "local",
                ...(lavalinkError ? { warning: `Mode lokal: ${lavalinkError}` } : {}),
            });
        } catch (e) {
            console.error("api/connect:", e);
            res.status(500).json({ error: e.message, code: e.code || "JOIN" });
        }
    });

    // /api/leave is the name the older dashboard/scripts used; keep it as an
    // alias of /api/disconnect so a 404 doesn't look like "leave failed".
    const leaveVC = async (req, res) => {
        try {
            const force = !!(req.body && req.body.force);
            await ctx.leaveVC(force);
            res.json({ ok: true });
        } catch (e) {
            console.error("api/disconnect:", e);
            res.status(409).json({ error: e.message });
        }
    };
    app.post("/api/disconnect", leaveVC);
    app.post("/api/leave", leaveVC);

    // --- Playback endpoints (single queue owner: PlayerController). ---
    // The legacy Poru queue path is intentionally gone: two queue owners
    // drifted apart. If the controller is unavailable these routes fail
    // loudly instead of silently using a second scheduler.
    app.post("/api/play", async (req, res) => {
        try {
            const query = req.body?.query || "";
            const requester = req.body?.requester || "Web";
            if (!query) return res.status(400).json({ error: "Query required" });
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            if (typeof searchTracksFn !== "function") {
                return res.status(400).json({ error: "Search service unavailable" });
            }
            // `all: true`: a playlist/album link must return every track, not
            // just its first song.
            const tracks = await searchTracksFn(query, requester, { all: true });
            if (!tracks || !tracks.length) return res.status(400).json({ error: "No results" });
            const rows = [];
            for (const info of tracks) {
                // One malformed row must not abort the rest of a playlist.
                try {
                    const row = lib.upsertFromLavalink(info);
                    if (row) rows.push(row);
                } catch (e) {
                    console.warn("api/play: skipping malformed track:", e.message);
                }
            }
            if (!rows.length) return res.status(400).json({ error: "No playable tracks" });
            // "Putar" means play now, not append to the end of the queue.
            const r = await pc.playNow(rows, requester);
            return res.json({ ok: true, track: r });
        } catch (e) {
            console.error("api/play:", e.message);
            res.status(400).json({ error: e.message });
        }
    });

    app.post("/api/skip", async (_req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            // skip() advances exactly one track even in TRACK loop; next()
            // is reserved for natural track-end events (which must honour
            // TRACK loop).
            const r = typeof pc.skip === "function" ? await pc.skip() : await pc.next();
            return res.json({ ok: true, ...(r || {}) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/stop", async (_req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            await pc.stop();
            // Match legacy Stop behavior: also leave the voice channel.
            try { await ctx.leaveVC(true); } catch {}
            return res.json({ ok: true });
        }
        catch (e) { res.status(400).json({ error: e.message }); }
    });

    // Idempotent: a double-click or a network retry must not resume.
    // Callers use /api/resume to unpause.
    app.post("/api/pause", async (req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            if (pc.paused) return res.json({ ok: true, paused: true, noop: true });
            return res.json({ ok: true, ...(await pc.pause()) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/resume", async (_req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            // Idempotent: resuming when nothing is paused is a no-op, not an error.
            if (!pc.paused) return res.json({ ok: true, paused: false, noop: true });
            return res.json({ ok: true, ...(await pc.resume()) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/volume", async (req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            // A missing volume is not "maximum": reject anything that is not a
            // real number instead of letting NaN coerce to 100.
            const raw = req.body?.volume;
            const num = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
            if (typeof num !== "number" || !Number.isFinite(num)) {
                return res.status(400).json({ error: "volume harus berupa angka 0..100" });
            }
            // Negative is a client bug, not "volume 0". >100 is capped instead:
            // old clients still post 200 and the ceiling lives in setVolume().
            if (num < 0) {
                return res.status(400).json({ error: "volume harus berupa angka 0..100" });
            }
            return res.json({ ok: true, ...(await pc.setVolume(num)) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/loop", async (req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            // Explicit mode must be 0..2 — a typo used to cycle the mode instead,
            // so "mode":"x" silently changed loop and hid the client bug.
            const hasMode = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "mode");
            if (hasMode) {
                const mode = req.body.mode;
                const n = typeof mode === "string" && mode.trim() !== "" ? Number(mode) : mode;
                if (!Number.isInteger(n) || n < 0 || n > 2) {
                    return res.status(400).json({ error: "mode harus 0, 1, atau 2" });
                }
                return res.json({ ok: true, ...pc.setLoop(n) });
            }
            return res.json({ ok: true, ...pc.cycleLoop() });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/clear", async (_req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            return res.json({ ok: true, ...pc.clearQueue() });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.delete("/api/queue/:idx", async (req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            const idx = Number(req.params.idx);
            // Dashboard indices start at the current track (0); the controller
            // keeps played entries internally for QUEUE loop / history.
            return res.json({ ok: true, ...pc.removeAt(pc.fromUiIndex(idx)) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === New library / download / queue endpoints ===
    app.post("/api/search", async (req, res) => {
        try {
            const query = String(req.body?.query || "").trim();
            if (!query) return res.status(400).json({ error: "Query required" });
            const requester = req.body?.requester || "Web";
            // `all: true` is what makes a PLAYLIST return its full track list
            // (a plain text query still resolves to a single best match inside
            // `_searchTracks`). Taking only infos[0] here is why pasting a
            // Spotify playlist link returned just its first song.
            const infos = await searchTracksFn(query, requester, { all: true });
            if (!infos || !infos.length) return res.status(404).json({ error: "No results" });

            // ponytail: searching must NOT write into `tracks`. A song enters the
            // library only when it is played/queued — /api/queue/from-search
            // upserts the real row. Serialising raw Poru tracks keeps search a
            // pure read.
            const serialise = (item) => {
                const info = item.info || item;
                return {
                    id: null,
                    title: info.title || "Unknown",
                    author: info.author || info.artist || "Unknown",
                    duration: info.length ?? info.duration_ms ?? info.duration ?? 0,
                    uri: info.uri || "",
                    thumbnail: info.artworkUrl
                        || (info.identifier ? `https://i.ytimg.com/vi/${info.identifier}/hqdefault.jpg` : "")
                        || "",
                    downloaded: false,
                    downloading: false,
                    // Opaque handle so play/queue can resolve the exact track
                    // without re-searching. encode() is Poru's serialised track.
                    encoded: item.track || item.encoded || null,
                    sourceName: info.sourceName || null,
                    identifier: info.identifier || null,
                };
            };
            res.json(infos.map(serialise));
        } catch (e) {
            console.error("api/search:", e.message);
            res.status(400).json({ error: e.message });
        }
    });

    app.get("/api/library/tracks", (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10);
            const offset = parseInt(req.query.offset, 10);
            const { tracks, total } = lib.list({
                query: typeof req.query.query === "string" ? req.query.query : undefined,
                filter: req.query.filter || "all",
                limit: Number.isInteger(limit) && limit >= 0 ? limit : 50,
                offset: Number.isInteger(offset) && offset >= 0 ? offset : 0,
            });
            res.json({
                tracks: tracks.map((row) => {
                    const t = serializeApiTrack(row);
                    t.downloading = dl.isDownloading(row.id);
                    return t;
                }),
                total,
            });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/library/upload", (req, res) => {
        uploads.handleUpload(req, res);
    });

    app.delete("/api/library/tracks/:id/file", (req, res) => {
        try {
            const row = lib.removeFile(Number(req.params.id));
            if (!row) return res.status(404).json({ error: "Track not found" });
            res.json({ ok: true });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.delete("/api/library/tracks/:id", (req, res) => {
        try {
            const id = Number(req.params.id);
            if (pc && pc.isPlayingTrack(id)) {
                return res.status(400).json({ error: "Cannot delete currently playing track" });
            }
            lib.remove(id);
            res.json({ ok: true });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.get("/api/library/tracks/:id/cover", (req, res) => {
        try {
            const row = lib.getById(Number(req.params.id));
            if (!row || !row.cover_path) {
                return res.status(404).json({ error: "Cover not found" });
            }
            const coverPath = lib.resolveCoverPath(row.cover_path);
            if (!require("fs").existsSync(coverPath)) {
                return res.status(404).json({ error: "Cover not found" });
            }
            // The path is already validated by resolveCoverPath (numeric
            // filename + whitelisted extension), so `dotfiles: "allow"` is safe.
            // Without it, `send` 404s whenever DATA_DIR sits under a dotted
            // directory (e.g. TMPDIR=/home/user/.hermes/...) even though the
            // file exists.
            res.sendFile(coverPath, { dotfiles: "allow" });
        } catch (e) { res.status(404).json({ error: "Cover not found" }); }
    });

    app.post("/api/downloads", (req, res) => {
        try {
            // yt-dlp downloads straight from the URL already stored in tracks.uri,
            // so a Lavalink node is NOT required — downloads stay available in
            // offline mode.
            const ids = req.body?.trackIds;
            if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) {
                return res.status(400).json({ error: "trackIds must be an array of integers" });
            }
            const queued = dl.enqueue(ids);
            res.json({ ok: true, queued });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.get("/api/downloads", (_req, res) => {
        res.json({ downloads: dl.list() });
    });

    app.delete("/api/downloads/:id", (req, res) => {
        try {
            dl.cancel(Number(req.params.id));
            res.json({ ok: true });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // Play/queue a track that came from /api/search. Search itself is a pure
    // read and returns no library id — the row is created HERE, at the moment
    // the user actually plays or queues the song. This is the single path that
    // turns a search result into a library entry.
    app.post("/api/queue/from-search", async (req, res) => {
        try {
            const t = req.body?.track;
            if (!t || typeof t !== "object") {
                return res.status(400).json({ error: "track object required" });
            }
            const info = {
                title: t.title || "Unknown",
                author: t.author || t.artist || "Unknown",
                length: t.duration || t.duration_ms || 0,
                uri: t.uri || "",
                artworkUrl: t.thumbnail || "",
                identifier: t.identifier || "",
                sourceName: t.sourceName || "youtube",
            };
            if (!info.identifier && info.uri) {
                try { info.identifier = new URL(info.uri).searchParams.get("v") || ""; } catch {}
            }
            if (!info.identifier) return res.status(400).json({ error: "track has no identifier" });

            const row = lib.upsertFromLavalink(info);
            // Carry the encoded blob from search so the engine can play the
            // exact track without a second network resolve — and persist it, so
            // every later play of this row is a local lookup too.
            if (t.encoded) {
                row.encoded = t.encoded;
                if (typeof lib.attachEncoded === "function") {
                    try { lib.attachEncoded(row.id, t.encoded); } catch { /* best effort */ }
                }
            }
            const requester = req.body?.requester || "Web";
            const action = req.body?.action === "queue" ? "queue" : "play";

            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            const r = action === "queue"
                ? await pc.enqueue([row], requester)
                : await pc.playNow([row], requester);
            res.json({ ok: true, trackId: row.id, action, ...(r || {}) });
        } catch (e) {
            console.error("api/queue/from-search:", e.message);
            res.status(400).json({ error: e.message });
        }
    });

    app.post("/api/queue/add", async (req, res) => {
        try {
            const ids = req.body?.trackIds;
            if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) {
                return res.status(400).json({ error: "trackIds must be an array of integers" });
            }
            const requester = req.body?.requester || "Web";
            const tracks = ids.map((id) => lib.getById(id)).filter(Boolean);
            if (!tracks.length) return res.status(404).json({ error: "No valid tracks found" });
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            await pc.enqueue(tracks, requester);
            res.json({ ok: true, count: tracks.length });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/queue/play-now", async (req, res) => {
        try {
            const ids = req.body?.trackIds;
            if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) {
                return res.status(400).json({ error: "trackIds must be an array of integers" });
            }
            const requester = req.body?.requester || "Web";
            const tracks = ids.map((id) => lib.getById(id)).filter(Boolean);
            if (!tracks.length) return res.status(404).json({ error: "No valid tracks found" });
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            const r = await pc.playNow(tracks, requester);
            res.json({ ok: true, count: tracks.length, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === Tahap 2: Play Next, Shuffle, Queue Reorder, Jump ===
    app.post("/api/queue/play-next", async (req, res) => {
        try {
            const ids = req.body?.trackIds;
            if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) {
                return res.status(400).json({ error: "trackIds must be an array of integers" });
            }
            const requester = req.body?.requester || "Web";
            const tracks = ids.map((id) => lib.getById(id)).filter(Boolean);
            if (!tracks.length) return res.status(404).json({ error: "No valid tracks found" });
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            const r = pc.playNext(tracks, requester);
            res.json({ ok: true, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/queue/shuffle", (_req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            res.json({ ok: true, ...pc.shuffle() });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/queue/reorder", (req, res) => {
        try {
            const { oldIndex, newIndex } = req.body || {};
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            res.json({ ok: true, ...pc.reorder(pc.fromUiIndex(oldIndex), pc.fromUiIndex(newIndex)) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/queue/jump", async (req, res) => {
        try {
            const { index } = req.body || {};
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            await pc.jumpTo(pc.fromUiIndex(index));
            res.json({ ok: true, index: Number(index) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === Tahap 2: Playlists API ===
    app.get("/api/playlists", (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10);
            const offset = parseInt(req.query.offset, 10);
            res.json(pl.listPlaylists({ limit, offset }));
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/playlists", (req, res) => {
        try {
            const { name, description } = req.body || {};
            const created = pl.createPlaylist(name, description);
            res.status(201).json({ ok: true, playlist: created });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.get("/api/playlists/:id", (req, res) => {
        try {
            const playlist = pl.getPlaylistById(Number(req.params.id));
            if (!playlist) return res.status(404).json({ error: "Playlist not found" });
            res.json({ ok: true, playlist });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.patch("/api/playlists/:id", (req, res) => {
        try {
            const updated = pl.updatePlaylist(Number(req.params.id), req.body || {});
            res.json({ ok: true, playlist: updated });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.delete("/api/playlists/:id", (req, res) => {
        try {
            const r = pl.deletePlaylist(Number(req.params.id));
            if (!r.deleted) return res.status(404).json({ error: "Playlist not found" });
            res.json({ ok: true });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.get("/api/playlists/:id/tracks", (req, res) => {
        try {
            res.json(pl.getPlaylistTracks(Number(req.params.id)));
        } catch (e) { res.status(404).json({ error: e.message }); }
    });

    app.post("/api/playlists/:id/tracks", (req, res) => {
        try {
            const { trackId } = req.body || {};
            const r = pl.addTrackToPlaylist(Number(req.params.id), Number(trackId));
            res.json({ ok: true, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.delete("/api/playlists/:id/tracks/:trackId", (req, res) => {
        try {
            const r = pl.removeTrackFromPlaylist(Number(req.params.id), Number(req.params.trackId));
            res.json({ ok: true, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/playlists/:id/reorder", (req, res) => {
        try {
            const { trackIdsOrder } = req.body || {};
            const r = pl.reorderPlaylistTracks(Number(req.params.id), trackIdsOrder);
            res.json({ ok: true, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === Tahap 2: Likes API ===
    app.get("/api/likes", (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10);
            const offset = parseInt(req.query.offset, 10);
            res.json(lk.listLikes({ limit, offset }));
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/likes/:trackId", (req, res) => {
        try {
            const r = lk.toggleLike(Number(req.params.trackId));
            res.json({ ok: true, ...r });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.get("/api/likes/:trackId", (req, res) => {
        try {
            const liked = lk.isLiked(Number(req.params.trackId));
            res.json({ liked, track_id: Number(req.params.trackId) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === Tahap 2: History API ===
    app.get("/api/history", (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10);
            const offset = parseInt(req.query.offset, 10);
            res.json(hist.listHistory({ limit, offset }));
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === Tahap 4: Autoplay & Recommendations API ===
    app.get("/api/recommendations", async (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10) || 10;
            const currentTrackId = req.query.currentTrackId ? Number(req.query.currentTrackId) : null;
            const currentTrack = currentTrackId ? lib.getById(currentTrackId) : null;
            const recs = await rec.getRecommendations(currentTrack, { limit });
            res.json({ recommendations: recs });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/autoplay", async (req, res) => {
        try {
            if (!pc) return res.status(503).json({ error: "Player controller not available" });
            const enable = req.body?.enabled;
            if (typeof enable === "boolean") {
                pc.autoplayEnabled = enable;
                return res.json({ ok: true, autoplayEnabled: pc.autoplayEnabled });
            }
            // Manual trigger: queue one recommendation
            const currentTrack = stateMod.State.playing;
            const nextTrack = await rec.getAutoplayRecommendations(currentTrack ? { id: currentTrack.id, title: currentTrack.title, artist: currentTrack.author } : null, { count: 1 });
            if (!nextTrack.length) return res.status(404).json({ error: "No recommendations available" });
            await pc.playNext(nextTrack, "Autoplay");
            res.json({ ok: true, queued: nextTrack });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // Debug: what voice credentials does the Lavalink player actually hold?
    app.get("/api/debug/player", async (req, res) => {
        try {
            const p = ctx.getPlayer?.();
            const latest = ctx.voiceLatest ? ctx.voiceLatest() : null;
            if (!p) return res.json({ player: null, latest });
            const v = p.connection?.voice || {};
            let nodeView = null;
            try {
                const all = await p.node.rest.getAllPlayers();
                const entry = Array.isArray(all) ? all.find((x) => x.guildId === p.guildId) : all?.[p.guildId];
                if (entry) nodeView = { state: entry.state, paused: entry.paused, voice: entry.voice ? { sessionId: String(entry.voice.sessionId || "").slice(0, 8), channelId: entry.voice.channelId, endpointHasPath: /\d{10,}/.test(entry.voice.endpoint || ""), endpoint: String(entry.voice.endpoint || "").slice(0, 60) } : null };
            } catch (e) { nodeView = { error: e.message }; }
            res.json({
                latest: latest ? { endpoint: latest.server?.endpoint, hasToken: !!latest.server?.token } : null,
                nodeView,
                // The env flag alone used to be enough, so any valid JWT (a
                // browser session) could read the Discord voice token. Now the
                // secret must also match a per-request header, and the token is
                // masked to its last 4 characters.
                fullVoice: ctx.qaDebugAllowed?.(req)
                    ? {
                        sessionId: v.sessionId,
                        token: v.token ? String(v.token).slice(-4) : null,
                        endpoint: v.endpoint,
                        nodeSessionId: p.node?.sessionId || p.node?.session?.sessionId || null,
                    }
                    : undefined,
                guildId: p.guildId,
                voiceChannel: p.voiceChannel,
                node: p.node?.name,
                state: p.state,
                paused: p.paused,
                playing: p.currentTrack?.info?.title || null,
                position: p.position,
                voice: {
                    sessionId: v.sessionId ? String(v.sessionId).slice(0, 8) : null,
                    hasToken: !!v.token,
                    endpoint: v.endpoint || null,
                    channelId: v.channelId || null,
                },
                connectionSessionId: p.connection?.sessionId || null,
            });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // Probe semua node (utama + cadangan) supaya UI bisa menampilkan
    // terhubung/terputus per node, bukan cuma node yang sedang aktif.
    // Probe node: cache 30s + timeout 2s. Node cadangan yang mati (serenetia
    // 4s timeout) bikin tiap poll dashboard /api/lavalink-nodes status 4s.
    let nodeProbeCache = { at: 0, key: "", data: null };
    async function probeNodes() {
        const nodes = cfg.allNodes(ctx.RuntimeSnapshot());
        const key = nodes.map((n) => `${n.host}:${n.port || 443}`).join(",");
        if (nodeProbeCache.data && nodeProbeCache.key === key
            && Date.now() - nodeProbeCache.at < 30000) {
            return { nodes, probes: nodeProbeCache.data };
        }
        const probes = await Promise.all(nodes.map(async (n) => {
            const base = `${n.secure !== false ? "https" : "http"}://${n.host}:${n.port || 443}`;
            const t0 = Date.now();
            try {
                const r = await fetch(`${base}/v4/info`, {
                    headers: { Authorization: n.password || "" },
                    signal: AbortSignal.timeout(2000),
                });
                return { ok: r.ok, ms: Date.now() - t0 };
            } catch {
                return { ok: false, ms: Date.now() - t0 };
            }
        }));
        nodeProbeCache = { at: Date.now(), key, data: probes };
        return { nodes, probes };
    }

    app.get("/api/lavalink-nodes/status", async (_req, res) => {
        try {
            const { nodes, probes } = await probeNodes();
            const out = nodes.map((n, i) => ({
                host: n.host, port: n.port || 443, ok: probes[i].ok, ms: probes[i].ms,
            }));
            res.json({ status: out });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // --- Daftar node Lavalink (utama + cadangan), bisa diedit dari UI ---
    // Node pertama di daftar = utama. Menyimpan daftar tidak mengubah koneksi
    // yang sedang jalan kecuali host utama berubah (itu lewat /api/settings).
    app.get("/api/lavalink-nodes", async (_req, res) => {
        try {
            // Password tidak pernah dikirim balik ke browser — hanya presence.
            // Status (ok/ms) digabung dari probe yang sama dengan /status agar
            // dashboard bisa menandai node mati tanpa panggilan kedua.
            const { nodes, probes } = await probeNodes();
            const list = nodes.map((n, i) => ({
                name: n.name, host: n.host, port: n.port,
                secure: n.secure !== false, hasPassword: !!n.password,
                ok: probes[i].ok, ms: probes[i].ms,
            }));
            res.json({ nodes: list });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.put("/api/lavalink-nodes", async (req, res) => {
        try {
            const body = req.body || {};
            // Terima body array mentah atau {nodes:[...]} — QA memanggil keduanya.
            let list = Array.isArray(body) ? body : (Array.isArray(body.nodes) ? body.nodes : null);
            if (!list) return res.status(400).json({ error: "nodes harus berupa array" });
            // An empty list silently wiped the saved node passwords (they are
            // only matched by host:port against the previous list) with no way
            // to recover them through the API.
            if (list.length === 0) {
                return res.status(400).json({ error: "minimal satu node harus ada", code: "NODES_EMPTY" });
            }
            // Password yang tidak dikirim (undefined/"") = pakai yang tersimpan
            // untuk host:port yang sama, supaya UI tidak perlu menampilkan secret.
            // Never borrow another node's password (see config.resolveNodePasswords).
            const prevMain = ctx.RuntimeSnapshot();
            const resolved = cfg.resolveNodePasswords(list, cfg.loadNodes(), prevMain);
            list = resolved.nodes;
            const missing = resolved.missing;
            // Refuse to save a node with no password instead of storing "" —
            // an empty password silently 401s at connect time and the bot then
            // fails over to a public node (position stuck 0).
            if (missing.length) {
                return res.status(400).json({
                    error: `password wajib diisi untuk node baru: ${missing.join(", ")}`,
                    code: "NODE_PASSWORD_REQUIRED",
                    hosts: missing,
                });
            }
            // Node pertama = utama → tulis ke key utama juga supaya jalur
            // playback/failover yang lama ikut membaca node yang dipilih UI.
            if (list[0]) {
                // Track is playing and the main node would change: the node
                // cycle destroys the player, so the queue and position would be
                // lost with no warning. Ask for confirmation instead of wiping
                // the user's music silently.
                const switching = String(prevMain.lavaHost || "") !== list[0].host
                    || Number(prevMain.lavaPort || 0) !== list[0].port;
                if (switching && stateMod.State.playing && !body.force) {
                    return res.status(409).json({
                        error: "Lagu sedang diputar — ganti node akan menghentikan playback dan menghapus queue. Kirim ulang dengan force:true kalau yakin.",
                        requiresConfirm: true,
                        playing: stateMod.State.playing?.title || null,
                    });
                }
                // Node publik (serenetia, vinster) memakai Lavalink 4.4/DAVE:
                // frame audio ditahan saat bot sendirian di VC, jadi track
                // diterima tapi posisi tetap 0. Node lokal harus tetap utama;
                // node publik hanya untuk search, bukan playback.
                const isLocalHost = /^(127\.0\.0\.1|localhost|::1)$/.test(list[0].host);
                // Same rule as the automatic failover (poru-manager.nodeCandidates):
                // a public node accepts the track but sends no frames. allowRemote
                // used to override this and left playback dead at position 0 with no
                // verification, so it is now only an escape hatch via env.
                if (!isLocalHost && process.env.SBM_ALLOW_REMOTE_PLAYBACK !== "1") {
                    return res.status(409).json({
                        error: "Node publik tidak mengirim audio (butuh DAVE) — posisi akan tetap 0. Node publik hanya untuk search; pakai node lokal sebagai utama (escape hatch: env SBM_ALLOW_REMOTE_PLAYBACK=1).",
                        requiresConfirm: false,
                        code: "REMOTE_NODE_NO_AUDIO",
                    });
                }
                cfg.saveNodes(list);
                cfg.saveRuntime({
                    lavaHost: list[0].host, lavaPort: list[0].port,
                    lavaPass: list[0].password, lavaSecure: list[0].secure,
                });
                await ctx.applyRuntimeConfig({
                    lavaHost: list[0].host, lavaPort: list[0].port,
                    lavaPass: list[0].password, lavaSecure: list[0].secure,
                });
            } else {
                cfg.saveNodes([]);
            }
            res.json({ ok: true, nodes: cfg.allNodes(ctx.RuntimeSnapshot()).map((n) => ({ name: n.name, host: n.host, port: n.port, secure: n.secure !== false, hasPassword: !!n.password })) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    app.post("/api/settings", async (req, res) => {
        try {
            const body = req.body || {};
            // Loudness levelling is a playback preference, not part of the
            // Lavalink/guild runtime — handle it here so saving it never cycles
            // the node or stops playback.
            if ("loudnessLeveling" in body && ctx.loudness) {
                const on = body.loudnessLeveling !== false && body.loudnessLeveling !== 0
                    && body.loudnessLeveling !== "0";
                ctx.loudness.setEnabled(on);
                db.setSetting("loudness_leveling", on ? "1" : "0");
            }
            const r = await ctx.applyRuntimeConfig(body);
            const rt = ctx.RuntimeSnapshot();
            res.json({ ok: true, changed: r.changed !== false, config: cfg.publicConfig(rt) });
        } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // === HTTP + WS ===
    const server = http.createServer(app);
    // The dashboard socket carries the same state as /api/state; reject
    // upgrades without a valid session cookie (upgrade requests bypass
    // cookie-parser, so read the raw header).
    const wss = new WebSocketServer({
        server,
        verifyClient: (info) => auth.verifyCookieHeader(info.req?.headers?.cookie),
    });
    ctx.wss = wss;
    broadcaster.attach(wss);
    // (Removed unused seq counter — the WebSocket payload already carries 'tag'.)
    wss.on("connection", (ws) => {
        console.log("🔌 Dashboard connected");
        try { ws.send(JSON.stringify({ type: "state", tag: "init", data: stateMod.snapshot() })); } catch {}
    });
    server.on("close", () => broadcaster.stop());

    // Real state changes (play, stop, queue ops, etc.) — coalesced into one
    // serialization per window instead of one per mutation.
    stateMod.emitter.on("change", onChange);
    // Position ticks — same coalescing path, lower priority tag.
    stateMod.emitter.on("tick", () => broadcaster.request("tick"));

    // Streaming endpoint for local library files (used by internal Lavalink playback)
    const STREAM_CONTENT_TYPES = {
        webm: "audio/webm",
        ogg: "audio/ogg",
        opus: "audio/ogg",
        oga: "audio/ogg",
        mp3: "audio/mpeg",
        m4a: "audio/mp4",
        aac: "audio/aac",
        wav: "audio/wav",
        flac: "audio/flac",
    };
    app.get("/api/stream/:id", (req, res) => {
        try {
            // This endpoint bypasses the JWT middleware so a Lavalink node
            // (even in another container) can fetch audio. Keep it closed to
            // the public: loopback, valid session cookie, or the HMAC token
            // embedded in stream URLs by LavalinkEngine.
            const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"]
                .includes(req.socket?.remoteAddress);
            const tokenOk = typeof req.query.token === "string"
                && req.query.token === auth.streamToken();
            if (!isLoopback && !tokenOk && !auth.verifyToken(req)) {
                return res.status(401).send("Unauthorized");
            }
            const id = Number(req.params.id);
            if (!Number.isInteger(id)) return res.status(400).send("Invalid track ID");
            const row = lib.getById(id);
            if (!row || !row.file_path) return res.status(404).send("File not found");
            const filePath = lib.resolveFilePath(row.file_path);
            const fs = require("fs");
            if (!fs.existsSync(filePath)) return res.status(404).send("File missing on disk");

            const stat = fs.statSync(filePath);
            const fileSize = stat.size;
            const contentType = STREAM_CONTENT_TYPES[String(row.format || "").toLowerCase()] || "audio/mpeg";
            const range = req.headers.range;

            if (range) {
                const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
                if (!m || (m[1] === "" && m[2] === "")) {
                    res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
                    return res.end();
                }
                let start;
                let end;
                if (m[1] === "") {
                    // Suffix range: last N bytes.
                    const suffix = parseInt(m[2], 10);
                    start = Math.max(0, fileSize - suffix);
                    end = fileSize - 1;
                } else {
                    start = parseInt(m[1], 10);
                    end = m[2] === "" ? fileSize - 1 : parseInt(m[2], 10);
                }
                if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0
                    || start >= fileSize || end < start) {
                    res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
                    return res.end();
                }
                if (end >= fileSize) end = fileSize - 1;
                const chunksize = (end - start) + 1;
                const file = fs.createReadStream(filePath, { start, end });
                file.on("error", () => { try { res.destroy(); } catch {} });
                res.writeHead(206, {
                    "Content-Range": `bytes ${start}-${end}/${fileSize}`,
                    "Accept-Ranges": "bytes",
                    "Content-Length": chunksize,
                    "Content-Type": contentType,
                });
                file.pipe(res);
            } else {
                res.writeHead(200, {
                    "Content-Length": fileSize,
                    "Content-Type": contentType,
                    "Accept-Ranges": "bytes",
                });
                const file = fs.createReadStream(filePath);
                file.on("error", () => { try { res.destroy(); } catch {} });
                file.pipe(res);
            }
        } catch (e) {
            console.error("api/stream error:", e.message);
            res.status(500).send("Stream error");
        }
    });

    // Audio cache: files downloaded by modules/ytdlp-resolver.js so the node
    // gets a progressive file instead of an unplayable HLS URL. Same gate as
    // /api/stream (loopback or HMAC stream token) — the node has no cookie.
    const AUDIO_TYPES = {
        m4a: "audio/mp4",
        mp4: "audio/mp4",
        webm: "audio/webm",
        opus: "audio/ogg",
        ogg: "audio/ogg",
        mp3: "audio/mpeg",
    };
    app.get("/api/audio/:name", (req, res) => {
        try {
            const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"]
                .includes(req.socket?.remoteAddress);
            const tokenOk = typeof req.query.token === "string"
                && req.query.token === auth.streamToken();
            if (!isLoopback && !tokenOk && !auth.verifyToken(req)) {
                return res.status(401).send("Unauthorized");
            }
            // basename() only: the name comes from the URL.
            const name = path.basename(String(req.params.name || ""));
            if (!/^[a-f0-9]{8,40}\.[a-z0-9]{2,5}$/i.test(name)) {
                return res.status(400).send("Invalid name");
            }
            const fs = require("fs");
            const filePath = path.join(__dirname, "..", "data", "audio-cache", name);
            if (!fs.existsSync(filePath)) return res.status(404).send("File missing");
            const stat = fs.statSync(filePath);
            const fileSize = stat.size;
            const ext = name.split(".").pop().toLowerCase();
            const contentType = AUDIO_TYPES[ext] || "application/octet-stream";

            const range = req.headers.range;
            if (range) {
                const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
                if (!m || (m[1] === "" && m[2] === "")) {
                    res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
                    return res.end();
                }
                let start = m[1] === "" ? Math.max(0, fileSize - parseInt(m[2], 10)) : parseInt(m[1], 10);
                let end = m[2] === "" || m[1] === "" ? fileSize - 1 : parseInt(m[2], 10);
                if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0
                    || start >= fileSize || end < start) {
                    res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
                    return res.end();
                }
                if (end >= fileSize) end = fileSize - 1;
                res.writeHead(206, {
                    "Content-Range": `bytes ${start}-${end}/${fileSize}`,
                    "Accept-Ranges": "bytes",
                    "Content-Length": (end - start) + 1,
                    "Content-Type": contentType,
                });
                const file = fs.createReadStream(filePath, { start, end });
                file.on("error", () => { try { res.destroy(); } catch {} });
                file.pipe(res);
                return;
            }
            res.writeHead(200, {
                "Content-Length": fileSize,
                "Content-Type": contentType,
                "Accept-Ranges": "bytes",
            });
            const file = fs.createReadStream(filePath);
            file.on("error", () => { try { res.destroy(); } catch {} });
            file.pipe(res);
        } catch (e) {
            console.error("api/audio error:", e.message);
            res.status(500).send("Stream error");
        }
    });

    return { app, server };
}

module.exports = { buildServer };
