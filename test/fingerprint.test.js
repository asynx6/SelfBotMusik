"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fingerprint = require("../modules/fingerprint");

test("fingerprint: each preset is internally consistent (UA matches browser/os/build)", () => {
    for (const p of fingerprint.presetList()) {
        const fp = fingerprint.buildFingerprint({ preset: p.key });
        assert.equal(fp.preset, p.key);
        assert.ok(fp.ua.length > 20, "UA harus ada");
        // Nama browser di preset harus muncul di UA-nya sendiri.
        if (p.key === "chrome") assert.match(fp.ua, /Chrome\/160/);
        if (p.key === "edge") assert.match(fp.ua, /Edg\/160/);
        if (p.key === "firefox") assert.match(fp.ua, /Firefox\/162/);
        if (p.key === "safari") assert.match(fp.ua, /Safari\/605/);
        assert.ok(fp.clientBuild > 0);
        assert.equal(fp.browser, p.browser);
    }
});

test("fingerprint: Chromium browsers get sec-ch-ua; Firefox/Safari get none", () => {
    assert.match(fingerprint.buildFingerprint({ preset: "chrome" }).secChUa, /"Google Chrome";v="160"/);
    assert.match(fingerprint.buildFingerprint({ preset: "edge" }).secChUa, /"Microsoft Edge";v="160"/);
    assert.equal(fingerprint.buildFingerprint({ preset: "firefox" }).secChUa, undefined);
    assert.equal(fingerprint.buildFingerprint({ preset: "safari" }).secChUa, undefined);
});

test("fingerprint: a pasted User-Agent overrides the preset's browser/version/os", () => {
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    const fp = fingerprint.buildFingerprint({ preset: "chrome", userAgent: ua });
    assert.equal(fp.ua, ua);
    assert.equal(fp.browser, "Chrome");
    assert.equal(fp.browserVersion, "158.0.0.0");
    assert.equal(fp.os, "Mac OS X");
    assert.match(fp.secChUa, /v="158"/);
});

test("fingerprint: Firefox UA removes sec-ch-ua even when the preset was chrome", () => {
    const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0";
    const fp = fingerprint.buildFingerprint({ preset: "chrome", userAgent: ua });
    assert.equal(fp.browser, "Firefox");
    assert.equal(fp.secChUa, undefined);
});

test("fingerprint: a corrupt preset falls back without throwing", () => {
    const fp = fingerprint.buildFingerprint({ preset: "netscape-navigator", userAgent: "garbage" });
    assert.equal(fp.preset, "chrome");
    assert.ok(fp.ua.startsWith("Mozilla/"));
});

test("fingerprint: applyToClient strips desktop-only fields and keeps HTTP/gateway UA in sync", () => {
    const { Client } = require("discord.js-selfbot-v13");
    const client = new Client({ checkUpdate: false });
    const fp = fingerprint.applyToClient(client, { preset: "firefox" });
    const props = client.options.ws.properties;
    const headers = client.options.http.headers;

    for (const key of ["client_version", "os_sdk_version", "native_build_number"]) {
        assert.equal(key in props, false, `${key} tidak boleh tersisa`);
    }
    assert.equal(props.browser, "Firefox");
    assert.equal(props.browser_user_agent, fp.ua);
    assert.equal(headers["User-Agent"], fp.ua);
    assert.equal(headers["sec-ch-ua"], undefined, "Firefox tidak mengirim sec-ch-ua");
    assert.equal(headers["sec-ch-ua-platform"], undefined);
});

test("fingerprint: normalisePatch validates and rejects garbage", () => {
    assert.deepEqual(fingerprint.normalisePatch({ preset: "Firefox" }), { preset: "firefox" });
    assert.deepEqual(fingerprint.normalisePatch({ userAgent: "Mozilla/5.0 test" }), { userAgent: "Mozilla/5.0 test" });
    assert.deepEqual(fingerprint.normalisePatch({ build: "700817" }), { build: "700817" });
    assert.throws(() => fingerprint.normalisePatch({ preset: "opera" }), /tidak dikenal/i);
    assert.throws(() => fingerprint.normalisePatch({ userAgent: "curl/8" }), /Mozilla/i);
    assert.throws(() => fingerprint.normalisePatch({ build: "abc" }), /angka/i);
    assert.throws(() => fingerprint.normalisePatch({ userAgent: "Mozilla/" + "x".repeat(500) }), /terlalu panjang/i);
});
