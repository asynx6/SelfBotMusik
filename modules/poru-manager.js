"use strict";

const { Poru } = require("poru");

// Known-good public nodes used ONLY as failover targets. The user's own node
// from Settings is always tried first; these are tried in order when it never
// becomes ready. A node only counts as working after it sends Lavalink's
// `op: "ready"` frame — a socket that opens and then closes 1006 is not.
// ponytail: hardcoded list; make it a Settings field if it ever needs tuning.
const FALLBACK_NODES = [
    { name: "cadangan-1", host: "lavalinkv4.serenetia.com", port: 443, password: "https://seretia.link/discord", secure: true },
    { name: "cadangan-2", host: "freelavalinkvinster.in", port: 443, password: "youshallnotpass", secure: true },
    { name: "cadangan-3", host: "lavalink.naig.me", port: 443, password: "naig1229", secure: true },
];

// Builds a single shared Poru instance. We start with empty nodes so
// the process boots cleanly even when Lavalink settings are blank.
// ensurePoru() must be called before any node-bound operation.
function createPoru(discordClient) {
    // No reconnect options on purpose: auto-reconnect is disabled (see
    // patch-poru.js — Node.close() no longer calls reconnect()).
    return new Poru(discordClient, [], {
        library: "discord.js",
        defaultPlatform: "ytsearch",
    });
}

// Wire connection-state listeners onto the poru instance; updates State.
// Accept a patch function directly (safer than wrapping the object).
// `opts.onNodeDown(node, code)` fires on a genuine drop (not while index.js is
// rebuilding the node itself) so the caller can schedule a reconnect.
function wirePoruEvents(poru, patch, opts = {}) {
    if (typeof patch !== "function") return;
    // Poru reports one close twice (Node.close -> disconnect() emits, then
    // close() emits again). Dedupe per node so the dashboard doesn't flip
    // offline twice / schedule two reconnects.
    const downReported = new WeakSet();

    poru.on("nodeConnect", (node) => {
        // Poru emits this on WebSocket OPEN, before Lavalink sends its
        // `op: "ready"` frame. A node whose backend is dead (nginx 500 /
        // upstream refused) opens the socket and then dies with 1006 without
        // ever sending ready — marking State.connected here is what made the
        // dashboard flash green for ~2 s and then red. Ready is the signal.
        console.log(`🛰️  Node [${node.name}] socket terbuka — menunggu ready…`);
    });

    // `op: "ready"` is the only proof the node actually works: it carries the
    // sessionId every player API call needs.
    poru.on("raw", (type, packet) => {
        if (type !== "Node" || packet?.op !== "ready") return;
        const live = poru.nodes?.get("main")
            || [...(poru.nodes?.values?.() || [])][0]
            || null;
        const opt = live?.options || {};
        const label = opt.host ? `${opt.host}:${opt.port}` : "";
        console.log(`✅ Node [${live?.name || "main"}] ready ${label} — session ${String(packet.sessionId || "").slice(0, 8)}…`);
        // A node built by a manual reconnect is a NEW object with a NEW
        // sessionId. Existing Poru players still point at the dead node and
        // would PATCH an expired session (404 → silence). Rebind them.
        try {
            poru.players?.forEach((p) => { if (p.node && live && p.node !== live) p.node = live; });
        } catch {}

        try {
            patch({ connected: true, lastError: null, ...(label ? { activeNode: label } : {}) });
        } catch (e) {
            console.error("nodeReady patch:", e.message);
        }
    });

    poru.on("nodeDisconnect", (node, reason) => {
        if (node && downReported.has(node)) return;
        if (node) downReported.add(node);
        let code = reason;
        if (reason && typeof reason === "object") code = reason.reason || reason.code;
        console.warn(`⚠️  Node [${node?.name || "main"}] disconnected: ${code}`);
        if (process.env.SBM_TRACE_WS) {
            console.warn("   stack: " + (new Error().stack || "").split("\n").slice(1, 8).join("\n   "));
        }
        if (code === 4000) {
            console.error("❌ Lavalink rate-limit (4000). Pause and retry later.");
            try { patch({ connected: false, activeNode: "" }); } catch {}
            try { poru.removeNode(node.name); } catch {}
            return;
        }
        try { patch({ connected: false, activeNode: "" }); } catch {}
        // A genuine drop (not an intentional removeNode during a rebuild — the
        // caller ignores it via its own rebuilding flag) schedules a reconnect
        // so a transient 1006 does not leave the node offline forever.
        try { opts.onNodeDown?.(node, code); } catch {}
    });

    poru.on("nodeError", (node, err) => {
        const msg = err?.message || String(err || "");
        console.error(`❌ Node [${node.name}] error: ${msg.slice(0, 240)}`);
        // ponytail: a transient nodeError does NOT mean Lavalink is down.
        // Previously this flipped `connected:false` even while the node's WS
        // stayed alive, so the dashboard's "Lavalink ready" light flickered on
        // and off. The single source of truth is the `ready` frame plus
        // `nodeDisconnect`. Keep the message for diagnostics only.
        try { patch({ lastError: errMessage("Lavalink: koneksi node terputus.", msg) }); } catch {}
    });
}

