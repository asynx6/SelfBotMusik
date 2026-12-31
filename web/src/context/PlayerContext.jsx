import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from "react";
import { api } from "../services/api";

const PlayerContext = createContext(null);
const PositionContext = createContext(0);

const INITIAL_STATE = {
  connected: false,
  activeNode: "",
  botReady: false,
  voiceConnected: false,
  playing: null,
  queue: [],
  paused: false,
  volume: 100,
  voiceChannelId: "",
  guildId: "",
  lastError: null,
  playbackError: null,
  loop: 0,
  loading: false,
  needsSetup: false,
};

// Everything that should repaint the page when it changes. `position` is
// deliberately absent: the server sends it every few seconds for as long as a
// track plays, and keeping it in the same object re-rendered every list on the
// page on each tick — that is what made the dashboard feel sluggish exactly
// while music was playing. Position has its own context below.
function stableKey(s) {
  const q = s.queue || [];
  let queueKey = String(q.length);
  for (const t of q) queueKey += "," + (t.id ?? t.uri ?? t.title);
  return [
    s.connected, s.activeNode, s.botReady, s.voiceConnected, s.paused, s.volume, s.loop,
    s.lastError, s.playbackError, s.voiceChannelId, s.guildId, s.loading,
    s.playing ? `${s.playing.id}|${s.playing.title}|${s.playing.uri}|${s.playing.duration}` : "",
    queueKey,
  ].join("~");
}

export function PlayerProvider({ children }) {
  const [state, setState] = useState(INITIAL_STATE);
  const [position, setPosition] = useState(0);
  const [wsConnected, setWsConnected] = useState(false);

  const apply = useCallback((data) => {
    if (!data) return;
    if (Number.isFinite(data.position)) setPosition(data.position);
    setState((prev) => {
      const next = { ...prev, ...data };
      delete next.position;
      // Keeping the previous object when nothing meaningful changed is what
      // stops a position-only frame from re-rendering the whole tree.
      return stableKey(next) === stableKey(prev) ? prev : next;
    });
  }, []);

  useEffect(() => {
    // Initial state fetch
    api.getState()
      .then(apply)
      .catch((err) => console.error("Failed to fetch initial state:", err));

    // Connect WebSocket
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.host;
    const wsUrl = `${protocol}//${host}`;

    let ws = null;
    let reconnectTimeout = null;

    function connectWs() {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === "state" && payload.data) {
            apply(payload.data);
          }
        } catch (err) {
          console.error("WS message parse error:", err);
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        reconnectTimeout = setTimeout(connectWs, 2000);
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connectWs();

    return () => {
      if (ws) ws.close();
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
    };
  }, [apply]);

  const value = useMemo(() => ({ state, wsConnected, setState }), [state, wsConnected]);

  return (
    <PlayerContext.Provider value={value}>
      <PositionContext.Provider value={position}>{children}</PositionContext.Provider>
    </PlayerContext.Provider>
  );
}

export function usePlayer() {
  return useContext(PlayerContext);
}

export function usePlayerPosition() {
  return useContext(PositionContext);
}
