"use strict";

/**
 * Poru patches required by this bot. Runs from postinstall so `npm install`
 * cannot silently undo them. Idempotent; warns (never crashes) on drift.
 *
 * 1. Rest.js content-type check.
 *    Poru decides between `res.json()` and `res.text()` with an exact string
 *    comparison against "application/json". Real nodes reply with
 *    "application/json; charset=utf-8", so the check fails and the body comes
 *    back as a raw string — every search/resolve then dies with the useless
 *    "Cannot create property 'loadType' on string '<html>…'".
 *
 * 2. Player.js TrackEndEvent for reasons we own.
 *    When WE replace a track (skip / play-now / jump), Lavalink sends
 *    reason="replaced". Poru turns that into `queueEnd` when its own queue is
 *    empty (we clear it on purpose — one owner of the queue). The controller
 *    ignores `replaced` on `trackEnd` but cannot see the reason on `queueEnd`,
 *    so one play-now immediately auto-advanced to the next song. Make Poru
 *    always emit `trackEnd` WITH the reason; the controller already ignores
 *    `replaced` / `cleanup` and advances on `loadFailed` / `finished`.
 */

const fs = require("fs");
const path = require("path");

const REST_TARGET = path.join(__dirname, "..", "node_modules", "poru", "dist", "src", "Node", "Rest.js");
const REST_OLD = 'return req.headers.get("content-type") === "application/json" ? await req.json() : await req.text();';
const REST_NEW = 'return (req.headers.get("content-type") || "").includes("application/json") ? await req.json() : await req.text();';

const PLAYER_TARGET = path.join(__dirname, "..", "node_modules", "poru", "dist", "src", "Player", "Player.js");
const PLAYER_OLD = `                if (["loadFailed", "cleanup", "replaced"].includes(data.reason)) {
                    if (this.queue.length === 0 && this.loop === "NONE") {
                        return this.poru.emit("queueEnd", this);
                    }
                    else {
                        await this.poru.emit("trackEnd", this, this.currentTrack, data);
                        // Cooldown tracking logic for first and second play
                        const now = Date.now();
                        if (!this.lastPlayTimestamp) {
                            this.lastPlayTimestamp = now;
                            setTimeout(async () => {
                                await this.play();
                            }, 3000);
                            return;
                        }
                        const timeSinceLastPlay = now - this.lastPlayTimestamp;
                        if (timeSinceLastPlay <= 5000) {
                            // Add a cooldown of 10 seconds
                            if (!this.cooldown || now - this.cooldown > 10000) {
                                this.cooldown = now;
                                this.lastPlayTimestamp = null; // Reset the timestamp to avoid repeated cooldowns
                                //  this.poru.emit("cooldown", this, 10); // Emit cooldown event (optional)
                                // this.message.delete().catch(e => null)
                                console.log("Cooldown active for 10 seconds due to rapid first and second plays.");
                                return;
                            }
                        }
                        this.lastPlayTimestamp = now; // Update the timestamp for the next play call
                        setTimeout(async () => {
                            await this.play();
                        }, 3000);
                        return;
                    }
                }`;
const PLAYER_NEW = `                if (["loadFailed", "cleanup", "replaced"].includes(data.reason)) {
                    // Keep the reason. Poru's queueEnd here hides it (and its
                    // setTimeout(play) is a second queue scheduler) — one
                    // play-now then auto-advanced to the next song.
                    await this.poru.emit("trackEnd", this, this.currentTrack, data);
                    return;
                }`;

const PLAYER_UNKNOWN_OLD = [
    "            default: {",
    "                throw new Error(`An unknown event: ${data}`);",
    "            }",
].join("\n");
// Plugin-specific events (lavalyrics, sponsorblock, lavasearch …) are not part
// of Poru's switch. Throwing turned every one of them into an
// `unhandledRejection` in the middle of the track lifecycle, which buried the
// real error and, on a node that emits them per track, spammed the log.
const PLAYER_UNKNOWN_NEW = [
    "            default: {",
    "                // Ignore events this Poru build does not model.",
    '                this.poru.emit("debug", `Player -> ${this.guildId}`, `unknown event: ${data?.type || "?"}`);',
    "                break;",
    "            }",
].join("\n");

// --- 4. Node.js auto-reconnect disabled -------------------------------------
// Poru's Node.close() schedules Node.reconnect() on every non-1000 close, and
// Node.open() calls player.restart() for every player (autoResume). On a node
// that drops its socket every few seconds that produced an endless
// connect→disconnect cycle and restarted/cut the track right after playback
// started. Drop the reconnect call: a dropped node stays offline until the
// operator reconnects manually (Connect / Simpan Lavalink / restart).
const NODE_TARGET = path.join(__dirname, "..", "node_modules", "poru", "dist", "src", "Node", "Node.js");
const NODE_CLOSE_OLD = `            if (event !== 1000)
                await this.reconnect();`;
const NODE_CLOSE_NEW = `            // sbm: auto-reconnect disabled — a dropped node stays offline
            // until the operator reconnects manually.`;

// --- 5. Node.disconnect() must close sockets that never finished opening ----
// The stock method returns early when `!this.isConnected`, i.e. while the
// WebSocket is still CONNECTING. removeNode() then deletes the node from the
// map but the half-open socket stays alive as a ghost: it later emits
// `nodeConnect` / `op:"ready"` for a node nobody owns, flipping the dashboard
// online with a dead session. Always tear the socket down. Also drop the
// autoMoveNode loop: with a single "main" node it only produced unhandled
// rejections ("No nodes are avaliable").
const NODE_DISCONNECT_OLD = `    async disconnect() {
        if (!this.isConnected)
            return;
        this.poru.players.forEach(async (player) => {
            if (player.node == this) {
                await player.autoMoveNode();
            }
            ;
        });
        this.ws?.close(1000, "destroy");
        this.ws?.removeAllListeners();
        this.ws = null;
        this.poru.nodes.delete(this.options.name);
        this.poru.emit("nodeDisconnect", this);
    }`;
