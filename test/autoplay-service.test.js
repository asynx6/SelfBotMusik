"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { createAutoplayService, similarity, normaliseKey } = require("../modules/autoplay");

const seed = { id: 1, title: "What If I Call", artist: "Alex Crichton" };

const candidate = (n, extra = {}) => ({
    title: `Song ${n}`,
    artist: n === 1 ? "Alex Crichton" : "Someone Else",
    uri: `https://example.com/${n}`,
    ...extra,
});

test("similarity rewards the same artist and local files, but not a repeated title", () => {
    assert.ok(similarity(seed, candidate(1)) > similarity(seed, candidate(2)));
    assert.ok(similarity(seed, { ...candidate(2), file_path: "2.webm" })
        > similarity(seed, candidate(2)));
    // A title that repeats the seed's words is the SAME song from another
    // uploader — it must rank below an unrelated track, never above it.
    const sameSongOtherUploader = { title: "What If I Call (Live)", artist: "X" };
    assert.ok(
        similarity(seed, sameSongOtherUploader) < similarity(seed, candidate(2)),
        "a re-upload of the seed must not outrank a different song"
    );
});

test("autoplay never offers the same song from a different uploader", async () => {
    // The reported bug: autoplay played "What If I Call", then the same song
    // from another channel, then a third upload of it.
    const service = createAutoplayService({
        isLavalinkReady: () => true,
        bufferSize: 2,
        getLibraryCandidates: async () => [],
        searchOnline: async () => [
            { title: "What If I Call (Lyric Video)", artist: "BangersOnly", uri: "https://y/1" },
            { title: "Alex Crichton - What If I Call (Visualizer)", artist: "Alex Crichton", uri: "https://y/2" },
            { title: "What If I Call", artist: "Alex Crichton - Topic", uri: "https://y/3" },
            { title: "Great Expectation", artist: "SIENNA SPIRO", uri: "https://y/4" },
            { title: "Monokrom", artist: "Tulus", uri: "https://y/5" },
        ],
    });

    await service.prepare(seed);
    assert.equal(service.size, 2, "only the two genuinely different songs qualify");

    const picked = [];
    for (let i = 0; i < 2; i++) {
        const next = await service.take(seed);
        if (!next) break;
        picked.push(next.title);
    }
    assert.deepEqual(picked, ["Great Expectation", "Monokrom"]);
});

test("the buffer prefers a new artist over a second track by the same one", async () => {
    const service = createAutoplayService({
        isLavalinkReady: () => true,
        bufferSize: 2,
        getLibraryCandidates: async () => [],
        searchOnline: async () => [
            { title: "First Single", artist: "Alex Crichton", uri: "https://y/11" },
            { title: "Second Single", artist: "Alex Crichton", uri: "https://y/12" },
            { title: "Other Artist Song", artist: "Someone Else", uri: "https://y/13" },
        ],
    });

    await service.prepare(seed);
    const a = await service.take(seed);
    const b = await service.take(seed);

    assert.deepEqual(
        [a.artist, b.artist],
        ["Alex Crichton", "Someone Else"],
        "one track per artist before repeating an artist"
    );
});

test("prepare fills a deduplicated buffer while Lavalink is online", async () => {
    const queries = [];
    const service = createAutoplayService({
        isLavalinkReady: () => true,
        bufferSize: 3,
        getLibraryCandidates: async () => [candidate(10, { file_path: "10.webm" })],
        searchOnline: async (q) => {
            queries.push(q);
            return [candidate(1), candidate(1), candidate(2), candidate(3)];
        },
    });

    await service.prepare(seed);

    assert.ok(queries.length > 0, "Lavalink must be queried while online");
    assert.ok(queries[0].includes("Alex Crichton"), "query must be seeded from the playing track");
    assert.equal(service.size, 3);
    const first = await service.take(seed);
    assert.ok(first, "a prepared candidate is available immediately");
    assert.equal(service.size, 2);
});

