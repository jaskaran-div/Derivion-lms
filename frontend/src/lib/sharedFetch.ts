/**
 * A tiny shared cache for data that several mounts ask for in quick succession: the header's
 * notifications and the sidebar's "new" dots are fetched by every page (each page renders its own
 * layout), so navigating from page to page used to repeat the same requests on every click.
 *
 * sharedFetch(key, maxAgeMs, load) returns the cached value if it is younger than maxAgeMs, joins a
 * request that is already in flight, or calls load(). Keys must include the user id. Everything is
 * cleared when the user signs out.
 */
type Entry = { at: number; value: unknown };

const values = new Map<string, Entry>();
const inFlight = new Map<string, Promise<unknown>>();

export function sharedFetch<T>(key: string, maxAgeMs: number, load: () => Promise<T>): Promise<T> {
  const hit = values.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit.value as T);
  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;
  const request = load()
    .then((value) => {
      values.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

// The last value for a key, however old (to render something immediately while refreshing)
export function peekShared<T>(key: string): T | undefined {
  return values.get(key)?.value as T | undefined;
}

// Store a value the page changed locally (e.g. after "mark all read"), so the next mount shows it
export function setShared<T>(key: string, value: T) {
  values.set(key, { at: Date.now(), value });
}

export function clearShared() {
  values.clear();
  inFlight.clear();
}

if (typeof window !== "undefined") {
  window.addEventListener("lms:logged-out", clearShared);
}
