import { useCallback, useEffect, useState } from "react";

/** Mobile full-player chrome stays awake while the user interacts or playback is stopped. */
export function usePlayerControlsVisibility(enabled: boolean, playing: boolean, blocked: boolean, resetKey: string) {
  const [hidden, setHidden] = useState(false);
  const [activity, setActivity] = useState(0);
  const wake = useCallback(() => { setHidden(false); setActivity(n => n + 1); }, []);
  const toggle = () => {
    if (playing && !blocked) setHidden(value => !value);
    setActivity(n => n + 1);
  };
  useEffect(wake, [enabled, playing, blocked, resetKey, wake]);
  useEffect(() => {
    if (!enabled || !playing || blocked || hidden) return;
    const timer = window.setTimeout(() => setHidden(true), 3000);
    return () => window.clearTimeout(timer);
  }, [enabled, playing, blocked, hidden, activity, resetKey]);
  return { visible: !hidden || !playing || blocked, wake, toggle };
}