test("explicit queue wins: candidates already queued are skipped", async () => {
    const queued = candidate(1);
    const service = createAutoplayService({
        isLavalinkReady: () => false,
        bufferSize: 2,
        getActiveKeys: () => [normaliseKey(queued)],
        getLibraryCandidates: async () => [queued, candidate(2)],
    });

    await service.prepare(seed);
    const picked = await service.take(seed);

    assert.equal(picked.title, "Song 2", "must not duplicate an explicitly queued track");
});

test("Lavalink offline: autoplay still works from the local library only", async () => {
    let onlineCalls = 0;
    const service = createAutoplayService({
        isLavalinkReady: () => false,
        searchOnline: async () => { onlineCalls++; return []; },
        getLibraryCandidates: async () => [candidate(5, { file_path: "5.webm" })],
    });

    await service.prepare(seed);
    const picked = await service.take(seed);

    assert.equal(onlineCalls, 0);
    assert.equal(picked.file_path, "5.webm");
});

test("notePlayed prevents the same track being offered again", async () => {
    const service = createAutoplayService({
        isLavalinkReady: () => false,
        getLibraryCandidates: async () => [candidate(7)],
    });
    service.notePlayed(candidate(7));
    await service.prepare(seed);
    assert.equal(await service.take(seed), null);
});

test("topping up the buffer reuses the station pool instead of re-searching", async () => {
    // A refill needs one track, not a fresh round of queries: re-running every
    // search per track is what gets a public node to answer with HTML.
    let searches = 0;
    const service = createAutoplayService({
        isLavalinkReady: () => true,
        bufferSize: 2,
        getLibraryCandidates: async () => [],
        searchOnline: async () => {
            searches += 1;
            return [
                { title: "Alpha", artist: "A", uri: "https://y/a" },
                { title: "Beta", artist: "B", uri: "https://y/b" },
                { title: "Gamma", artist: "C", uri: "https://y/c" },
                { title: "Delta", artist: "D", uri: "https://y/d" },
            ];
        },
    });

    await service.prepare(seed);
    const initialSearches = searches;
    assert.ok(initialSearches >= 1, "the first fill must query the node");

    await service.take(seed);
    await service.prepare(seed);

    assert.equal(searches, initialSearches, "a refill must come from the pool");
    assert.equal(service.size, 2);
});

test("junk library rows (Unknown title / SoundHelix / samplelib / HLS) are never autoplayed", async () => {
    const { isJunkCandidate } = require("../modules/autoplay");
    assert.equal(isJunkCandidate({ title: "Unknown title", uri: "https://x" }), true);
    assert.equal(isJunkCandidate({ title: "", uri: "https://x" }), true);
    assert.equal(isJunkCandidate({ title: "SoundHelix Song 8", uri: "https://www.soundhelix.com/examples/mp3/x.mp3" }), true);
    assert.equal(isJunkCandidate({ title: "sample", uri: "https://samplelib.com/mp3/sample-15s.mp3" }), true);
    assert.equal(isJunkCandidate({ title: "Session", uri: "https://playback.media-streaming.soundcloud.cloud/abc/aac_96k" }), true);
    assert.equal(isJunkCandidate({ title: "Monokrom", artist: "Tulus", uri: "https://www.youtube.com/watch?v=x", duration_ms: 219000 }), false);

    const service = createAutoplayService({
        isLavalinkReady: () => false,
        bufferSize: 2,
        getLibraryCandidates: async () => [
            { title: "Unknown title", uri: "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-8.mp3" },
            { title: "SoundHelix-Song-1.mp3", uri: "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3" },
            { title: "Monokrom", artist: "Tulus", uri: "https://www.youtube.com/watch?v=a" },
        ],
    });
    await service.prepare(seed);
    assert.equal(service.size, 1, "only the real track survives the junk filter");
    assert.equal((await service.take(seed)).title, "Monokrom");
});
