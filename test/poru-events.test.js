"use strict";

/**
 * The dashboard's Lavalink indicator reads State.connected, which is patched
 * from Poru events. Poru emits nodeConnect when the socket OPENS — a dead node
 * (nginx 500 / upstream refused) opens the socket and then dies with 1006
 * without ever sending `op: "ready"`. Only the ready frame may mark connected.
 */

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { wirePoruEvents, waitForReady, nodeCandidates } = require("../modules/poru-manager");

function harness() {
    const poru = new EventEmitter();
    const patches = [];
    poru.nodes = new Map([["main", { name: "main", options: { host: "node.example", port: 2333 } }]]);
    wirePoruEvents(poru, (patch) => patches.push(patch));
    return { poru, patches, node: { name: "main" } };
}

test("nodeConnect alone does NOT mark connected (socket open is not ready)", () => {
    const { poru, patches, node } = harness();
    poru.emit("nodeConnect", node);
    assert.equal(patches.length, 0, "a socket that opens and dies before ready must not flash green");
});

test("op:ready marks the node connected and records which node", () => {
    const { poru, patches } = harness();
    poru.emit("raw", "Node", { op: "ready", sessionId: "abc123" });
    assert.equal(patches.at(-1).connected, true);
    assert.equal(patches.at(-1).lastError, null);
    assert.equal(patches.at(-1).activeNode, "node.example:2333");
});

test("op:ready rebinds existing players to the live node", () => {
    const { poru } = harness();
    const oldNode = { name: "old" };
    const player = { node: oldNode };
    poru.players = new Map([["g1", player]]);
    poru.emit("raw", "Node", { op: "ready", sessionId: "abc" });
    assert.notEqual(player.node, oldNode, "stale player must point at the live node");
    assert.equal(player.node.options.host, "node.example");
});

test("nodeDisconnect marks Lavalink offline immediately and clears activeNode", () => {
    const { poru, patches, node } = harness();
    poru.emit("raw", "Node", { op: "ready", sessionId: "abc" });
    poru.emit("nodeDisconnect", node, 1006);

    const last = patches.at(-1);
    assert.equal(last.connected, false);
    assert.equal(last.activeNode, "");
});

test("nodeError records the message but does NOT flap the connected flag", () => {
    const { poru, patches, node } = harness();
    poru.emit("raw", "Node", { op: "ready", sessionId: "abc" });
    poru.emit("nodeError", node, new Error("ECONNREFUSED 127.0.0.1:2333"));

    const last = patches.at(-1);
    assert.equal(last.connected, undefined, "a transient error must not mark Lavalink offline — only nodeDisconnect does");
    assert.match(last.lastError, /ECONNREFUSED/);
});

test("waitForReady resolves true only when the ready frame arrives", async () => {
    const poru = new EventEmitter();
    setTimeout(() => poru.emit("raw", "Node", { op: "stats" }), 5);
    setTimeout(() => poru.emit("raw", "Node", { op: "ready", sessionId: "s1" }), 15);
    assert.equal(await waitForReady(poru, "main", 2000), true);
});

test("waitForReady resolves false when the node dies before ready", async () => {
    const poru = new EventEmitter();
    setTimeout(() => poru.emit("nodeDisconnect", { name: "main" }, 1006), 10);
    assert.equal(await waitForReady(poru, "main", 2000), false);
});

test("waitForReady times out when the node never sends ready", async () => {
    const poru = new EventEmitter();
    assert.equal(await waitForReady(poru, "main", 60), false);
});

test("nodeCandidates puts the configured node first, then fallbacks without duplicates", () => {
    const list = nodeCandidates({ lavaHost: "my.node", lavaPort: 443, lavaPass: "x", lavaSecure: true });
    assert.equal(list[0].host, "my.node");
    assert.equal(list[0].password, "x");
    assert.ok(list.length >= 2, "failover candidates must follow the configured node");
    const seen = new Set(list.map((n) => `${n.host}:${n.port}`));
    assert.equal(seen.size, list.length, "no duplicate candidates");
});

test("a drop reported twice (disconnect + close) patches offline once and notifies once", () => {
    const poru = new EventEmitter();
    const patches = [];
    const downs = [];
    poru.nodes = new Map([["main", { name: "main", options: { host: "node.example", port: 2333 } }]]);
    wirePoruEvents(poru, (p) => patches.push(p), { onNodeDown: (n, c) => downs.push({ n, c }) });
    const node = poru.nodes.get("main");

    poru.emit("raw", "Node", { op: "ready", sessionId: "abc" });
    poru.emit("nodeDisconnect", node, 1006);
    poru.emit("nodeDisconnect", node, 1006); // Poru close() emits again

    assert.equal(patches.filter((p) => p.connected === false).length, 1, "offline must be reported once");
    assert.equal(downs.length, 1, "reconnect must be scheduled once");
});

test("onNodeDown is not fired for a transient nodeError", () => {
    const poru = new EventEmitter();
    const downs = [];
    poru.nodes = new Map([["main", { name: "main", options: { host: "node.example", port: 2333 } }]]);
    wirePoruEvents(poru, () => {}, { onNodeDown: (n, c) => downs.push({ n, c }) });
    poru.emit("nodeError", { name: "main" }, new Error("ECONNRESET"));
    assert.equal(downs.length, 0);
});