const NODE_DISCONNECT_NEW = `    async disconnect(event) {
        // sbm: always close the socket, even while it is still CONNECTING.
        this.isConnected = false;
        if (this.ws) {
            this.ws.removeAllListeners();
            try {
                this.ws.close(1000, "destroy");
            }
            catch { }
            this.ws = null;
        }
        this.poru.nodes.delete(this.options.name);
        this.poru.emit("nodeDisconnect", this, event);
    }`;

// --- 6. Node.close() must not emit nodeDisconnect twice ---------------------
// close() calls disconnect() (which emits) and then emits again with the close
// code. The handler saw every drop twice: offline logged twice and two
// reconnect timers scheduled. Pass the code into disconnect() and emit once.
const NODE_CLOSE_DOUBLE_OLD = `            await this.disconnect();
            this.poru.emit("nodeDisconnect", this, event);
            this.poru.emit("debug", this.options.name, \`[Web Socket] Connection closed with Error code: \${event || "Unknown code"}\`);
            // sbm: auto-reconnect disabled — a dropped node stays offline
            // until the operator reconnects manually.`;
const NODE_CLOSE_DOUBLE_NEW = `            await this.disconnect(event);
            // sbm: auto-reconnect disabled — a dropped node is retried by the
            // bot with backoff. disconnect() already emitted nodeDisconnect
            // with the close code, so do not emit it a second time.
            this.poru.emit("debug", this.options.name, \`[Web Socket] Connection closed with Error code: \${event || "Unknown code"}\`);`;

// --- 7. Voice endpoint must KEEP the channel path -----------------------------
// Discord's VOICE_SERVER_UPDATE endpoint is `seas.discord.media:443/<channelId>`.
// The voice gateway now answers 404 on `/` — only `/<channelId>/` upgrades
// (verified: wss://host:443/?v=8 -> 404, wss://host:443/<id>/?v=8 -> OPEN).
// So pass the endpoint verbatim; do NOT strip anything after the slash.
const CONNECTION_TARGET = path.join(__dirname, "..", "node_modules", "poru", "dist", "src", "Player", "Connection.js");
const CONNECTION_ENDPOINT_OLD = `        this.voice.endpoint = data.endpoint;`;
const CONNECTION_ENDPOINT_NEW = `        // sbm: keep the whole voice endpoint (host:port/<channelId>) verbatim.\n        this.voice.endpoint = String(data.endpoint || "");`;
// Repair installs that already carry the old (wrong) strip patch.
const CONNECTION_ENDPOINT_OLDPATCH_OLD = [
    "        // sbm: strip the trailing /path from the voice endpoint — the node",
    "        // must dial host:port, not host:port/<channelId>.",
    '        this.voice.endpoint = String(data.endpoint || "").replace(' + String.raw`/\/.*$/` + ', "");'
].join("\n");

function patch(target, oldText, newText, label, marker) {
    if (!fs.existsSync(target)) {
        console.warn(`[patch-poru] ${label}: poru not installed yet — skipping`);
        return;
    }
    const src = fs.readFileSync(target, "utf8");
    if (src.includes(marker)) return; // already patched
    if (!src.includes(oldText)) {
        console.warn(`[patch-poru] ${label}: pattern changed upstream — verify manually`);
        return;
    }
    fs.writeFileSync(target, src.replace(oldText, newText));
    console.log(`[patch-poru] patched ${label}`);
}

function main() {
    patch(REST_TARGET, REST_OLD, REST_NEW, "content-type check", '.includes("application/json") ? await req.json()');
    patch(PLAYER_TARGET, PLAYER_OLD, PLAYER_NEW, "replaced track-end reason", "// Keep the reason");
    patch(PLAYER_TARGET, PLAYER_UNKNOWN_OLD, PLAYER_UNKNOWN_NEW, "unknown event throw", "// Ignore events this Poru build does not model.");
    patch(NODE_TARGET, NODE_CLOSE_OLD, NODE_CLOSE_NEW, "disable auto-reconnect", "sbm: auto-reconnect disabled");
    patch(NODE_TARGET, NODE_DISCONNECT_OLD, NODE_DISCONNECT_NEW, "disconnect closes connecting sockets", "sbm: always close the socket");
    patch(NODE_TARGET, NODE_CLOSE_DOUBLE_OLD, NODE_CLOSE_DOUBLE_NEW, "single nodeDisconnect emission", "disconnect() already emitted nodeDisconnect");
    patch(CONNECTION_TARGET, CONNECTION_ENDPOINT_OLD, CONNECTION_ENDPOINT_NEW, "voice endpoint verbatim", "sbm: keep the whole voice endpoint");
    patch(CONNECTION_TARGET, CONNECTION_ENDPOINT_OLDPATCH_OLD, CONNECTION_ENDPOINT_NEW, "voice endpoint keep channel path", "sbm: keep the whole voice endpoint");
}

if (require.main === module) main();

module.exports = {
    main,
    patch,
    REST_TARGET,
    PLAYER_TARGET,
    NODE_TARGET,
    NODE_CLOSE_OLD,
    NODE_CLOSE_NEW,
    NODE_DISCONNECT_OLD,
    NODE_DISCONNECT_NEW,
    NODE_CLOSE_DOUBLE_OLD,
    NODE_CLOSE_DOUBLE_NEW,
    PLAYER_UNKNOWN_NEW,
    PLAYER_UNKNOWN_OLD,
    REST_OLD,
    REST_NEW,
    PLAYER_OLD,
    PLAYER_NEW,
};
