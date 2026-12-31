"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const { searchTracks, searchTracksAuto } = require("../modules/player");

function mockPoru(handler) {
    const poru = new EventEmitter();
    poru.nodes = new Map([["main", { isConnected: true }]]);
    const calls = [];
    poru.resolve = async (payload) => {
        calls.push(payload);
        return handler(payload);
    };
    return { poru, calls };
}

test("search: text query uses ytsearch and returns the best match", async () => {
    const { poru, calls } = mockPoru(() => ({
        loadType: "search",
        tracks: [
            { track: "e1", info: { sourceName: "youtube", identifier: "a", title: "A", author: "X", length: 1000, uri: "u1" } },
            { track: "e2", info: { sourceName: "youtube", identifier: "b", title: "B", author: "X", length: 1000, uri: "u2" } },
        ],
    }));
    const tracks = await searchTracks(poru, "lagu bagus", "Web");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source, "ytsearch");
    assert.equal(tracks.length, 1, "plain search returns the single best match");
    assert.equal(tracks[0].info.identifier, "a");
});

test("search: YouTube URL is passed through without a search prefix", async () => {
    const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const { poru, calls } = mockPoru(() => ({
        loadType: "track",
        tracks: [{ track: "e1", info: { sourceName: "youtube", identifier: "dQw4w9WgXcQ", title: "Video", author: "X", length: 1000, uri: url } }],
    }));
    const tracks = await searchTracks(poru, url, "Web");
    assert.equal(calls[0].query, url, "URL must reach the node unchanged");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].track, "e1");
});

test("search: YouTube playlist URL with all:true returns every track in order", async () => {
    const url = "https://www.youtube.com/playlist?list=PL123";
    const { poru, calls } = mockPoru(() => ({
        loadType: "playlist",
        playlist: { name: "My Playlist" },
        tracks: [1, 2, 3].map((n) => ({
            track: `e${n}`,
            info: { sourceName: "youtube", identifier: `v${n}`, title: `Song ${n}`, author: "A", length: n * 1000, uri: `https://youtu.be/v${n}` },
        })),
    }));
    const tracks = await searchTracks(poru, url, "Web", { all: true });
    assert.equal(calls[0].query, url);
    assert.deepEqual(tracks.map((t) => t.info.title), ["Song 1", "Song 2", "Song 3"]);
});

test("search: playlist without all keeps only the first track", async () => {
    const { poru } = mockPoru(() => ({
        loadType: "playlist",
        tracks: [1, 2, 3].map((n) => ({ track: `e${n}`, info: { title: `Song ${n}`, identifier: `v${n}` } })),
    }));
    const tracks = await searchTracks(poru, "https://www.youtube.com/playlist?list=PL1", "Web");
    assert.equal(tracks.length, 1);
});

test("search: SoundCloud URL is passed through and resolved", async () => {
    const url = "https://soundcloud.com/artist/track";
    const { poru, calls } = mockPoru(() => ({
        loadType: "track",
        tracks: [{ track: "sc1", info: { sourceName: "soundcloud", identifier: "sc", title: "SC Track", author: "Artist", length: 5000, uri: url } }],
    }));
    const tracks = await searchTracks(poru, url, "Web");
    assert.equal(calls[0].query, url);
    assert.equal(tracks[0].info.sourceName, "soundcloud");
});

test("search: searchTracksAuto returns every playlist track", async () => {
    const { poru } = mockPoru(() => ({
        loadType: "playlist",
        playlist: { name: "PL" },
        tracks: [{ track: "a", info: { title: "One", identifier: "1" } }, { track: "b", info: { title: "Two", identifier: "2" } }],
    }));
    const { tracks, playlistName } = await searchTracksAuto(poru, "https://open.spotify.com/playlist/x", "Chat");
    assert.equal(playlistName, "PL");
    assert.equal(tracks.length, 2);
});

test("search: node answering HTML yields a human-readable error", async () => {
    const { poru } = mockPoru(() => { throw new Error("Cannot create property 'loadType' on string '<html>502</html>'"); });
    await assert.rejects(() => searchTracks(poru, "lagu", "Web"), /halaman error/i);
});

test("search: node disconnected yields an actionable error", async () => {
    const poru = new EventEmitter();
    poru.nodes = new Map();
    poru.resolve = async () => ({ loadType: "empty" });
    await assert.rejects(() => searchTracks(poru, "lagu", "Web"), /Lavalink node terputus/i);
});

test("search: empty query is rejected before hitting the node", async () => {
    const { poru, calls } = mockPoru(() => ({ loadType: "empty", tracks: [] }));
    await assert.rejects(() => searchTracks(poru, "   ", "Web"), /Empty query/i);
    assert.equal(calls.length, 0);
});
