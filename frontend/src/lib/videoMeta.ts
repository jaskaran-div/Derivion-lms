export interface VideoMeta {
  duration?: number; // whole seconds
  width?: number;
  height?: number;
}

/**
 * Duration and size of a local video file, read by the browser from the file's header (no upload, and
 * fast even for large files). Resolves to {} when the browser cannot read the format (e.g. some MKV/AVI)
 * or after `timeoutMs`, so callers never wait on it for long.
 */
export function readVideoMeta(file: File, timeoutMs = 10_000): Promise<VideoMeta> {
  if (typeof document === "undefined") return Promise.resolve({});
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let settled = false;
    const finish = (meta: VideoMeta) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(meta);
    };
    const timer = window.setTimeout(() => finish({}), timeoutMs);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () =>
      finish({
        duration: Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : undefined,
        width: video.videoWidth || undefined,
        height: video.videoHeight || undefined,
      });
    video.onerror = () => finish({});
    video.src = url;
  });
}
