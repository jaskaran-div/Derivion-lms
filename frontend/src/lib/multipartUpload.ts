// Browser-to-S3 multipart upload: the file goes straight to S3 in parts, then the API is asked to finish it.
//
// Failures are retried where they happen instead of starting over or sending the file another way:
// - each part is retried on network errors and S3 5xx/429;
// - the final "complete" request is retried on network errors, timeouts and 5xx. The API makes it safe to
//   repeat (an upload that S3 already assembled is recognised), so a lost answer is not a failed upload.
// The whole file is never re-sent through the API server: if the upload really cannot finish, the admin sees
// a clear error and uploads again. ("proxy" mode exists only for setups without S3, e.g. local development.)

export type UploadedPart = { ETag: string; PartNumber: number };

export type DirectInit = {
  mode: "direct" | "proxy";
  uploadId?: string;
  key?: string;
  partSize?: number;
  partUrls?: string[];
};

export class UploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadError";
  }
}

export type UploadOptions = {
  file: Blob;
  onProgress?: (p: number) => void;
  init: () => Promise<{ data: { data: DirectInit } }>;
  complete: (payload: { uploadId: string; key: string; parts: UploadedPart[] }) => Promise<unknown>;
  abort: (payload: { uploadId: string; key: string }) => Promise<unknown>;
  proxy: () => Promise<unknown>;
  /** Waits between retries; replaced in tests */
  wait?: (ms: number) => Promise<void>;
};

/** Delays before each retry of a part (so up to 4 attempts) */
export const PART_RETRY_DELAYS_MS = [1000, 3000, 8000];
/** Delays before each retry of the completion request (so up to 5 attempts within about 30 s, plus the requests themselves) */
export const COMPLETE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000];
const PART_CONCURRENCY = 4;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const httpStatus = (err: unknown): number | undefined =>
  (err as { response?: { status?: number } } | null)?.response?.status;

/** No answer at all (network error, timeout) or a temporary server problem: worth asking again */
export const isRetryable = (status: number | undefined) =>
  status === undefined || status === 408 || status === 429 || status >= 500;

async function uploadParts(
  file: Blob,
  partSize: number,
  partUrls: string[],
  wait: (ms: number) => Promise<void>,
  onProgress?: (p: number) => void
) {
  const parts: UploadedPart[] = new Array(partUrls.length);
  let uploaded = 0;
  let next = 0;

  const putPart = async (index: number, blob: Blob) => {
    for (let attempt = 0; ; attempt++) {
      let status: number | undefined;
      try {
        const res = await fetch(partUrls[index], { method: "PUT", body: blob });
        if (res.ok) {
          const etag = res.headers.get("ETag") || res.headers.get("etag");
          if (!etag) throw new UploadError("S3 did not return an ETag. Check bucket CORS ExposeHeaders.");
          return etag;
        }
        status = res.status;
      } catch (err) {
        if (err instanceof UploadError) throw err;
        status = undefined; // network error
      }
      if (!isRetryable(status) || attempt >= PART_RETRY_DELAYS_MS.length) {
        throw new UploadError(
          status === 403
            ? "The upload link expired. Please upload the file again."
            : "The upload was interrupted. Please check your connection and upload the file again."
        );
      }
      await wait(PART_RETRY_DELAYS_MS[attempt]);
    }
  };

  const worker = async () => {
    while (next < partUrls.length) {
      const index = next++;
      const start = index * partSize;
      const blob = file.slice(start, Math.min(start + partSize, file.size));
      parts[index] = { ETag: await putPart(index, blob), PartNumber: index + 1 };
      uploaded += blob.size;
      onProgress?.(Math.min(96, Math.round((uploaded / file.size) * 96)));
    }
  };

  await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, partUrls.length) }, () => worker()));
  return parts;
}

export async function uploadFileDirectOrProxy({ file, onProgress, init, complete, abort, proxy, wait = sleep }: UploadOptions) {
  const info = (await init()).data.data;
  if (info.mode === "proxy") {
    // Only when the server has no S3 configured
    const result = await proxy();
    onProgress?.(100);
    return result;
  }
  if (!info.uploadId || !info.key || !info.partUrls?.length) {
    throw new UploadError("The upload could not start. Please try again.");
  }
  const ids = { uploadId: info.uploadId, key: info.key };

  onProgress?.(1);
  let parts: UploadedPart[];
  try {
    parts = await uploadParts(file, info.partSize || 8 * 1024 * 1024, info.partUrls, wait, onProgress);
  } catch (err) {
    await abort(ids).catch(() => {});
    throw err;
  }

  onProgress?.(98);
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await complete({ ...ids, parts });
      onProgress?.(100);
      return result;
    } catch (err) {
      if (!isRetryable(httpStatus(err)) || attempt >= COMPLETE_RETRY_DELAYS_MS.length) {
        // Frees the stored parts; harmless if S3 had in fact finished the upload
        await abort(ids).catch(() => {});
        throw err;
      }
      await wait(COMPLETE_RETRY_DELAYS_MS[attempt]);
    }
  }
}
