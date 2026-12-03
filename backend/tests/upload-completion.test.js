// Completing a direct-to-S3 upload must be safe to retry and to repeat: the browser retries when the request fails
// or its answer is lost, and nothing may ever fall back to sending the whole video through the API server.
const assert = require('node:assert/strict');
const { beforeEach, describe, it } = require('node:test');
const { installMockModule, response } = require('./helpers/mocks');

const NEW_KEY = 'courses/videos/new.mp4';
const OLD_KEY = 'courses/videos/old.mp4';
const SIZE = 50 * 1024 * 1024;

// A fake S3 that behaves like the real one: an upload id disappears once completed or aborted
const s3 = {};
const db = {};
const s3Error = (name, status = 400) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const reset = () => {
  s3.uploads = new Map([['upload-1', { key: NEW_KEY, size: SIZE }]]);
  s3.objects = new Map([[OLD_KEY, 1000]]);
  s3.completeCalls = 0;
  s3.failNext = []; // errors thrown by the next completeMultipartUpload calls, in order
  s3.loseResponse = false; // complete the upload but fail the request (answer lost on the way back)
  db.content = { id: 'v1', type: 'VIDEO', sectionId: 's1', s3Key: OLD_KEY, duration: 1800 };
  db.course = { id: 'c1', previewVideo: null };
  db.contentUpdates = 0;
  db.deleted = [];
};

const tick = () => new Promise((resolve) => setImmediate(resolve));
const prisma = {
  content: {
    findUnique: async ({ where }) => { await tick(); return where.id === db.content.id ? { ...db.content } : null; },
    update: async ({ data }) => { await tick(); db.contentUpdates += 1; Object.assign(db.content, data); return { ...db.content }; },
    findMany: async () => [{ duration: db.content.duration }],
  },
  section: { findUnique: async () => ({ courseId: 'c1' }) },
  course: {
    findUnique: async ({ where }) => (where.id === db.course.id ? { ...db.course } : null),
    update: async ({ data }) => { Object.assign(db.course, data); return { ...db.course }; },
  },
};
installMockModule(require.resolve('../src/config/database'), prisma);
installMockModule(require.resolve('../src/config/aws'), {
  completeMultipartUpload: async (key, uploadId) => {
    s3.completeCalls += 1;
    await tick();
    if (s3.failNext.length) throw s3.failNext.shift();
    const upload = s3.uploads.get(uploadId);
    if (!upload || upload.key !== key) throw s3Error('NoSuchUpload', 404);
    s3.uploads.delete(uploadId);
    s3.objects.set(key, upload.size);
    if (s3.loseResponse) { s3.loseResponse = false; throw s3Error('TimeoutError', 500); }
    return { s3Key: key, cloudFrontUrl: `https://cdn.example/${key}` };
  },
  getObjectSize: async (key) => (s3.objects.has(key) ? s3.objects.get(key) : null),
  deleteFromS3: async (key) => { db.deleted.push(key); s3.objects.delete(key); },
  getCloudFrontUrl: (key) => `https://cdn.example/${key}`,
  getPublicMediaUrl: (key) => `/api/media/${key}`,
  isAwsConfigured: () => true,
  generateS3Key: (folder, name) => `${folder}/${name}`,
  getPresignedUploadUrl: async () => 'https://upload.example',
  getPresignedDownloadUrl: async () => 'https://signed.example',
  createMultipartUpload: async () => { throw s3Error('ServiceUnavailable', 503); },
  getUploadPartUrl: async () => 'https://part.example',
  abortMultipartUpload: async () => {},
  uploadToS3: async () => { throw new Error('the whole file must never be sent through the server'); },
});

const content = require('../src/controllers/contentController');
const course = require('../src/controllers/courseController');
const { completeUploadOnce } = require('../src/services/multipartCompletion');

const body = (over = {}) => ({ uploadId: 'upload-1', key: NEW_KEY, parts: [{ ETag: '"a"', PartNumber: 1 }], fileSize: SIZE, mimeType: 'video/mp4', duration: 300, ...over });
const completeLesson = async (over) => {
  const res = response();
  await content.completeContentMultipart({ params: { id: 'v1' }, body: body(over) }, res);
  return res;
};

