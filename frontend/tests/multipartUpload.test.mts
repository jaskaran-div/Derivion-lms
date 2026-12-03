// Run: npm test (node's built-in runner; Node strips the TypeScript types itself)
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { COMPLETE_RETRY_DELAYS_MS, UploadError, uploadFileDirectOrProxy } from "../src/lib/multipartUpload.ts";

const MB = 1024 * 1024;
const file = new Blob([new Uint8Array(20 * MB)]); // 3 parts of 8 MB
const partUrls = ["https://s3/p1", "https://s3/p2", "https://s3/p3"];

type Calls = { complete: number; abort: number; proxy: number; puts: string[]; waits: number[]; progress: number[] };
let calls: Calls;
let partResponses: Map<string, Array<number | "network">>; // per URL, the outcome of each attempt (default 200)
let completeOutcomes: Array<unknown>; // per attempt: an error to throw, or undefined for success

const httpError = (status?: number) => Object.assign(new Error(`HTTP ${status ?? "network"}`), status ? { response: { status } } : {});

beforeEach(() => {
  calls = { complete: 0, abort: 0, proxy: 0, puts: [], waits: [], progress: [] };
  partResponses = new Map();
  completeOutcomes = [];
  globalThis.fetch = (async (url: string) => {
    calls.puts.push(url);
    const outcome = partResponses.get(url)?.shift() ?? 200;
    if (outcome === "network") throw new TypeError("Failed to fetch");
    return new Response(null, { status: outcome, headers: outcome === 200 ? { ETag: `"${url.slice(-2)}"` } : {} });
  }) as typeof fetch;
});

const run = (mode: "direct" | "proxy" = "direct") =>
  uploadFileDirectOrProxy({
    file,
    onProgress: (p) => calls.progress.push(p),
    init: async () => ({ data: { data: mode === "direct" ? { mode, uploadId: "u1", key: "courses/videos/a.mp4", partSize: 8 * MB, partUrls } : { mode } } }),
    complete: async (payload) => {
      calls.complete += 1;
      assert.deepEqual(payload.parts.map((p) => p.PartNumber), [1, 2, 3]);
      const outcome = completeOutcomes.shift();
      if (outcome) throw outcome;
      return { saved: payload.key };
    },
    abort: async () => { calls.abort += 1; },
    proxy: async () => { calls.proxy += 1; return { proxied: true }; },
    wait: async (ms) => { calls.waits.push(ms); },
  });

describe("upload completion", () => {
  it("retries a failed completion and succeeds without re-sending the file", async () => {
    completeOutcomes = [httpError(), httpError(502)]; // network failure, then a gateway error, then success
    const result = await run();
    assert.deepEqual(result, { saved: "courses/videos/a.mp4" });
    assert.equal(calls.complete, 3);
    assert.equal(calls.puts.length, 3, "each part sent once");
    assert.equal(calls.proxy, 0);
    assert.equal(calls.abort, 0);
    assert.equal(calls.progress.at(-1), 100);
  });

  it("gives up after the last retry, cleans up, and never falls back to the server", async () => {
    completeOutcomes = Array(COMPLETE_RETRY_DELAYS_MS.length + 1).fill(httpError(500));
    await assert.rejects(run(), /HTTP 500/);
    assert.equal(calls.complete, COMPLETE_RETRY_DELAYS_MS.length + 1);
    assert.deepEqual(calls.waits, COMPLETE_RETRY_DELAYS_MS);
    assert.equal(calls.abort, 1);
    assert.equal(calls.proxy, 0);
    assert.ok(!calls.progress.includes(100));
  });

  it("does not retry answers a retry cannot fix (expired upload, deleted lesson)", async () => {
    for (const status of [409, 404, 400]) {
      calls.complete = 0;
      completeOutcomes = [httpError(status)];
      await assert.rejects(run(), new RegExp(`HTTP ${status}`));
      assert.equal(calls.complete, 1);
      assert.equal(calls.proxy, 0);
    }
  });
});

describe("parts", () => {
  it("retries a part that failed and continues", async () => {
    partResponses.set("https://s3/p2", ["network", 503]);
    completeOutcomes = [];
    await run();
    assert.equal(calls.puts.filter((u) => u.endsWith("p2")).length, 3);
    assert.equal(calls.complete, 1);
    assert.equal(calls.proxy, 0);
  });

  it("a part that keeps failing aborts the upload with a clear message, no fallback", async () => {
    partResponses.set("https://s3/p3", Array(10).fill("network"));
    await assert.rejects(run(), (err: unknown) => err instanceof UploadError && /interrupted/.test(err.message));
    assert.equal(calls.complete, 0);
    assert.equal(calls.abort, 1);
    assert.equal(calls.proxy, 0);
  });

  it("an expired part link is not retried", async () => {
    partResponses.set("https://s3/p1", [403]);
    await assert.rejects(run(), /link expired/);
    assert.equal(calls.puts.filter((u) => u.endsWith("p1")).length, 1);
  });
});

describe("setups without S3", () => {
  it("still upload through the server when the API says so", async () => {
    assert.deepEqual(await run("proxy"), { proxied: true });
    assert.equal(calls.puts.length, 0);
  });
});
