"use client";

import { useEffect, useState } from "react";

// The value, updated only after it has stopped changing for `ms` (search boxes: one request per pause, not per key)
export function useDebouncedValue<T>(value: T, ms = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}
