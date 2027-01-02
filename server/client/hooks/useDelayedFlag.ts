import { useEffect, useState } from "react";

/** How long something must go on before its spinner shows: a save that lands sooner shows none. */
export const SPINNER_DELAY_MS = 300;

/**
 * `on`, but only once it has stayed on for `delay` ms; off again at once. For spinners and "Saving…" notes, which
 * otherwise flash on and off with every fast save.
 */
export function useDelayedFlag(on: boolean, delay = SPINNER_DELAY_MS): boolean {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!on) {
      setWaited(false);
      return;
    }
    const timer = setTimeout(() => setWaited(true), delay);
    return () => clearTimeout(timer);
  }, [on, delay]);
  // Off the moment `on` is, without waiting for the effect to catch up
  return on && waited;
}
