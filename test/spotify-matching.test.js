"use strict";

/**
 * Spotify (and other metadata-only sources) must never play the wrong song.
 *
 * The old mirror took the first search result. These tests deliberately put a
 * wrong version first (remix, cover, live, sped up, different duration) and
 * require the engine to pick the matching candidate or fail loudly.
 */

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const matching = require("../modules/track-matching");
const { LavalinkEngine } = require("../modules/engines/lavalink");

// ---------------------------------------------------------------------------
// Pure matching tests (>= 20 cases incl. engine tests below)
// ---------------------------------------------------------------------------

const original = {
    title: "Die On This Hill",
    artists: ["sienna spiro"],
    artistRaw: "SIENNA SPIRO",
    durationMs: 217000,
    isrc: null,
};

function cand(title, author, length, extra = {}) {
    return {
        track: `ENC-${title}`,
        info: { title, author, length, sourceName: "youtube", ...extra },
    };
}

test("match: exact title/artist/duration is accepted", () => {
    const v = matching.scoreCandidate(original, cand("SIENNA SPIRO - Die On This Hill", "SIENNA SPIRO - Topic", 217008));
    assert.equal(v.accepted, true, v.reason || "");
    assert.ok(v.score > 0.9);
});

test("match: remix candidate is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Remix)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
    assert.match(v.reason, /remix/i);
});

test("match: cover by another artist is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Cover)", "Random Singer", 217000));
    assert.equal(v.accepted, false);
});

test("match: live version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Live at Wembley)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
    assert.match(v.reason, /live/i);
});

test("match: sped up version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Sped Up)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
    assert.match(v.reason, /sped up/i);
});

test("match: slowed + reverb version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Slowed + Reverb)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
});

test("match: nightcore version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Nightcore)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
});

test("match: karaoke version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Karaoke)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
});

test("match: instrumental version is rejected", () => {
    const v = matching.scoreCandidate(original, cand("Die On This Hill (Instrumental)", "SIENNA SPIRO", 217000));
    assert.equal(v.accepted, false);
});

test("match: duration difference over 5 seconds is rejected", () => {
    const v = matching.scoreCandidate(original, cand("SIENNA SPIRO - Die On This Hill", "SIENNA SPIRO", 217000 + 5200));
    assert.equal(v.accepted, false);
    assert.match(v.reason, /durasi/i);
});

test("match: duration difference within 5 seconds is accepted", () => {
    const v = matching.scoreCandidate(original, cand("SIENNA SPIRO - Die On This Hill", "SIENNA SPIRO", 217000 - 4800));
    assert.equal(v.accepted, true, v.reason || "");
});

test("match: multiple artists are all recognised", () => {
    const orig = { title: "Timeless", artists: ["the weeknd", "playboi carti"], artistRaw: "The Weeknd, Playboi Carti", durationMs: 256000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("The Weeknd, Playboi Carti - Timeless", "The Weeknd", 256000));
    assert.equal(v.accepted, true, v.reason || "");
    assert.equal(v.artistSim, 1);
});

test("match: candidate naming only one of two artists still passes", () => {
    const orig = { title: "Timeless", artists: ["the weeknd", "playboi carti"], artistRaw: "The Weeknd, Playboi Carti", durationMs: 256000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("The Weeknd - Timeless", "TheWeekndVEVO", 256000));
    assert.equal(v.accepted, true, v.reason || "");
    assert.ok(v.artistSim >= 0.5);
});

test("match: artist substring trap is rejected", () => {
    const orig = { title: "What If I Call", artists: ["x"], artistRaw: "X", durationMs: 200000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("What If I Call", "Alex Crichton", 200000));
    assert.equal(v.accepted, false);
});

test("match: short common title by a different artist is rejected", () => {
    const orig = { title: "Home", artists: ["edward sharpe"], artistRaw: "Edward Sharpe", durationMs: 300000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("Home", "Some Other Band", 300000));
    assert.equal(v.accepted, false);
});

test("match: Indonesian title with (Official Music Video) suffix is accepted", () => {
    const orig = { title: "Hati-Hati di Jalan", artists: ["tulus"], artistRaw: "Tulus", durationMs: 260000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("Tulus - Hati-Hati di Jalan (Official Music Video)", "Tulus", 260000));
    assert.equal(v.accepted, true, v.reason || "");
});

test("match: - Topic channel and Official Audio decoration are accepted", () => {
    const v = matching.scoreCandidate(original, cand("SIENNA SPIRO - Die On This Hill (Official Audio)", "SIENNA SPIRO - Topic", 217008));
    assert.equal(v.accepted, true, v.reason || "");
});