describe('lesson upload completion', () => {
  beforeEach(reset);

  it('a failed completion saves nothing, keeps the old video, and answers 5xx so the browser retries', async () => {
    s3.failNext.push(s3Error('InternalError', 500));
    const res = await completeLesson();
    assert.equal(res.statusCode, 500);
    assert.equal(db.content.s3Key, OLD_KEY);
    assert.equal(db.contentUpdates, 0);
    assert.deepEqual(db.deleted, []);
    assert.ok(s3.uploads.has('upload-1'), 'the multipart upload is kept, so a retry can complete it');
  });

  it('the retry after a failed completion succeeds and saves the new video once', async () => {
    s3.failNext.push(s3Error('SlowDown', 503));
    assert.equal((await completeLesson()).statusCode, 500);
    const res = await completeLesson();
    assert.equal(res.statusCode, 200);
    assert.equal(db.content.s3Key, NEW_KEY);
    assert.equal(db.content.duration, 300);
    assert.equal(db.contentUpdates, 1);
    assert.deepEqual(db.deleted, [OLD_KEY], 'only the replaced video is deleted');
    assert.ok(s3.objects.has(NEW_KEY));
  });

  it('recovers when S3 completed the upload but the answer was lost (retry gets NoSuchUpload)', async () => {
    s3.loseResponse = true;
    assert.equal((await completeLesson()).statusCode, 500);
    assert.ok(!s3.uploads.has('upload-1') && s3.objects.has(NEW_KEY), 'S3 did complete it');
    const res = await completeLesson();
    assert.equal(res.statusCode, 200);
    assert.equal(db.content.s3Key, NEW_KEY);
    assert.deepEqual(db.deleted, [OLD_KEY]);
  });

  it('a repeated completion after success answers the same and changes nothing', async () => {
    assert.equal((await completeLesson()).statusCode, 200);
    const callsAfterFirst = s3.completeCalls;
    const res = await completeLesson();
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.s3Key, NEW_KEY);
    assert.equal(s3.completeCalls, callsAfterFirst, 'S3 is not asked again');
    assert.equal(db.contentUpdates, 1);
    assert.deepEqual(db.deleted, [OLD_KEY]);
  });

  it('two completion requests at the same time both succeed and never delete the new video', async () => {
    const [a, b] = await Promise.all([completeLesson(), completeLesson()]);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.equal(db.content.s3Key, NEW_KEY);
    assert.ok(!db.deleted.includes(NEW_KEY));
    assert.ok(s3.objects.has(NEW_KEY));
  });

  it('an upload that expired or was aborted answers 409 (start again) and saves nothing', async () => {
    s3.uploads.clear();
    const res = await completeLesson();
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /upload the file again/);
    assert.equal(db.content.s3Key, OLD_KEY);
  });

  it('an object of the wrong size is not accepted as the completed upload', async () => {
    s3.uploads.clear();
    s3.objects.set(NEW_KEY, 123);
    const res = await completeLesson();
    assert.equal(res.statusCode, 409);
    assert.equal(db.content.s3Key, OLD_KEY);
  });

  it('parts S3 rejects answer 400 (not retried)', async () => {
    s3.failNext.push(s3Error('InvalidPart'));
    const res = await completeLesson();
    assert.equal(res.statusCode, 400);
    assert.equal(db.content.s3Key, OLD_KEY);
  });

  it('refuses keys outside the lesson\'s upload folder and malformed parts', async () => {
    for (const over of [{ key: 'courses/documents/x.pdf' }, { key: 'backups/2026/courses/videos/a.mp4' }, { parts: [{ ETag: 1, PartNumber: 'x' }] }, { parts: [] }]) {
      const res = await completeLesson(over);
      assert.equal(res.statusCode, 400, JSON.stringify(over));
    }
    assert.equal(s3.completeCalls, 0);
    assert.equal(db.content.s3Key, OLD_KEY);
  });

  it('waits briefly for a completion still running in another request', async () => {
    s3.uploads.clear();
    setTimeout(() => s3.objects.set(NEW_KEY, SIZE), 20);
    const done = await completeUploadOnce({ key: NEW_KEY, uploadId: 'upload-1', parts: body().parts, expectedSize: SIZE, objectCheckDelays: [0, 50] });
    assert.equal(done.recovered, true);
  });
});

describe('upload start', () => {
  beforeEach(reset);

  it('an S3 failure when starting answers 503 instead of switching to sending the file through the server', async () => {
    const res = response();
    await content.initContentMultipart({ params: { id: 'v1' }, body: { fileName: 'a.mp4', contentType: 'video/mp4', fileSize: SIZE } }, res);
    assert.equal(res.statusCode, 503);
    assert.notEqual(res.body?.data?.mode, 'proxy');
    const res2 = response();
    await course.initPreviewMultipart({ params: { id: 'c1' }, body: { fileName: 'p.mp4', contentType: 'video/mp4', fileSize: SIZE } }, res2);
    assert.equal(res2.statusCode, 503);
  });
});

describe('course preview upload completion', () => {
  beforeEach(() => { reset(); s3.uploads.set('upload-p', { key: 'courses/c1/preview/p.mp4', size: SIZE }); });
  const completePreview = async () => {
    const res = response();
    await course.completePreviewMultipart({ params: { id: 'c1' }, body: { uploadId: 'upload-p', key: 'courses/c1/preview/p.mp4', parts: [{ ETag: '"a"', PartNumber: 1 }], fileSize: SIZE } }, res);
    return res;
  };

  it('retry after a lost answer and repeated requests both succeed', async () => {
    s3.loseResponse = true;
    assert.equal((await completePreview()).statusCode, 500);
    const retry = await completePreview();
    assert.equal(retry.statusCode, 200);
    assert.equal(db.course.previewVideo, '/api/media/courses/c1/preview/p.mp4');
    const calls = s3.completeCalls;
    assert.equal((await completePreview()).statusCode, 200);
    assert.equal(s3.completeCalls, calls, 'already saved: S3 is not asked again');
  });
});
