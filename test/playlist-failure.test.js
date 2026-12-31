"use strict";

/**
 * A playlist/album queue must keep going when one track cannot play.
 */

const test = require("node:test");
const assert = require("node:assert");
const { BaseEngine } = require("../modules/engines/base");
const { PlayerController } = require("../modules/player-controller");

class FlakyEngine extends BaseEngine {
    constructor() {
        super();
        this.name = "lavalink";
        this.plays = [];
    }
    async play(track) {
        this.plays.push(track.title);
        if (track.title === "Bad Track") throw new Error("resolve gagal");
    }
    async pause() {}
    async resume() {}
    async stop() {}
    async setVolume() {}
    getPositionMs() { return 1000; }
    async destroy() {}
}

const track = (n, title = `Track ${n}`) => ({ id: n, title, uri: `https://example.com/${n}` });

test("one failing track in a playlist does not stop the remaining tracks", async () => {
    const engine = new FlakyEngine();
    const controller = new PlayerController({
        isLavalinkReady: () => true,
        createLavalinkEngine: () => engine,
        autoplayEnabled: false,
    });

    await controller.enqueue([
        track(1, "Good One"),
        track(2, "Bad Track"),
        track(3, "Good Two"),
        track(4, "Good Three"),
    ], "user");
    assert.deepEqual(engine.plays, ["Good One"], "playlist starts with the first track");

    // Track 1 ends naturally -> Track 2 fails to load -> must skip to Track 3.
    await controller.next();
    assert.deepEqual(engine.plays, ["Good One", "Bad Track", "Good Two"], "playback continues after the bad track");
    assert.equal(controller.currentIndex, 2);
    assert.equal(controller.getSnapshot().playing.title, "Good Two");

    await controller.next();
    assert.equal(engine.plays.at(-1), "Good Three");
    assert.ok(controller.lastError, "the failure is recorded");
    await controller.destroy();
});
