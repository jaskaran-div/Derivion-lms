// A video's length is sent by the admin's browser when the upload completes, so lessons and course totals show
// it without anyone playing the video first. A replaced video must never keep the previous file's length.
const assert = require('node:assert/strict');
const { beforeEach, describe, it } = require('node:test');
const { installMockModule, response } = require('./helpers/mocks');

const db = {};
const reset = () => {
  db.content = { id: 'v1', type: 'VIDEO', sectionId: 's1', s3Key: 'courses/videos/old.mp4', duration: 1800 };
  db.updates = [];
  db.courseUpdates = [];
  db.deleted = [];
};
const prisma = {
  content: {
    findUnique: async ({ where }) => (where.id === db.content.id ? { ...db.content } : null),
    update: async ({ data }) => { db.updates.push(data); Object.assign(db.content, data); return { ...db.content }; },
    findMany: async () => [{ duration: db.content.duration }],
  },
  section: { findUnique: async () => ({ courseId: 'c1' }) },
  course: { update: async ({ data }) => { db.courseUpdates.push(data); return data; } },
};
installMockModule(require.resolve('../src/config/database'), prisma);
installMockModule(require.resolve('../src/config/aws'), {
  completeMultipartUpload: async (key) => ({ s3Key: key, cloudFrontUrl: `https://cdn.example/${key}` }),
  deleteFromS3: async (key) => { db.deleted.push(key); },
  isAwsConfigured: () => true,
  getPresignedDownloadUrl: async () => 'https://signed.example',
  generateS3Key: (folder, name) => `${folder}/${name}`,
  getCloudFrontUrl: (key) => `https://cdn.example/${key}`,
  getPresignedUploadUrl: async () => 'https://upload.example',
  createMultipartUpload: async () => 'upload-1',
  getUploadPartUrl: async () => 'https://part.example',
  abortMultipartUpload: async () => {},
  uploadToS3: async (buffer, key) => ({ s3Key: key, cloudFrontUrl: `https://cdn.example/${key}` }),
});

const { completeContentMultipart } = require('../src/controllers/contentController');

const complete = async (duration) => {
  const res = response();
  await completeContentMultipart({
    params: { id: 'v1' },
    body: { uploadId: 'upload-1', key: db.content.type === 'VIDEO' ? 'courses/videos/new.mp4' : 'courses/documents/new.pdf', parts: [{ ETag: '"a"', PartNumber: 1 }], fileSize: 1000, mimeType: 'video/mp4', duration },
  }, res);
  return res;
};

describe('video duration captured at upload', () => {
  beforeEach(reset);

  it('stores the length the browser read from the file and updates the course total', async () => {
    const res = await complete(452.6);
    assert.equal(res.statusCode, 200);
    assert.equal(db.content.duration, 453);
    assert.deepEqual(db.courseUpdates.at(-1), { totalLessons: 1, totalDuration: 453 });
  });

  it('clears the previous video\'s length when the new one could not be read', async () => {
    await complete(undefined);
    assert.equal(db.content.duration, null);
    assert.deepEqual(db.deleted, ['courses/videos/old.mp4']);
  });

  it('ignores lengths that are not a sensible number of seconds', async () => {
    for (const bad of ['abc', -5, 0, 999999, 'NaN', null]) {
      reset();
      const res = await complete(bad);
      assert.equal(res.statusCode, 200, `status for ${bad}`);
      assert.equal(db.content.duration, null, `duration for ${bad}`);
    }
  });

  it('leaves documents without a duration field', async () => {
    db.content.type = 'PDF';
    await complete(120);
    assert.equal('duration' in db.updates[0], false);
  });
});
