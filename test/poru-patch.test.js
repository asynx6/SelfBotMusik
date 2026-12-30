"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
    patch,
    REST_OLD, REST_NEW,
    PLAYER_OLD, PLAYER_NEW,
    PLAYER_UNKNOWN_OLD, PLAYER_UNKNOWN_NEW,
    NODE_CLOSE_OLD, NODE_CLOSE_NEW,
    NODE_DISCONNECT_OLD, NODE_DISCONNECT_NEW,
    NODE_CLOSE_DOUBLE_OLD, NODE_CLOSE_DOUBLE_NEW,
} = require("../scripts/patch-poru");

test("patch-poru: content-type check is idempotent", (t) => {
    const file = path.join(t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-")), "Rest.js");
    fs.writeFileSync(file, `const ok = ${REST_OLD};`);

    patch(file, REST_OLD, REST_NEW, "test-rest", 'includes("application/json")');
    assert.match(fs.readFileSync(file, "utf8"), /includes\("application\/json"\)/);

    patch(file, REST_OLD, REST_NEW, "test-rest", 'includes("application/json")');
    assert.equal((fs.readFileSync(file, "utf8").match(/includes\("application\/json"\)/g) || []).length, 1);
});

test("patch-poru: replaced track-end keeps its reason (no fabricated queueEnd)", (t) => {
    const dir = t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-"));
    const file = path.join(dir, "Player.js");
    const fixture = `class P { async handle(data) {\n${PLAYER_OLD}\nthis.previousTrack = this.currentTrack;\n} }`;
    fs.writeFileSync(file, fixture);

    patch(file, PLAYER_OLD, PLAYER_NEW, "test-player", "// Keep the reason");
    const patched = fs.readFileSync(file, "utf8");
    assert.match(patched, /await this\.poru\.emit\("trackEnd", this, this\.currentTrack, data\)/);
    assert.doesNotMatch(patched, /return this\.poru\.emit\("queueEnd", this\)/);

    // Idempotent: a second run must not duplicate the replacement.
    patch(file, PLAYER_OLD, PLAYER_NEW, "test-player", "// Keep the reason");
    assert.equal((fs.readFileSync(file, "utf8").match(/\/\/ Keep the reason/g) || []).length, 1);
});

test("patch-poru: plugin events are ignored instead of throwing, and patching twice is safe", (t) => {
    const dir = t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-"));
    const file = path.join(dir, "Player.js");
    fs.writeFileSync(file, `class P { async handle(data) {\n${PLAYER_UNKNOWN_OLD}\n} }`);

    patch(file, PLAYER_UNKNOWN_OLD, PLAYER_UNKNOWN_NEW, "test-unknown", "// Ignore events this Poru build does not model.");
    const patched = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(patched, /throw new Error\(`An unknown event/);
    assert.match(patched, /unknown event: \$\{data\?\.type/);

    patch(file, PLAYER_UNKNOWN_OLD, PLAYER_UNKNOWN_NEW, "test-unknown", "// Ignore events this Poru build does not model.");
    assert.equal(
        (fs.readFileSync(file, "utf8").match(/Ignore events this Poru build/g) || []).length,
        1
    );
});

test("patch-poru: Node auto-reconnect is disabled (close never schedules reconnect)", (t) => {
    const dir = t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-"));
    const file = path.join(dir, "Node.js");
    fs.writeFileSync(file, `class N { async close(event) {\n${NODE_CLOSE_OLD}\n    } }`);

    patch(file, NODE_CLOSE_OLD, NODE_CLOSE_NEW, "test-node-close", "sbm: auto-reconnect disabled");
    const patched = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(patched, /await this\.reconnect\(\)/);
    assert.match(patched, /sbm: auto-reconnect disabled/);

    // Idempotent.
    patch(file, NODE_CLOSE_OLD, NODE_CLOSE_NEW, "test-node-close", "sbm: auto-reconnect disabled");
    assert.equal((fs.readFileSync(file, "utf8").match(/sbm: auto-reconnect disabled/g) || []).length, 1);
});

test("patch-poru: disconnect closes a socket that never finished opening (no ghost ready)", (t) => {
    const dir = t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-"));
    const file = path.join(dir, "Node.js");
    fs.writeFileSync(file, `class N {\n${NODE_DISCONNECT_OLD}\n}`);

    patch(file, NODE_DISCONNECT_OLD, NODE_DISCONNECT_NEW, "test-node-disconnect", "sbm: always close the socket");
    const patched = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(patched, /if \(!this\.isConnected\)\s*\n\s*return;/);
    assert.doesNotMatch(patched, /autoMoveNode/);
    assert.match(patched, /this\.ws\.removeAllListeners\(\)/);
    assert.match(patched, /this\.poru\.nodes\.delete\(this\.options\.name\)/);

    patch(file, NODE_DISCONNECT_OLD, NODE_DISCONNECT_NEW, "test-node-disconnect", "sbm: always close the socket");
    assert.equal((fs.readFileSync(file, "utf8").match(/sbm: always close the socket/g) || []).length, 1);
});

test("patch-poru: close passes the close code and emits nodeDisconnect once", (t) => {
    const dir = t.tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "poru-"));
    const file = path.join(dir, "Node.js");
    fs.writeFileSync(file, `class N { async close(event) {\n${NODE_CLOSE_DOUBLE_OLD}\n} }`);

    patch(file, NODE_CLOSE_DOUBLE_OLD, NODE_CLOSE_DOUBLE_NEW, "test-close-double", "disconnect() already emitted nodeDisconnect");
    const patched = fs.readFileSync(file, "utf8");
    assert.match(patched, /await this\.disconnect\(event\)/);
    assert.equal((patched.match(/this\.poru\.emit\("nodeDisconnect"/g) || []).length, 0, "no second emit in close()");
    assert.match(patched, /sbm: auto-reconnect disabled/, "marker for the reconnect patch stays intact");

    patch(file, NODE_CLOSE_DOUBLE_OLD, NODE_CLOSE_DOUBLE_NEW, "test-close-double", "disconnect() already emitted nodeDisconnect");
    assert.equal((fs.readFileSync(file, "utf8").match(/disconnect\(\) already emitted nodeDisconnect/g) || []).length, 1);
});
