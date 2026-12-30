"use strict";

/**
 * Browser fingerprint for the Discord user token.
 *
 * Discord associates a session with the client that created it (browser,
 * version, OS, user-agent). Since late 2026 a token copied from one browser
 * and presented with another client's fingerprint is dropped immediately
 * after login ("logged out as soon as the bot starts"). The selfbot library
 * ships a stale default (Chrome 134 / Discord Client), so the fix is to let
 * the operator paste the values from the browser that holds the token.
 *
 * Stored in settings:
 *   discord_fingerprint  preset key: chrome | edge | firefox | safari | custom
 *   discord_user_agent   full UA string (always authoritative when set)
 *   discord_build        client_build_number override (optional)
 *
 * Everything is plain data — no network and no Discord calls here.
 */

// Defaults follow the current stable Discord web client (web build 700817,
// December 2026). They are only a starting point: the browser the token came
// from wins. `ua` is the browser's own UA, NOT the Discord desktop app's.
const PRESETS = {
    chrome: {
        label: "Chrome (Windows)",
        os: "Windows",
        os_version: "10",
        browser: "Chrome",
        browser_version: "160.0.0.0",
        client_build_number: 700817,
        ac: "x86_64",
        ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36",
    },
    edge: {
        label: "Edge (Windows)",
        os: "Windows",
        os_version: "10",
        browser: "Edge",
        browser_version: "160.0.0.0",
        client_build_number: 700817,
        ac: "x86_64",
        ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36 Edg/160.0.0.0",
    },
    firefox: {
        label: "Firefox (Windows)",
        os: "Windows",
        os_version: "10",
        browser: "Firefox",
        browser_version: "162.0",
        client_build_number: 700817,
        ac: "x86_64",
        ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
    },
    safari: {
        label: "Safari (macOS)",
        os: "Mac OS X",
        os_version: "10.15.7",
        browser: "Safari",
        browser_version: "18.6",
        client_build_number: 700817,
        ac: "x86_64",
        ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15",
    },
};

const DEFAULT_PRESET = "chrome";

// Discord web sends sec-ch-ua only from Chromium browsers. Firefox/Safari
// send none — and a Chromium-only header on a Firefox UA is itself a tell.
const CHROMIUM_FAMILY = new Set(["chrome", "edge"]);

// The Chromium major version in the UA (Chrome/160.0.0.0 → "160").
function chromiumMajor(ua) {
    const m = /Chrome\/(\d+)/.exec(ua) || /Edg\/(\d+)/.exec(ua);
    return m ? m[1] : "160";
}

/**
 * Turn a settings snapshot into the object the client options need.
 * Never throws: a corrupt/blank UA falls back to the preset, so a bad
 * setting can never stop the bot from booting.
 */
function buildFingerprint(raw = {}) {
    const presetName = Object.prototype.hasOwnProperty.call(PRESETS, raw.preset) ? raw.preset : DEFAULT_PRESET;
    const preset = PRESETS[presetName];
    // A pasted UA is only trusted if it still looks like a browser UA; a
    // corrupt value (typo, HTML, whitespace soup) must never reach the client.
    const rawUa = String(raw.userAgent || "").trim();
    const customUa = /^Mozilla\/\d/.test(rawUa) ? rawUa : "";
    const ua = customUa || preset.ua;

    // Re-derive the browser family from the UA when one was pasted: the
    // operator may keep the `chrome` preset while using a Firefox UA.
    const browser = /Edg\//i.test(ua) ? "Edge"
        : /Firefox\/|Gecko\/20100101/i.test(ua) ? "Firefox"
            : /Safari\//.test(ua) && !/Chrome\//.test(ua) ? "Safari"
                : /Chrome\//.test(ua) ? "Chrome"
                    : preset.browser;
    const browserVersion = (() => {
        const m = /(?:Chrome|Edg)\/([\d.]+)/.exec(ua)
            || /Firefox\/([\d.]+)/.exec(ua)
            || /Version\/([\d.]+).*Safari/.exec(ua);
        return m ? m[1] : preset.browser_version;
    })();
    const os = /Macintosh|Mac OS X/i.test(ua) ? "Mac OS X"
        : /Windows/i.test(ua) ? "Windows"
            : /Linux/i.test(ua) ? "Linux"
                : preset.os;
    const osVersion = os === "Mac OS X" ? "10.15.7" : os === "Linux" ? "6" : preset.os_version;
    const build = Number(raw.build);
    const clientBuild = Number.isFinite(build) && build > 0 ? build : preset.client_build_number;

    const secChUa = (() => {
        if (!CHROMIUM_FAMILY.has(browser.toLowerCase())) return undefined;
        const major = chromiumMajor(ua);
        const brand = browser === "Edge" ? "Microsoft Edge" : "Google Chrome";
        return `"Not:A-Brand";v="24", "Chromium";v="${major}", "${brand}";v="${major}"`;
    })();

    return {
        preset: presetName,
        browser,
        browserVersion,
        os,
        osVersion,
        clientBuild,
        ua,
        secChUa,
    };
}

