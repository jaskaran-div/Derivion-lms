/**
 * Like setInterval, but skips ticks while the browser tab is hidden (a background tab, a minimised
 * window, a locked phone) and catches up with one immediate call when the tab is shown again.
 * Background tabs left open all day otherwise keep polling the API for nobody.
 * Returns a cleanup function for useEffect.
 */
export function setVisibleInterval(fn: () => void, ms: number): () => void {
  let missed = false;
  const timer = setInterval(() => {
    if (document.hidden) {
      missed = true;
      return;
    }
    fn();
  }, ms);
  const onVisibility = () => {
    if (!document.hidden && missed) {
      missed = false;
      fn();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
