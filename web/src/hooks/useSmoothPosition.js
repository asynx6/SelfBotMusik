import { useEffect, useRef, useState } from "react";
import { usePlayerPosition } from "../context/PlayerContext";

// The node reports position in ~5 s steps (one playerUpdate frame per tick),
// so binding the progress bar straight to it made the bar jump in five-second
// chunks — one of the reasons playback felt sluggish. Extrapolate locally
// between reports and re-anchor on every authoritative value.
const STEP_MS = 500;

export function useSmoothPosition(playing, paused) {
  const raw = usePlayerPosition();
  const duration = Number(playing?.duration) || 0;
  const [shown, setShown] = useState(raw);
  const anchor = useRef({ base: raw, at: Date.now() });

  // Re-anchor whenever the server tells us something new, or the track changes.
  useEffect(() => {
    anchor.current = { base: raw, at: Date.now() };
    setShown(raw);
  }, [raw, playing?.id]);

  useEffect(() => {
    if (!playing || paused) return undefined;
    const id = setInterval(() => {
      setShown(anchor.current.base + (Date.now() - anchor.current.at));
    }, STEP_MS);
    return () => clearInterval(id);
  }, [playing, paused]);

  if (!playing) return 0;
  // While paused the anchor is the truth; extrapolation would drift forward.
  if (paused) return raw;
  const value = Math.max(0, shown);
  return duration > 0 ? Math.min(duration, value) : value;
}
