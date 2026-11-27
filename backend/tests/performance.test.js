// Guards for the request-cost optimisations: they must save database round trips without changing behaviour.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const zlib = require('node:zlib');
const { beforeEach, describe, it } = require('node:test');
const jwt = require('jsonwebtoken');
const { installMockModule, response } = require('./helpers/mocks');

process.env.JWT_SECRET = 'perf_secret';

// ---- fake database that counts queries ----
const calls = [];
const db = {};
const reset = () => {
  calls.length = 0;
  db.user = { id: 'u1', email: 'a@example.com', firstName: 'A', lastName: 'B', role: 'STUDENT', isActive: true, avatar: null, mustChangePassword: false, passwordChangedAt: null, activeSessionId: null };
  db.content = { id: 'v1', type: 'VIDEO', duration: 600, isPublished: true, section: { courseId: 'c1', isPublished: true } };
  db.enrollment = { id: 'e1', userId: 'u1', courseId: 'c1', status: 'ACTIVE', expiresAt: null, lastAccessedAt: new Date() };
  db.progress = null;
  db.courses = [];
};
const track = (name, fn) => async (args) => { calls.push(name); return fn(args); };
const { userWriteHook } = require('../src/config/authCacheInvalidation');
const prisma = {
  $transaction: async (fn) => fn(prisma),
  user: {
    findUnique: track('user.findUnique', async ({ where }) => (where.id === db.user.id ? { ...db.user } : null)),
    update: (args) => userWriteHook({ operation: 'update', args, query: track('user.update', async ({ data }) => Object.assign(db.user, data)) }),
  },
  content: { findUnique: track('content.findUnique', async ({ where }) => (where.id === db.content.id ? db.content : null)) },
  enrollment: {
    findFirst: track('enrollment.findFirst', async () => db.enrollment),
    update: track('enrollment.update', async ({ data }) => Object.assign(db.enrollment, data)),
  },
  contentProgress: {
    findUnique: track('contentProgress.findUnique', async () => db.progress),
    upsert: track('contentProgress.upsert', async ({ update, create }) => { db.progress = db.progress ? Object.assign(db.progress, update) : { ...create }; return db.progress; }),
  },
  course: {
    findMany: track('course.findMany', async () => db.courses),
    count: track('course.count', async () => db.courses.length),
  },
  siteSettings: { findMany: async () => [] },
  auditLog: { create: async () => ({}) },
};
installMockModule(require.resolve('../src/config/database'), prisma);

const cache = require('../src/config/cache');
const { authenticate } = require('../src/middleware/auth');
const { updateProgress } = require('../src/controllers/contentController');

