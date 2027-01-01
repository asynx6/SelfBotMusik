"use strict";

const { EventEmitter } = require("events");

class BaseEngine extends EventEmitter {
    constructor() {
        super();
        this.name = "base";
    }

    async play(trackRow, options = {}) {
        throw new Error(`play() not implemented on ${this.constructor.name}`);
    }

    async pause() {
        throw new Error(`pause() not implemented on ${this.constructor.name}`);
    }

    async resume() {
        throw new Error(`resume() not implemented on ${this.constructor.name}`);
    }

    async stop() {
        throw new Error(`stop() not implemented on ${this.constructor.name}`);
    }

    async setVolume(volume) {
        throw new Error(`setVolume() not implemented on ${this.constructor.name}`);
    }

    getPositionMs() {
        throw new Error(`getPositionMs() not implemented on ${this.constructor.name}`);
    }

    /**
     * Real length of the media now loaded, in ms, or 0 when unknown.
     *
     * The library row's duration_ms comes from YouTube metadata and can be
     * wildly wrong for a file the yt-dlp fallback downloaded (row 285 says
     * 1211 s, the cached m4a is 214 s). The stall watchdog needs the real
     * number: frozen at the end of the file is a finished track, not a stall.
     */
    getLoadedDurationMs() {
        return 0;
    }

    async destroy() {
        throw new Error(`destroy() not implemented on ${this.constructor.name}`);
    }
}

module.exports = { BaseEngine };