/**
 * Resolve true when the node sends `op: "ready"` before the timeout (or the
 * socket closes first → false). Used by ensurePoru() to decide whether to
 * keep a candidate node or move on to the next one.
 */
function waitForReady(poru, nodeName = "main", timeoutMs = 9000) {
    return new Promise((resolve) => {
        // A fast node may already have sent ready before we subscribed.
        const node = poru.nodes?.get?.(nodeName);
        if (node?.sessionId) return resolve(true);
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            poru.off("raw", onRaw);
            poru.off("nodeDisconnect", onDisconnect);
            resolve(ok);
        };
        const onRaw = (type, packet) => {
            if (type === "Node" && packet?.op === "ready") finish(true);
        };
        const onDisconnect = (node) => {
            if (!node || node.name === nodeName) finish(false);
        };
        // Do NOT unref this timer. The returned promise can only settle when
        // the timeout fires (or ready/disconnect arrives); an unref'd timer
        // lets Node's event loop drain while the promise is still pending —
        // under node:test that shows up as "Promise resolution is still
        // pending but the event loop has already resolved" (cancelled tests).
        // The timer is cleared in finish() on every other path.
        const timer = setTimeout(() => finish(false), timeoutMs);
        poru.on("raw", onRaw);
        poru.on("nodeDisconnect", onDisconnect);
    });
}

// Ordered candidate list: the user's configured node first, then the saved
// fallback list (Settings → Lavalink nodes, editable from the UI). The
// hardcoded FALLBACK_NODES stays as a last-resort default when the user has
// not configured any.
function nodeCandidates(rt) {
    const configured = { name: "main", host: rt.lavaHost, port: rt.lavaPort, password: rt.lavaPass, secure: rt.lavaSecure };
    let saved = [];
    try { saved = require("./config").loadNodes(); } catch { /* config not wired */ }
    // The hardcoded public nodes are opt-in: failing over to a node the
    // operator never listed silently moved the dashboard onto lavalink.naig.me.
    const extra = process.env.SBM_ALLOW_FALLBACK_NODES === "1" ? FALLBACK_NODES : [];
    const list = [configured];
    for (const f of [...saved, ...extra]) {
        if (!list.some((n) => n.host === f.host && n.port === f.port)) list.push(f);
    }
    // The configured node is always honoured, but an AUTOMATIC failover to a
    // public node is worse than no node: those nodes (DAVE) accept the track
    // and never send audio, so the dashboard shows "Now playing" with position
    // stuck 0 and no error. The PUT guard only covered manual switches; this is
    // the same rule for failover. Public nodes stay usable for search.
    // ponytail: only loopback counts as local (a LAN Lavalink is excluded);
    // widen via SBM_ALLOW_REMOTE_PLAYBACK=1.
    if (process.env.SBM_ALLOW_REMOTE_PLAYBACK === "1" || list.length < 2) return list;
    const isLocal = (n) => /^(127\.0\.0\.1|localhost|::1)$/.test(String(n.host || "").trim().toLowerCase());
    return [list[0], ...list.slice(1).filter(isLocal)];
}

/**
 * Turn raw node/errors into a short Indonesian message while keeping the
 * technical detail — the dashboard shows it and the user may want to copy it.
 */
function errMessage(leader, detail) {
    const d = String(detail || "").replace(/\s+/g, " ").trim();
    if (!d) return leader;
    return `${leader} ${d}`.slice(0, 300);
}

/**
 * How long a candidate node may take to send `op: "ready"`.
 *
 * The old 9 s was shorter than a loaded node's handshake (README: 5–40 s on a
 * public node). A healthy-but-slow node was declared "tidak pernah ready",
 * dropped, and the dashboard reported Lavalink offline even though the node
 * was online. Override with LAVALINK_READY_TIMEOUT_MS.
 */
const READY_TIMEOUT_MS = Number(process.env.LAVALINK_READY_TIMEOUT_MS ?? 15000);

module.exports = {
    createPoru,
    wirePoruEvents,
    waitForReady,
    nodeCandidates,
    FALLBACK_NODES,
    errMessage,
    READY_TIMEOUT_MS,
};
