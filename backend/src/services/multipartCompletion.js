// Finishing a browser's direct-to-S3 multipart upload, safely repeatable.
//
// The browser retries the completion request when it fails or its response is lost, and a request can arrive
// twice. S3 forgets an upload id once the upload is completed (or aborted), so a repeat of a completion that
// already succeeded gets NoSuchUpload: in that case the object itself is checked, and if it is there (with the
// expected size) the upload counts as complete. Nothing here ever re-sends the file.
const { completeMultipartUpload, getObjectSize, getCloudFrontUrl } = require('../config/aws');

class UploadCompletionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// S3 errors that mean the request itself is wrong: retrying the same parts will not help
const PERMANENT_S3_ERRORS = new Set(['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall', 'InvalidRequest', 'MalformedXML']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A completion that is still running in another request may not have produced the object yet
const OBJECT_CHECK_DELAYS_MS = [0, 1000, 2000];

const findCompletedObject = async (key, expectedSize, delays) => {
  for (const delay of delays) {
    if (delay) await sleep(delay);
    const size = await getObjectSize(key);
    if (size !== null) return !expectedSize || size === expectedSize;
  }
  return false;
};

/**
 * Completes the upload, or confirms that an earlier request already did.
 * @returns {{ s3Key: string, cloudFrontUrl: string, recovered: boolean }}
 * @throws {UploadCompletionError} with an HTTP status for problems a retry cannot fix (4xx); other errors
 *   (S3 or network trouble) are passed through so the caller answers 5xx and the browser retries.
 */
const completeUploadOnce = async ({ key, uploadId, parts, expectedSize, objectCheckDelays = OBJECT_CHECK_DELAYS_MS }) => {
  try {
    const done = await completeMultipartUpload(key, uploadId, parts.map((p) => ({ ETag: p.ETag, PartNumber: p.PartNumber })));
    return { ...done, recovered: false };
  } catch (err) {
    const code = err?.name || err?.Code;
    if (code === 'NoSuchUpload') {
      const size = parseInt(expectedSize, 10) || 0;
      if (await findCompletedObject(key, size, objectCheckDelays)) {
        return { s3Key: key, cloudFrontUrl: getCloudFrontUrl(key), recovered: true };
      }
      throw new UploadCompletionError(409, 'This upload expired or was cancelled. Please upload the file again.');
    }
    if (PERMANENT_S3_ERRORS.has(code)) {
      throw new UploadCompletionError(400, 'The uploaded parts did not match. Please upload the file again.');
    }
    throw err;
  }
};

const validParts = (parts) =>
  Array.isArray(parts) && parts.length > 0 && parts.every((p) => p && typeof p.ETag === 'string' && Number.isInteger(p.PartNumber) && p.PartNumber > 0);

module.exports = { completeUploadOnce, UploadCompletionError, validParts };
