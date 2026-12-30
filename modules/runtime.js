"use strict";

const cfg = require("./config");
const stateMod = require("./state");

// Mutable, in-memory. Persisted to SQLite via cfg.saveRuntime().
const Runtime = cfg.loadRuntime();

function snapshot() {
    return { ...Runtime };
}

async function applyRuntimeConfig(patch, ctx) {
    // ctx exposes (all required by runtime.js):
    //   - ensurePoru(), markPoruDirty(), removePoruNode()
    //   - leaveVC(force), joinVC(guildId, channelId), getPlayer()
    //   - stopAll() — clear queue + stop player, used before node cycles
    //   - State, patch()
    const allowed = ["guildId", "channelId", "lavaHost", "lavaPort", "lavaPass", "lavaSecure", "chatRequestsEnabled"];
    const chk = async () => {
        // Clear the controller too: playerMod.stopAll() only patches State,
        // while PlayerController still owns queue/currentIndex and would
        // re-broadcast a stale "playing" track on the next tick.
        if (typeof ctx.stopAll === "function") { try { await ctx.stopAll(false); } catch {} }
    };
    const changed = {};
    let touched = false;
    for (const k of allowed) {
        if (k in (patch || {})) {
            const v = patch[k];
            if (v === null || v === undefined) continue;
            // Blank password from the dashboard means "keep the saved one":
            // publicConfig() never returns the real secret, so the input is
            // empty on every load and would otherwise wipe it to "" (→ WS 401).
            if (k === "lavaPass" && v === "") continue;
            if (Runtime[k] === v) continue;
            changed[k] = { from: Runtime[k], to: v };
            Runtime[k] = v;
            touched = true;
        }
    }
    if (!touched) return { changed: false };

    cfg.saveRuntime({
        lavaHost: Runtime.lavaHost,
        lavaPort: Runtime.lavaPort,
        lavaPass: Runtime.lavaPass,
        lavaSecure: Runtime.lavaSecure,
        guildId: Runtime.guildId,
        channelId: Runtime.channelId,
        chatRequestsEnabled: Runtime.chatRequestsEnabled,
    });

    try {
        const channelOrGuildChanged = !!changed.guildId || !!changed.channelId;
        const lavaChanged = !!changed.lavaHost || !!changed.lavaPort
            || !!changed.lavaPass || (changed.lavaSecure != null);

        // If Lavalink host/pass cleared → tear everything down.
        if (!Runtime.lavaHost || !Runtime.lavaPass) {
            await chk();
            try { await ctx.removePoruNode(); } catch {}
            try { await ctx.leaveVC(true); } catch {}
            stateMod.patch({ voiceConnected: false, lastError: null });
            ctx.markPoruDirty();
            return { changed: true, cleared: true };
        }

        // Only a real Lavalink field change may cycle the node. A chat-toggle
        // save must persist silently — it was killing the music mid-playback.
        if (!lavaChanged && !channelOrGuildChanged) {
            return { changed: true, restarted: false };
        }

        if (channelOrGuildChanged && !lavaChanged) {
            await chk();
            try { await ctx.leaveVC(false); } catch {}
            try {
                await ctx.ensurePoru();
                await ctx.joinVC(Runtime.guildId, Runtime.channelId);
            } catch (e) {
                console.error("❌ joinVC failed:", e.message);
                stateMod.patch({ lastError: e.message });
            }
            return { changed: true };
        }

        // Lavalink config changed: cycle the node. The voice session is bound
        // to the OLD node's Lavalink session (its sessionId/token were sent
        // there), so a new node would accept tracks but transmit nothing
        // ("posisi tetap 0"). Leave voice here and join again once the new
        // node is ready — a fresh handshake every time.
        const wasInVoice = !!stateMod.State.voiceConnected;
        ctx.markPoruDirty();
        const p = ctx.getPlayer?.();
        if (p) { await chk(); }
        if (wasInVoice) {
            try { await ctx.leaveVC(true); } catch {}
        }
        try {
            await ctx.ensurePoru();
        } catch (e) {
            stateMod.patch({ lastError: e.message });
        }
        // Wait up to 10s for a fresh node to appear.
        const t0 = Date.now();
        while (!stateMod.State.connected && Date.now() - t0 < 10000) {
            await new Promise((r) => setTimeout(r, 200));
        }
        if (stateMod.State.connected && Runtime.channelId && Runtime.guildId) {
            try { await ctx.joinVC(Runtime.guildId, Runtime.channelId, { lavalinkUp: true }); }
            catch (e) { console.error("❌ rejoinVC:", e.message); }
        }
        return { changed: true };
    } catch (e) {
        console.error("applyRuntimeConfig failed:", e.message);
        stateMod.patch({ lastError: e.message });
        return { changed: true, error: e.message };
    }
}

module.exports = { Runtime, applyRuntimeConfig, snapshot };
