"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const SHOW_DELAY_MS = 120;   // instant (prefetched) navigations finish before the bar ever appears
const GIVE_UP_MS = 15_000;   // never leave a bar running if a navigation is abandoned

/**
 * Thin progress bar at the top of the window while the app moves to another page. It starts on a click on
 * an internal link (or browser back/forward) and finishes when the new route's URL is committed.
 * The bar is driven through a ref, so it never re-renders the page.
 */
export default function RouteProgress() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const barRef = useRef<HTMLDivElement>(null);
  const state = useRef({ active: false, shown: false, width: 0, timers: [] as number[], location: "" });

  useEffect(() => {
    const s = state.current;
    const bar = () => barRef.current;
    const clearTimers = () => {
      s.timers.forEach((t) => window.clearTimeout(t));
      s.timers = [];
    };
    const setWidth = (w: number) => {
      s.width = w;
      const el = bar();
      if (el) el.style.width = `${w}%`;
    };

    const trickle = () => {
      setWidth(s.width + (90 - s.width) * 0.15);
      s.timers.push(window.setTimeout(trickle, 300));
    };

    const start = () => {
      if (s.active) return;
      s.active = true;
      s.timers.push(window.setTimeout(() => {
        const el = bar();
        if (!el || !s.active) return;
        s.shown = true;
        el.style.transition = "none";
        setWidth(0);
        void el.offsetWidth; // restart from 0 without animating backwards
        el.style.transition = "";
        el.style.opacity = "1";
        setWidth(18);
        s.timers.push(window.setTimeout(trickle, 300));
      }, SHOW_DELAY_MS));
      s.timers.push(window.setTimeout(done, GIVE_UP_MS));
    };

    const done = () => {
      if (!s.active) return;
      s.active = false;
      clearTimers();
      if (!s.shown) return;
      s.shown = false;
      const el = bar();
      if (!el) return;
      setWidth(100);
      s.timers.push(window.setTimeout(() => { el.style.opacity = "0"; }, 200));
      s.timers.push(window.setTimeout(() => setWidth(0), 500));
    };

    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = (e.target as Element | null)?.closest?.("a");
      if (!link || !link.href || link.hasAttribute("download")) return;
      if (link.target && link.target !== "_self") return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname.startsWith("/api/")) return;
      // Same page (or only a #hash change): nothing will load
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      start();
    };

    const onPopState = () => {
      if (window.location.pathname + window.location.search !== s.location) start();
    };

    const onExternalStart = () => start();
    const onExternalDone = () => done();

    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("lms:route-start", onExternalStart);
    window.addEventListener("lms:route-done", onExternalDone);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("lms:route-start", onExternalStart);
      window.removeEventListener("lms:route-done", onExternalDone);
      clearTimers();
    };
  }, []);

  // The new URL is committed: finish the bar
  useEffect(() => {
    state.current.location = window.location.pathname + window.location.search;
    window.dispatchEvent(new Event("lms:route-done"));
  }, [pathname, searchParams]);

  return <div ref={barRef} className="route-progress" aria-hidden="true" />;
}
