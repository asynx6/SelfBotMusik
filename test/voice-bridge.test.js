"use strict";

/**
 * Voice bridge tests.
 *
 * @discordjs/voice v0.18 only starts its networking from addServerPacket();
 * addStatePacket() stores the packet but never retries. So when Discord
 * delivers VOICE_SERVER_UPDATE before VOICE_STATE_UPDATE, the connection hangs
 * in "signalling" forever: no UDP socket, no audio, and no error anywhere —
 * the bot is visible in the channel while ffmpeg decodes into the void.
 *
 * modules/voice-bridge.js re-orders the packets so this can never happen.
 */

const test = require("node:test");
const assert = require("node:assert");
const { Client } = require("discord.js-selfbot-v13");
const { joinVoiceChannel, VoiceConnectionStatus } = require("@discordjs/voice");
const { installVoiceBridge } = require("../modules/voice-bridge");

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const USER = "333333333333333333";

const SERVER_PACKET = {
    guild_id: GUILD,
    channel_id: CHANNEL,
    token: "tok",
    endpoint: "127.0.0.1",
};

const STATE_PACKET = {
    guild_id: GUILD,
    channel_id: CHANNEL,
    session_id: "sess",
    user_id: USER,
    self_mute: false,
    self_deaf: true,
};

function makeClient() {
    const client = new Client({ checkUpdate: false });
    client.user = { id: USER };
    client.guilds.cache.set(GUILD, {
        id: GUILD,
        client,
        shard: { status: 0, send: () => true },
    });
    installVoiceBridge(client);
    return client;
}

/**
 * Drive a connection with the given packet order and report whether the
 * networking layer actually started.
 */
function connectWithOrder(order) {
    const client = makeClient();
    const conn = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: client.__sbmVoiceBridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    // The fake endpoint refuses the connection; swallow the resulting error so
    // it does not crash the test process.
    conn.on("stateChange", () => {});
    conn.on("error", () => {});

    for (const kind of order) {
        if (kind === "server") client.voice.onVoiceServer({ ...SERVER_PACKET });
        else client.voice.onVoiceStateUpdate({ ...STATE_PACKET });
    }

    const status = conn.state.status;
    try { conn.destroy(); } catch {}
    return { status, started: status === VoiceConnectionStatus.Connecting || status === VoiceConnectionStatus.Ready };
}

test("voice bridge: state-then-server order starts the networking layer", () => {
    const { started, status } = connectWithOrder(["state", "server"]);
    assert.ok(started, `connection should start, but status was ${status}`);
});

test("voice bridge: server-then-state order also starts the networking layer", () => {
    // This is the order that used to hang forever in "signalling".
    const { started, status } = connectWithOrder(["server", "state"]);
    assert.ok(started, `connection should start, but status was ${status}`);
});

test("voice bridge: a voice state update for another user is ignored", () => {
    const client = makeClient();
    const conn = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: client.__sbmVoiceBridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    conn.on("stateChange", () => {});
    conn.on("error", () => {});

    // Somebody else joins the channel — their session_id is useless to us.
    client.voice.onVoiceStateUpdate({ ...STATE_PACKET, user_id: "999999999999999999" });
    client.voice.onVoiceServer({ ...SERVER_PACKET });

    assert.equal(
        conn.state.status,
        VoiceConnectionStatus.Signalling,
        "must not start networking on another member's voice state"
    );
    try { conn.destroy(); } catch {}
});

test("voice bridge: installVoiceBridge is idempotent", () => {
    const client = makeClient();
    const first = client.__sbmVoiceBridge;
    const second = installVoiceBridge(client);
    assert.equal(first, second, "the bridge must not be installed twice");
});

test("voice bridge: cached credentials prime a re-join without a fresh server update", () => {
    const client = makeClient();
    const bridge = client.__sbmVoiceBridge;

    // First join: Discord delivers both packets as usual.
    const conn1 = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: bridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    conn1.on("stateChange", () => {});
    conn1.on("error", () => {});
    client.voice.onVoiceStateUpdate({ ...STATE_PACKET });
    client.voice.onVoiceServer({ ...SERVER_PACKET });
    assert.ok(bridge.getLatest(GUILD), "credentials must be cached from the first handshake");

    // Engine handoff: destroy without the op-4 leave, then join again.
    try { conn1.destroy(false); } catch {}

    const conn2 = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: bridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    conn2.on("stateChange", () => {});
    conn2.on("error", () => {});

    // Discord only answers with VOICE_STATE_UPDATE (same session) — no
    // VOICE_SERVER_UPDATE. The cached server packet must start networking.
    client.voice.onVoiceStateUpdate({ ...STATE_PACKET });
    assert.equal(bridge.prime(GUILD), true);
    const status = conn2.state.status;
    assert.ok(
        status === VoiceConnectionStatus.Connecting || status === VoiceConnectionStatus.Ready,
        `primed connection should start, got ${status}`
    );
    try { conn2.destroy(false); } catch {}
});

test("voice bridge: leaving the channel clears cached credentials", () => {
    const client = makeClient();
    const bridge = client.__sbmVoiceBridge;
    const conn = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: bridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    conn.on("stateChange", () => {});
    conn.on("error", () => {});
    client.voice.onVoiceStateUpdate({ ...STATE_PACKET });
    client.voice.onVoiceServer({ ...SERVER_PACKET });
    assert.ok(bridge.getLatest(GUILD));

    client.voice.onVoiceStateUpdate({ ...STATE_PACKET, channel_id: null });
    assert.equal(bridge.getLatest(GUILD), null, "a real leave must invalidate the cached token");
    try { conn.destroy(); } catch {}
});

test("voice bridge: op-4 join sent while shard is reconnecting is queued, not dropped", () => {
    // Regression: during a gateway shard reconnect, sendPayload() returned
    // false. @discordjs/voice reads that as AdapterUnavailable, moves the
    // connection to "disconnected" and never retries — so the join was lost.
    const client = makeClient();
    const bridge = client.__sbmVoiceBridge;
    const sent = [];
    const shard = {
        status: 5, // Status.DISCONNECTED
        send: (data) => { sent.push(data); return true; },
    };
    client.guilds.cache.set(GUILD, { id: GUILD, client, shard });

    const conn = joinVoiceChannel({
        guildId: GUILD,
        channelId: CHANNEL,
        adapterCreator: bridge.adapterCreator(GUILD),
        selfDeaf: true,
        selfMute: false,
    });
    conn.on("stateChange", () => {});
    conn.on("error", () => {});

    assert.notEqual(
        conn.state.status,
        VoiceConnectionStatus.Disconnected,
        "must not fall into AdapterUnavailable while the shard is reconnecting"
    );
    assert.equal(sent.length, 0, "nothing can be sent while the shard is down");

    // Shard comes back: the queued join must be flushed.
    shard.status = 0; // Status.READY
    client.emit("shardReady", 0);
    assert.equal(sent.length, 1, "queued op-4 join must be sent once the shard is ready");
    assert.equal(sent[0].op, 4);
    assert.equal(sent[0].d.channel_id, CHANNEL);
    try { conn.destroy(); } catch {}
});
