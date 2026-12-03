"use client";

import { useState } from "react";
import { RotateCw, WifiOff } from "lucide-react";
import LoadingButton from "./LoadingButton";

/**
 * Shown in place of a page's content when loading it failed, so a failed request is never mistaken
 * for "nothing here". Uses the existing empty-state styles.
 */
export default function ErrorState({
  title = "Couldn't load this",
  message = "Check your internet connection and try again.",
  onRetry,
  style,
}: {
  title?: string;
  message?: string;
  onRetry?: () => unknown;
  style?: React.CSSProperties;
}) {
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    if (!onRetry) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="empty-state" role="alert" style={style}>
      <div className="empty-state-icon" style={{ color: "var(--gray-500)" }}>
        <WifiOff size={34} />
      </div>
      <div className="empty-state-title">{title}</div>
      <div className="empty-state-text">{message}</div>
      {onRetry && (
        <LoadingButton className="btn btn-secondary btn-sm" loading={retrying} onClick={retry}>
          <RotateCw size={14} /> Try again
        </LoadingButton>
      )}
    </div>
  );
}