test("match: original title containing Live is not rejected by the live marker", () => {
    const orig = { title: "Live Forever", artists: ["oasis"], artistRaw: "Oasis", durationMs: 276000, isrc: null };
    const v = matching.scoreCandidate(orig, cand("Oasis - Live Forever (Official Video)", "Oasis", 276000));
    assert.equal(v.accepted, true, v.reason || "");
});

test("match: matching ISRC accepts a slightly different title", () => {
    const orig = { title: "Die On This Hill", artists: ["sienna spiro"], artistRaw: "SIENNA SPIRO", durationMs: 217000, isrc: "GBUM72501234" };
    const v = matching.scoreCandidate(orig, cand("SIENNA SPIRO - Die On This Hill (Radio Edit)", "SIENNA SPIRO", 217000, { isrc: "GB-UM7-25-01234" }));
    assert.equal(v.accepted, true, v.reason || "");
    assert.equal(v.isrcMatch, true);
});

test("match: pool with a wrong version first picks the correct candidate", () => {
    const pool = [
        cand("Die On This Hill (Remix)", "DJ Random", 217000),
        cand("Die On This Hill (Cover)", "Someone Else", 217000),
        cand("SIENNA SPIRO - Die On This Hill", "SIENNA SPIRO", 217008),
    ];
    const { best, scored } = matching.pickBestCandidate(original, pool);
    assert.ok(best, "a matching candidate must be found");
    assert.equal(best.candidate.info.title, "SIENNA SPIRO - Die On This Hill");
    assert.equal(scored.length, 3);
});

test("match: no acceptable candidate yields null", () => {
    const pool = [
        cand("Die On This Hill (Remix)", "DJ Random", 217000),
        cand("Completely Different Song", "SIENNA SPIRO", 217000),
    ];
    const { best } = matching.pickBestCandidate(original, pool);
    assert.equal(best, null);
});

test("match: search queries try ISRC first, then ytm/yt/sc", () => {
    const queries = matching.buildSearchQueries({ ...original, isrc: "GBUM72501234" });
    assert.deepEqual(queries[0], { source: "ytmsearch", query: "GBUM72501234" });
    const sources = queries.slice(1).map((q) => q.source);
    assert.deepEqual(sources, ["ytmsearch", "ytsearch", "scsearch"]);
});

// ---------------------------------------------------------------------------
// Engine integration
// ---------------------------------------------------------------------------

function harness(resolver, opts = {}) {
    const poru = new EventEmitter();
    poru.players = new Map();
    poru.resolve = resolver;

    const updates = [];
    const player = {
        guildId: "g1",
        queue: [],
        position: 0,
        node: {
            sessionId: opts.sessionId || "sess",
            rest: {
                updatePlayer: async (payload) => {
                    updates.push(payload);
                    if (opts.onUpdate) opts.onUpdate(payload, player);
                    return {};
                },
                get: async (p) => (p === "/v4/info" ? (opts.nodeInfo ?? null) : null),
            },
        },
        setVolume: async () => {},
    };
    poru.players.set("g1", player);

    const engine = new LavalinkEngine({
        poru,
        guildId: "g1",
        library: opts.library || null,
        nativeVerifyMs: opts.verifyMs ?? 25,
        nativePollMs: 5,
    });
    return { poru, player, engine, updates };
}

const spotifyRow = {
    id: 253,
    title: "Die On This Hill",
    artist: "SIENNA SPIRO",
    duration_ms: 217000,
    uri: "https://open.spotify.com/track/7gkZNvBHfI30qG7hA0eopT",
    source_type: "lavalink",
    source_name: "spotify",
};

const spotifyMetaTrack = {
    track: "ENC-SPOTIFY",
    info: {
        sourceName: "spotify",
        title: "Die On This Hill",
        author: "SIENNA SPIRO",
        length: 217000,
        uri: spotifyRow.uri,
        identifier: "7gkZNvBHfI30qG7hA0eopT",
    },
};

const rightMirror = cand("SIENNA SPIRO - Die On This Hill", "SIENNA SPIRO", 217008);
const wrongMirror = cand("Die On This Hill (Remix)", "DJ Random", 217000);

function spotifyResolver({ candidates = [wrongMirror, rightMirror], info = null } = {}) {
    const calls = [];
    const fn = async (payload) => {
        calls.push(payload);
        if (payload.query === spotifyRow.uri) return { loadType: "track", tracks: [spotifyMetaTrack] };
        if (["ytmsearch", "ytsearch", "scsearch"].includes(payload.source)) {
            return { loadType: "search", tracks: candidates };
        }
        return { loadType: "empty", tracks: [] };
    };
    return { fn, calls };
}

test("engine: Spotify mirrors to the matching candidate, not the first wrong one", async () => {
    const { fn, calls } = spotifyResolver();
    const { engine, updates } = harness(fn);

    await engine.play(spotifyRow);

    const sent = updates[updates.length - 1];
    assert.equal(sent.data.track.encoded, rightMirror.track, "must load the matching mirror");
    assert.ok(calls.some((c) => c.source === "ytsearch" && /Die On This Hill/.test(c.query)));
    assert.ok(!updates.some((u) => u.data?.track?.encoded === spotifyMetaTrack.track), "metadata track must not be sent when native is unsupported");
});

