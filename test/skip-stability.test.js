"use strict";

/**
 * Skip / queue transition stability:
 *  - skip must advance exactly one track, even in TRACK loop
 *  - rapid skips are serialized (no overlapping play, no random jumps)
 *  - a natural track-end racing a skip must not double-advance
 *  - stop/pause must win over a pending stall/reload
 */

const test = require("node:test");
const assert = require("node:assert");
const { BaseEngine } = require("../modules/engines/base");
const { PlayerController } = require("../modules/player-controller");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TestEngine extends BaseEngine {
    constructor(name = "lavalink", delayMs = 0) {
        super();
        this.name = name;
        this.delayMs = delayMs;
        this.plays = [];
        this.active = 0;
        this.maxActive = 0;
        this.stopped = 0;
        this.position = 1000;
    }
    async play(track) {
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        this.plays.push(track.title);
        if (this.delayMs) await sleep(this.delayMs);
        this.active -= 1;
    }
    async pause() {}
    async resume() {}
    async stop() { this.stopped += 1; }
    async setVolume() {}
    getPositionMs() { return this.position; }
    async destroy() {}
}

const track = (n) => ({ id: n, title: `Track ${n}`, uri: `https://example.com/${n}` });
const make = (engine, extra = {}) => new PlayerController({
    isLavalinkReady: () => true,
    createLavalinkEngine: () => engine,
    ...extra,
});

test("skip in TRACK loop advances to the next track instead of replaying the same one", async () => {
    const engine = new TestEngine();
    const controller = make(engine);
    await controller.enqueue([track(1), track(2)], "user");
    controller.setLoop(1); // TRACK

    await controller.skip();

    assert.equal(engine.plays.at(-1), "Track 2", "skip must move forward");
    assert.equal(controller.loop, 1, "loop mode stays TRACK for the new track");
    await controller.destroy();
});

test("skip on the last track in TRACK loop with autoplay off stops instead of replaying", async () => {
    const engine = new TestEngine();
    const controller = make(engine, { autoplayEnabled: false });
    await controller.enqueue([track(1)], "user");
    controller.setLoop(1);

    await controller.skip();

    assert.deepEqual(engine.plays, ["Track 1"], "the skipped track must not be replayed");
    assert.equal(controller.queue.length, 0);
    assert.equal(controller.currentIndex, -1);
    await controller.destroy();
});

test("skip in QUEUE loop rotates to the next track", async () => {
    const engine = new TestEngine();
    const controller = make(engine, { autoplayEnabled: false });
    await controller.enqueue([track(1), track(2), track(3)], "user");
    controller.setLoop(2); // QUEUE

    await controller.skip();

    assert.equal(engine.plays.at(-1), "Track 2");
    assert.equal(controller.queue.length, 3, "queue loop keeps all tracks");
    await controller.destroy();
});

test("10 rapid skips on 5 tracks play each track once, serialized, then stop", async () => {
    const engine = new TestEngine("lavalink", 5);
    const controller = make(engine, { autoplayEnabled: false });
    await controller.enqueue([track(1), track(2), track(3), track(4), track(5)], "user");

    const clicks = Array.from({ length: 10 }, () => controller.skip());
    await Promise.all(clicks);

    assert.deepEqual(engine.plays, ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5"],
        "each skip advances exactly one track, no duplicates or random jumps");
    assert.equal(engine.maxActive, 1, "engine.play must never overlap");
    assert.equal(controller.queue.length, 0);
    assert.equal(controller.currentIndex, -1);
    await controller.destroy();
});

test("a track-end event racing a manual skip advances only once", async () => {
    const engine = new TestEngine("lavalink", 10);
    const controller = make(engine, { autoplayEnabled: false });
    await controller.enqueue([track(1), track(2), track(3)], "user");

    const pendingSkip = controller.skip();
    // The engine finishes track 1 in the same tick the user pressed skip.
    engine.emit("end", { reason: "finished" });
    await pendingSkip;
    await sleep(20);

    assert.equal(engine.plays.at(-1), "Track 2", "must not jump to Track 3");
    await controller.destroy();
});

test("stop while a skip is in flight leaves the queue empty and nothing restarts", async () => {
    const engine = new TestEngine("lavalink", 20);
    const controller = make(engine, { autoplayEnabled: false });
    await controller.enqueue([track(1), track(2)], "user");

    const pSkip = controller.skip();
    const pStop = controller.stop();
    await Promise.all([pSkip, pStop]);
    await sleep(60);

    assert.equal(controller.queue.length, 0);
    assert.equal(controller.currentIndex, -1);
    assert.ok(engine.stopped >= 1);
    await controller.destroy();
});

test("stop cancels the stall watchdog so an old timer cannot revive playback", async () => {
    const engine = new TestEngine();
    engine.position = 0; // silent engine would trigger stall handling
    const controller = make(engine, { autoplayEnabled: false });
    const prev = PlayerController.STALL_TIMEOUT_MS;
    PlayerController.STALL_TIMEOUT_MS = 200;

    await controller.enqueue([track(1)], "user");
    await controller.stop();
    const playsAfterStop = engine.plays.length;
    await sleep(1200); // past one watchdog interval + timeout

    assert.equal(engine.plays.length, playsAfterStop, "no reload/skip after stop");
    assert.equal(controller.currentError, null);
    PlayerController.STALL_TIMEOUT_MS = prev;
    await controller.destroy();
});

test("pausing during the stall window prevents a reload", async () => {
    const engine = new TestEngine();
    engine.position = 0;
    const controller = make(engine, { autoplayEnabled: false });
    const prev = PlayerController.STALL_TIMEOUT_MS;
    PlayerController.STALL_TIMEOUT_MS = 200;

    await controller.enqueue([track(1)], "user");
    await controller.pause();
    const playsBefore = engine.plays.length;
    await sleep(1200);

    assert.equal(engine.plays.length, playsBefore, "paused track must not be reloaded as stalled");
    PlayerController.STALL_TIMEOUT_MS = prev;
    await controller.destroy();
});
