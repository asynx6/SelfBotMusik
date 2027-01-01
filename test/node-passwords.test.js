"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { resolveNodePasswords } = require("../modules/config");

const MAIN = { name: "main", host: "127.0.0.1", port: 2333, password: "selfbotlocal", secure: false };
const PUB = { name: "cadangan-1", host: "lavalinkv4.serenetia.com", port: 443, password: "https://seretia.link/discord", secure: true };

test("re-added main without password keeps its own password, never the public one", () => {
    const prev = [PUB]; // main was removed from the list
    const prevMain = { lavaHost: "127.0.0.1", lavaPort: 2333, lavaPass: "selfbotlocal" };
    const { nodes, missing } = resolveNodePasswords(
        [{ host: "127.0.0.1", port: 2333, secure: false }, PUB],
        prev,
        prevMain,
    );
    assert.equal(nodes[0].password, "selfbotlocal");
    assert.equal(nodes[1].password, "https://seretia.link/discord");
    assert.deepEqual(missing, []);
});

test("password lookup matches host AND port", () => {
    const prev = [{ host: "127.0.0.1", port: 2333, password: "a" }];
    const { nodes, missing } = resolveNodePasswords([{ host: "127.0.0.1", port: 443 }], prev, {});
    assert.equal(nodes[0].password, "");
    assert.deepEqual(missing, ["127.0.0.1:443"]);
});

test("a brand-new node without a password is reported missing", () => {
    const { missing } = resolveNodePasswords([{ host: "node.example", port: 443 }], [], {});
    assert.deepEqual(missing, ["node.example:443"]);
});

test("explicit password wins over the saved one", () => {
    const { nodes } = resolveNodePasswords(
        [{ host: MAIN.host, port: MAIN.port, password: "new" }],
        [MAIN],
        {},
    );
    assert.equal(nodes[0].password, "new");
});


test("nodeCandidates drops public nodes from automatic failover, keeps local ones", () => {
    const cfgPath = require.resolve("../modules/config");
    const cached = require.cache[cfgPath];
    require.cache[cfgPath] = { id: cfgPath, filename: cfgPath, loaded: true, exports: {
        loadNodes: () => [{ name: "cadangan-1", host: "lavalinkv4.serenetia.com", port: 443, password: "x", secure: true }],
    } };
    delete require.cache[require.resolve("../modules/poru-manager")];
    try {
        const { nodeCandidates } = require("../modules/poru-manager");
        const list = nodeCandidates({ lavaHost: "127.0.0.1", lavaPort: 2333, lavaPass: "selfbotlocal", lavaSecure: false });
        assert.equal(list[0].host, "127.0.0.1");
        assert.ok(list.every((n) => /^(127\.0\.0\.1|localhost|::1)$/.test(n.host)), "public node must not be a playback failover");
    } finally {
        if (cached) require.cache[cfgPath] = cached; else delete require.cache[cfgPath];
        delete require.cache[require.resolve("../modules/poru-manager")];
    }
});
