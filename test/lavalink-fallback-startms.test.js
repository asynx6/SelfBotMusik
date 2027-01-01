"use strict";

/**
 * Stall reload at track position N must resume at N even when the original
 * source dies and the yt-dlp direct-URL fallback takes over. Before the fix
 * resumeAt was `wasPaused ? position : 0`, so a mid-song reload restarted the
 * track from 0 (position dropped from 210280 to 1520).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const ytdlp = require("../modules/ytdlp-resolver");
const { LavalinkEngine } = require("../modules/engines/lavalink");

test("direct-url fallback resumes at the startMs of the play() call", async () => {
    const orig = ytdlp.resolveAudioUrl;
    ytdlp.resolveAudioUrl = async () => ({ url: "http://127.0.0.1:3434/api/audio/x.mp3", file: "x.mp3" });

    try {
        const poru = new EventEmitter();
        poru.players = new Map();
        poru.resolve = async () => ({
            loadType: "track",
            tracks: [{ track: "ENC-FALLBACK", info: { title: "t", author: "a", length: 1000 } }],
        });
        const updates = [];
        const player = {
            guildId: "g1",
            position: 0,
            queue: [],
            paused: false,
            isPaused: false,
            node: { sessionId: "s", rest: { updatePlayer: async (p) => { updates.push(p); return {}; } } },
            setVolume: async () => {},
        };
        poru.players.set("g1", player);
        const engine = new LavalinkEngine({ poru, guildId: "g1" });
        engine._nativeVerifyMs = 0;

        // Simulate the reload path: play() with startMs=210280, then the
        // original source dies and the fallback swaps the track in.
        engine._currentRow = { title: "Monokrom", artist: "Tulus" };
        engine._pendingStartMs = 210280;
        engine._fallbackGen = 1;
        await engine._tryDirectFallback(1);

        const load = updates.find((u) => u.data.track);
        assert.ok(load, "fallback must load a track");
        assert.equal(load.data.position, 210280, "resume position must survive the fallback");
        assert.equal(engine._pendingStartMs, 0, "pending start is consumed once");
    } finally {
        ytdlp.resolveAudioUrl = orig;
    }
});