const token = jwt.sign({ userId: 'u1', role: 'STUDENT' }, process.env.JWT_SECRET);
const runAuth = async () => {
  const res = response();
  let passed = false;
  await authenticate({ headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/courses' }, res, () => { passed = true; });
  return { res, passed };
};
const saveProgress = async (body) => {
  const res = response();
  await updateProgress({ params: { id: 'v1' }, body, user: { id: 'u1', role: 'STUDENT' } }, res);
  return res;
};

describe('auth sign-in state cache', () => {
  beforeEach(async () => { reset(); await cache.delPrefix(cache.AUTH_USER_PREFIX); });

  it('looks the user up once for back-to-back requests', async () => {
    assert.equal((await runAuth()).passed, true);
    assert.equal((await runAuth()).passed, true);
    assert.equal(calls.filter((c) => c === 'user.findUnique').length, 1);
  });

  it('applies a deactivation on the very next request', async () => {
    assert.equal((await runAuth()).passed, true);
    await prisma.user.update({ where: { id: 'u1' }, data: { isActive: false } });
    const after = await runAuth();
    assert.equal(after.passed, false);
    assert.equal(after.res.statusCode, 403);
  });

  it('ends a replaced learner session on the very next request', async () => {
    const sidToken = jwt.sign({ userId: 'u1', role: 'STUDENT', sid: 'old' }, process.env.JWT_SECRET);
    const run = async () => { const res = response(); let ok = false; await authenticate({ headers: { authorization: `Bearer ${sidToken}` }, originalUrl: '/api/x' }, res, () => { ok = true; }); return { ok, res }; };
    await prisma.user.update({ where: { id: 'u1' }, data: { activeSessionId: 'old' } });
    assert.equal((await run()).ok, true);
    await prisma.user.update({ where: { id: 'u1' }, data: { activeSessionId: 'new' } }); // signed in elsewhere
    const after = await run();
    assert.equal(after.ok, false);
    assert.equal(after.res.body.code, 'SESSION_REPLACED');
  });

  it('keeps the password-change cut-off working with cached dates', async () => {
    const old = jwt.sign({ userId: 'u1', role: 'STUDENT', iat: Math.floor(Date.now() / 1000) - 120 }, process.env.JWT_SECRET);
    await prisma.user.update({ where: { id: 'u1' }, data: { passwordChangedAt: new Date() } });
    for (let i = 0; i < 2; i++) { // second pass is served from the cache
      const res = response();
      let ok = false;
      await authenticate({ headers: { authorization: `Bearer ${old}` }, originalUrl: '/api/x' }, res, () => { ok = true; });
      assert.equal(ok, false);
      assert.equal(res.body.code, 'SESSION_EXPIRED');
    }
  });

  it('clears every cached user after a bulk write', async () => {
    await cache.set(`${cache.AUTH_USER_PREFIX}u2`, { id: 'u2' }, 60);
    await userWriteHook({ operation: 'updateMany', args: { where: { schoolId: 's1' } }, query: async () => ({ count: 3 }) });
    assert.equal(await cache.get(`${cache.AUTH_USER_PREFIX}u2`), undefined);
  });

  it('registers the hook on the user model of the real client', () => {
    let config;
    const { withAuthCacheInvalidation } = require('../src/config/authCacheInvalidation');
    withAuthCacheInvalidation({ $extends: (c) => { config = c; } });
    assert.equal(typeof config.query.user.$allOperations, 'function');
  });
});

describe('progress heartbeat cost', () => {
  beforeEach(async () => { reset(); await cache.delPrefix('courses:'); });

  it('saves a heartbeat without re-reading the lesson or rewriting a fresh last-access time', async () => {
    await saveProgress({ watchedSeconds: 30, lastPosition: 30 });
    calls.length = 0;
    const res = await saveProgress({ watchedSeconds: 60, lastPosition: 60 });
    assert.equal(res.statusCode, 200);
    assert.equal(db.progress.watchedSeconds, 60);
    assert.deepEqual(calls.sort(), ['contentProgress.findUnique', 'contentProgress.upsert', 'enrollment.findFirst']);
  });

  it('still refreshes last access once it is a few minutes old', async () => {
    db.enrollment.lastAccessedAt = new Date(Date.now() - 10 * 60 * 1000);
    await saveProgress({ watchedSeconds: 30 });
    assert.ok(calls.includes('enrollment.update'));
    assert.ok(Date.now() - db.enrollment.lastAccessedAt.getTime() < 5000);
  });

  it('sees an unpublished lesson once the admin change clears the catalog cache', async () => {
    assert.equal((await saveProgress({ watchedSeconds: 30 })).statusCode, 200);
    db.content = { ...db.content, isPublished: false };
    await cache.delPrefix('courses:'); // what the course router does after a successful admin write
    assert.equal((await saveProgress({ watchedSeconds: 40 })).statusCode, 404);
  });
});

describe('signed media URLs', () => {
  const aws = require('../src/config/aws');

  it('produces a CloudFront signature that verifies with the public key', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
    const url = 'https://d123.cloudfront.net/courses/videos/a b.mp4';
    const expiresAt = Date.now() + 3600 * 1000;
    const signed = new URL(aws.signCloudFrontUrl(url, expiresAt, { keyPairId: 'K1', privateKey: pem }));
    assert.equal(signed.searchParams.get('Key-Pair-Id'), 'K1');
    const expires = Number(signed.searchParams.get('Expires'));
    assert.equal(expires, Math.floor(expiresAt / 1000));
    const sig = Buffer.from(signed.searchParams.get('Signature').replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/'), 'base64');
    const policy = JSON.stringify({ Statement: [{ Resource: url, Condition: { DateLessThan: { 'AWS:EpochTime': expires } } }] });
    assert.equal(crypto.createVerify('RSA-SHA1').update(policy).verify(publicKey, sig), true);
  });

  it('gives the same URL to repeated requests in the same window, valid for at least the asked time', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'secretexample';
    process.env.AWS_S3_BUCKET = 'bucket-example';
    const a = await aws.getPresignedDownloadUrl('courses/videos/x.mp4', 3600);
    const b = await aws.getPresignedDownloadUrl('courses/videos/x.mp4', 3600);
    assert.equal(a, b);
    const u = new URL(a);
    const signedAt = u.searchParams.get('X-Amz-Date'); // e.g. 20261127T050000Z
    const start = Date.parse(`${signedAt.slice(0, 4)}-${signedAt.slice(4, 6)}-${signedAt.slice(6, 8)}T${signedAt.slice(9, 11)}:${signedAt.slice(11, 13)}:${signedAt.slice(13, 15)}Z`);
    const validUntil = start + Number(u.searchParams.get('X-Amz-Expires')) * 1000;
    assert.ok(validUntil - Date.now() >= 3600 * 1000 - 5000, 'URL must stay valid for the requested hour');
    assert.ok(Number(u.searchParams.get('X-Amz-Expires')) <= 3 * 3600, 'URL lifetime stays bounded');
  });
});

describe('API response compression', () => {
  it('gzips JSON responses for clients that accept it', async () => {
    reset();
    db.courses = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, title: `Course ${i} `.repeat(10), slug: `c${i}`, category: { id: 'k', name: 'K', slug: 'k' }, _count: { enrollments: 0, sections: 0 } }));
    const { createApp, buildLimiters } = require('../server');
    const server = createApp(buildLimiters(null)).listen(0);
    try {
      const { port } = server.address();
      const { headers, body } = await new Promise((resolve, reject) => {
        http.get({ port, path: '/api/courses', agent: false, headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });
      assert.equal(headers['content-encoding'], 'gzip');
      const json = JSON.parse(zlib.gunzipSync(body).toString());
      assert.equal(json.success, true);
      assert.equal(json.data.courses.length, 12);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