// Properties only a Discord *desktop* client sends. The library's defaults are
// the desktop app (browser: "Discord Client"); leaving these in place next to
// a Chrome UA is a tell — Discord expects a web client to have none of them.
const DESKTOP_ONLY_KEYS = [
    "client_version", "os_sdk_version", "native_build_number",
    "os_arch", "app_arch",
];

/**
 * Make `client.options` browser-shaped.
 *
 * The library deep-merges our `ws.properties` over its desktop defaults, so
 * the desktop-only fields have to be deleted afterwards. Web-shaped fields
 * (device/referrer, empty strings) are added to match a real discord.com tab.
 * Returns the fingerprint that was applied.
 */
function applyToClient(client, raw = {}) {
    const fp = buildFingerprint(raw);
    const opts = client.options;
    for (const k of DESKTOP_ONLY_KEYS) delete opts.ws.properties[k];
    Object.assign(opts.ws.properties, {
        os: fp.os,
        os_version: fp.osVersion,
        browser: fp.browser,
        browser_version: fp.browserVersion,
        client_build_number: fp.clientBuild,
        browser_user_agent: fp.ua,
        device: "",
        device_model_name: "",
        system_locale: "en-US",
        has_client_mods: false,
        referrer: "",
        referring_domain: "",
        referrer_current: "",
        referring_domain_current: "",
        release_channel: "stable",
        client_event_source: null,
        client_app_state: "focused",
    });
    Object.assign(opts.http.headers, {
        "User-Agent": fp.ua,
        "sec-ch-ua": fp.secChUa,
        "sec-ch-ua-mobile": fp.secChUa ? "?0" : undefined,
        "sec-ch-ua-platform": fp.secChUa ? `"${fp.os}"` : undefined,
    });
    return fp;
}

/** Presets for the dashboard dropdown (no secrets here). */
function presetList() {
    return Object.entries(PRESETS).map(([key, p]) => ({
        key,
        label: p.label,
        ua: p.ua,
        browser: p.browser,
        browserVersion: p.browser_version,
    }));
}

/** Read the raw settings shape from the settings table. */
function loadRaw(db) {
    return {
        preset: db.getSetting("discord_fingerprint", DEFAULT_PRESET),
        userAgent: db.getSetting("discord_user_agent", ""),
        build: db.getSetting("discord_build", ""),
    };
}

/**
 * Validate + normalise a dashboard patch. Returns the three setting values
 * (empty string allowed) or throws with a readable message.
 */
function normalisePatch(body = {}) {
    const out = {};
    if ("preset" in body) {
        const p = String(body.preset || "").trim().toLowerCase();
        if (p && !PRESETS[p]) throw new Error(`Preset fingerprint tidak dikenal: ${p}`);
        out.preset = p || DEFAULT_PRESET;
    }
    if ("userAgent" in body) {
        const ua = String(body.userAgent || "").trim();
        if (ua.length > 400) throw new Error("User-Agent terlalu panjang");
        if (ua && !/^Mozilla\//i.test(ua)) throw new Error("User-Agent harus diawali 'Mozilla/...'");
        out.userAgent = ua;
    }
    if ("build" in body) {
        const b = String(body.build || "").trim();
        if (b && !/^\d{1,9}$/.test(b)) throw new Error("Client build harus berupa angka");
        out.build = b;
    }
    return out;
}

module.exports = {
    PRESETS,
    DEFAULT_PRESET,
    buildFingerprint,
    applyToClient,
    presetList,
    loadRaw,
    normalisePatch,
};