test("engine: an accepted mirror mapping is cached and reused on replay", async () => {
    const { fn, calls } = spotifyResolver();
    const mappings = new Map();
    const library = {
        getMapping: (id) => mappings.get(id) || null,
        saveMapping: (id, m) => { mappings.set(id, m); return m; },
    };
    const { engine, updates } = harness(fn, { library });

    await engine.play(spotifyRow);
    assert.ok(mappings.get(253), "mapping must be persisted");
    assert.equal(mappings.get(253).encoded, rightMirror.track);
    assert.ok(mappings.get(253).score > 0.8);
    const callsAfterFirst = calls.length;

    // Second play: no resolve at all — the cached mapping is loaded directly.
    const second = harness(fn, { library });
    await second.engine.play(spotifyRow);
    assert.equal(calls.length, callsAfterFirst, "cached mapping must not re-query the node");
    const sent = second.updates[second.updates.length - 1];
    assert.equal(sent.data.track.encoded, rightMirror.track);
});

test("engine: native node mirroring is used when playback position actually advances", async () => {
    const { fn, calls } = spotifyResolver();
    const { engine, updates } = harness(fn, {
        nodeInfo: { sourceManagers: ["youtube", "spotify"] },
        onUpdate: (payload, player) => {
            if (payload.data?.track?.encoded === spotifyMetaTrack.track) player.position = 1200;
        },
    });

    await engine.play(spotifyRow);

    const sent = updates[updates.length - 1];
    assert.equal(sent.data.track.encoded, spotifyMetaTrack.track, "native Spotify stream should be kept when it works");
    assert.ok(!calls.some((c) => c.source === "ytsearch"), "no mirror search when native playback is verified");
});

test("engine: advertised native source that never advances falls back to the mirror", async () => {
    const { fn, calls } = spotifyResolver();
    const { engine, updates } = harness(fn, {
        nodeInfo: { sourceManagers: ["youtube", "spotify"] },
        onUpdate: () => { /* position stays 0 — native metadata-only */ },
    });

    await engine.play(spotifyRow);

    const sent = updates[updates.length - 1];
    assert.equal(sent.data.track.encoded, rightMirror.track);
    assert.ok(calls.some((c) => c.source === "ytsearch"), "must search a mirror after native verification fails");
});

test("engine: when no candidate passes, the error says why instead of playing a wrong song", async () => {
    const { fn } = spotifyResolver({ candidates: [wrongMirror] });
    const { engine, updates } = harness(fn);

    await assert.rejects(
        () => engine.play(spotifyRow),
        (err) => {
            assert.match(err.message, /tidak menemukan versi yang cocok/i);
            assert.match(err.message, /Die On This Hill/);
            return true;
        }
    );
    assert.equal(updates.some((u) => u.data?.track?.encoded === wrongMirror.track), false, "wrong song must never be loaded");
});

test("engine: resolving a title-only row scores search results instead of taking tracks[0]", async () => {
    const calls = [];
    const poru = new EventEmitter();
    poru.players = new Map();
    poru.resolve = async (payload) => {
        calls.push(payload);
        return { loadType: "search", tracks: [wrongMirror, rightMirror] };
    };
    const updates = [];
    const player = {
        guildId: "g1", queue: [], position: 0,
        node: { sessionId: "s", rest: { updatePlayer: async (p) => { updates.push(p); return {}; }, get: async () => null } },
        setVolume: async () => {},
    };
    poru.players.set("g1", player);
    const engine = new LavalinkEngine({ poru, guildId: "g1", nativeVerifyMs: 10, nativePollMs: 2 });

    await engine.play({
        id: 99,
        title: "Die On This Hill",
        artist: "SIENNA SPIRO",
        duration_ms: 217000,
        uri: "",
        source_type: "lavalink",
        source_name: "youtube",
    });

    const sent = updates[updates.length - 1];
    assert.equal(sent.data.track.encoded, rightMirror.track, "title search must pick the matching song");
    assert.ok(calls.length >= 1);
});

test("engine: mirroring does not overwrite the library row's display metadata", async () => {
    const { fn } = spotifyResolver();
    const { engine, player } = harness(fn);
    const row = { ...spotifyRow };

    await engine.play(row);

    assert.equal(row.title, "Die On This Hill");
    assert.equal(row.artist, "SIENNA SPIRO");
    assert.equal(row.uri, spotifyRow.uri);
    assert.equal(row.source_name, "spotify");
    assert.ok(player.currentTrack?.track, "player has a playable track");
});
