/**
 * ISFT accredited assessment against a real PostgreSQL database and the real controllers.
 *
 * Opt-in: set LMS_TEST_DATABASE_URL to a MIGRATED, DISPOSABLE local database (refused unless localhost).
 * Without it the file is skipped, so normal `npm test` runs are unaffected.
 * S3 and notifications are faked; everything else (Prisma, rules, controllers) is real.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const DB = process.env.LMS_TEST_DATABASE_URL;
const skip = !DB ? 'set LMS_TEST_DATABASE_URL to run the ISFT database tests' : false;
if (DB && !['127.0.0.1', 'localhost', '::1'].includes(new URL(DB).hostname)) throw new Error('Refusing to run against a non-local database');

const { installMockModule, response } = require('./helpers/mocks');
const src = (p) => path.resolve(__dirname, '../src', p);

describe('ISFT accredited assessment (real database)', { skip }, () => {
  let prisma, quizzes, content, assignments, courses;
  const stored = new Map();
  const notices = [];
  const ids = {};
  const runId = crypto.randomUUID().slice(0, 8);

  const req = (user, { params = {}, body = {}, query = {}, file } = {}) => ({
    user, params, body, query, file, ip: '203.0.113.7', headers: { 'user-agent': 'node-test-agent' },
  });
  const call = async (handler, r) => { const res = response(); await handler(r, res); return res; };

  before(async () => {
    process.env.DATABASE_URL = DB;
    process.env.NODE_ENV = 'test';
    installMockModule(src('config/aws.js'), {
      isAwsConfigured: () => true,
      uploadToS3: async (buffer, key) => { stored.set(key, buffer); return { s3Key: key }; },
      deleteFromS3: async (key) => { stored.delete(key); },
      getPresignedDownloadUrl: async (key) => `https://signed.example/${key}`,
      getCloudFrontUrl: (k) => k, generateS3Key: (f, n) => `${f}/${n}`,
      createMultipartUpload: async () => ({}), getUploadPartUrl: async () => '', abortMultipartUpload: async () => {},
      getObjectSize: async () => 0, completeMultipartUpload: async () => {},
    });
    const notify = {
      notifyUsers: async (userIds, n) => { userIds.forEach((u) => notices.push({ userId: u, ...n })); return { notified: userIds.length, emailed: 0 }; },
      notifyUser: async (userId, n) => { notices.push({ userId, ...n }); return { notified: 1, emailed: 0 }; },
      notifyEnrollment: async () => {}, recipientsFor: () => [],
    };
    installMockModule(src('services/notify.js'), notify);
    prisma = require(src('config/database.js'));
    quizzes = require(src('controllers/assessmentController.js'));
    content = require(src('controllers/contentController.js'));
    assignments = require(src('controllers/assignmentController.js'));
    courses = require(src('controllers/courseController.js'));

    const mkUser = (role, n) => prisma.user.create({
      data: { email: `${n}-${runId}@test.local`, password: 'x', firstName: n, lastName: 'Tester', role },
    });
    ids.admin = await mkUser('ADMIN', 'admin');
    ids.learner = await mkUser('STUDENT', 'learner');
    ids.other = await mkUser('STUDENT', 'other');
    ids.category = await prisma.category.create({ data: { name: `ISFT ${runId}`, slug: `isft-cat-${runId}` } });
    ids.course = await prisma.course.create({
      data: { title: `ISFT L2 ${runId}`, slug: `isft-${runId}`, description: 'x', status: 'PUBLISHED', price: 0, categoryId: ids.category.id },
    });
    ids.section = await prisma.section.create({ data: { title: 'Unit 1', courseId: ids.course.id, isPublished: true } });
    for (const u of [ids.learner, ids.other]) {
      await prisma.enrollment.create({ data: { userId: u.id, courseId: ids.course.id, status: 'ACTIVE' } });
    }
  });

  after(async () => {
    if (prisma) {
      if (ids.course) await prisma.course.delete({ where: { id: ids.course.id } }).catch(() => {});
      if (ids.category) await prisma.category.delete({ where: { id: ids.category.id } }).catch(() => {});
      await prisma.assessment.deleteMany({ where: { title: { contains: runId } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { email: { contains: runId } } }).catch(() => {});
      await prisma.$disconnect();
    }
  });

  const admin = () => ({ id: ids.admin.id, role: 'ADMIN' });
  const learner = () => ({ id: ids.learner.id, role: 'STUDENT' });
  const other = () => ({ id: ids.other.id, role: 'STUDENT' });

  // A quiz with a tagged bank, attached to a lesson of the course
  const makeQuiz = async (name, settings, bank = 12, tags = ['AC 1.1', 'AC 1.2', 'AC 2.1', 'AC 2.2']) => {
    const quiz = await prisma.assessment.create({
      data: { title: `${name} ${runId}`, type: 'QUIZ', isPublished: true, passingScore: 75, maxAttempts: 5, ...settings },
    });
    await prisma.question.createMany({
      data: Array.from({ length: bank }, (_, i) => ({
        assessmentId: quiz.id, text: `${name} question ${i + 1}?`, type: 'MCQ', options: ['right', 'wrong', 'other'],
        correctAnswer: '0', points: 1, order: i, tag: tags.length ? tags[i % tags.length] : null,
      })),
    });
    const lesson = await prisma.content.create({ data: { title: name, type: 'QUIZ', sectionId: ids.section.id, assessmentId: quiz.id, isPublished: true, order: 0 } });
    return { quiz, lesson };
  };
  const start = (user, q, body = {}) => call(quizzes.startAttempt, req(user, { params: { id: q.quiz.id }, body: { contentId: q.lesson.id, ...body } }));
  const submit = (user, attemptId, answers, extra = {}) => call(quizzes.submitAttempt, req(user, { params: { attemptId }, body: { answers, ...extra } }));
  const allRight = (questions) => Object.fromEntries(questions.map((q) => [q.id, 0]));
  const backdate = (attemptId, hours) => prisma.assessmentAttempt.update({
    where: { id: attemptId }, data: { completedAt: new Date(Date.now() - hours * 3600e3), startedAt: new Date(Date.now() - hours * 3600e3 - 60e3) },
  });

  it('random draw: N questions, every tag represented, stable on refresh, marked on the drawn set', async () => {
    const q = await makeQuiz('Draw', { questionsPerAttempt: 4, spreadAcrossTags: true, shuffleQuestions: true, shuffleOptions: true });
    const first = await start(learner(), q);
    assert.equal(first.statusCode, 200, JSON.stringify(first.body));
    const paper = first.body.data.questions;
    assert.equal(paper.length, 4);
    const tagOf = Object.fromEntries((await prisma.question.findMany({ where: { assessmentId: q.quiz.id } })).map((x) => [x.id, x.tag]));
    assert.equal(new Set(paper.map((p) => tagOf[p.id])).size, 4, 'one question per tag');

    // Refresh / resume: same attempt, same questions, same option order
    const again = await start(learner(), q);
    assert.equal(again.body.data.attemptId, first.body.data.attemptId);
    assert.deepEqual(again.body.data.questions, paper);

    // An answer to a question that is not on this paper is ignored
    const offPaper = Object.keys(tagOf).find((id) => !paper.some((p) => p.id === id));
    const answers = allRight(paper.slice(0, 3));
    answers[paper[3].id] = 1; // wrong
    answers[offPaper] = 0;
    const done = await submit(learner(), first.body.data.attemptId, answers);
    assert.equal(done.statusCode, 200);
    assert.equal(done.body.data.score, 75, 'correct ÷ questions drawn = 3/4');
    assert.equal(done.body.data.totalPoints, 4);
    assert.equal(done.body.data.isPassed, true);
    const row = await prisma.assessmentAttempt.findUnique({ where: { id: first.body.data.attemptId } });
    assert.equal(row.answers.length, 4);
    assert.ok(!row.answers.some((g) => g.questionId === offPaper));
    assert.equal(row.ipAddress, '203.0.113.7');
    assert.equal(row.submitIp, '203.0.113.7');
    assert.equal(row.userAgent, 'node-test-agent');
  });

  it('random draw: no repeats across attempts until the bank runs out', async () => {
    const q = await makeQuiz('NoRepeat', { questionsPerAttempt: 4, spreadAcrossTags: true });
    const seen = new Set();
    for (let n = 0; n < 3; n++) {
      const s = await start(other(), q);
      for (const p of s.body.data.questions) { assert.ok(!seen.has(p.id), `attempt ${n + 1} repeated a question`); seen.add(p.id); }
      await submit(other(), s.body.data.attemptId, {});
    }
    assert.equal(seen.size, 12);
    const fourth = await start(other(), q);
    assert.equal(fourth.body.data.questions.length, 4, 'bank exhausted: reuses seen questions');
  });

  it('declaration required before starting, stored with a timestamp', async () => {
    const q = await makeQuiz('Declare', { requireDeclaration: true, declarationText: 'My own work.' });
    const info = await call(quizzes.getAssessment, req(learner(), { params: { id: q.quiz.id }, query: { contentId: q.lesson.id } }));
    assert.equal(info.body.data.requireDeclaration, true);
    assert.equal(info.body.data.declarationText, 'My own work.');
    const refused = await start(learner(), q);
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.body.code, 'DECLARATION_REQUIRED');
    const ok = await start(learner(), q, { declarationAccepted: true });
    assert.equal(ok.statusCode, 200);
    const row = await prisma.assessmentAttempt.findUnique({ where: { id: ok.body.data.attemptId } });
    assert.ok(row.declarationAcceptedAt instanceof Date);
  });

  it('minimum hours between attempts is enforced on the server', async () => {
    const q = await makeQuiz('Gap', { minHoursBetweenAttempts: 24 });
    const a = await start(learner(), q);
    await submit(learner(), a.body.data.attemptId, {});
    const blocked = await start(learner(), q);
    assert.equal(blocked.statusCode, 400);
    assert.equal(blocked.body.code, 'GAP');
    assert.ok(blocked.body.nextAvailableAt);
    await backdate(a.body.data.attemptId, 25);
    assert.equal((await start(learner(), q)).statusCode, 200);
  });

  it('cooldown after the final failed attempt, then attempts again', async () => {
    const q = await makeQuiz('Cooldown', { maxAttempts: 1, cooldownDaysAfterFinalFail: 7 });
    const a = await start(learner(), q);
    await submit(learner(), a.body.data.attemptId, {}); // fails
    const blocked = await start(learner(), q);
    assert.equal(blocked.body.code, 'COOLDOWN');
    await backdate(a.body.data.attemptId, 8 * 24);
    const info = await call(quizzes.getAssessment, req(learner(), { params: { id: q.quiz.id }, query: { contentId: q.lesson.id } }));
    assert.equal(info.body.data.canStart, true);
    assert.equal(info.body.data.attemptsLeft, 1);
    assert.equal((await start(learner(), q)).statusCode, 200);
  });

  it('results hidden when "show correct answers" is off: score and result only', async () => {
    const q = await makeQuiz('Hidden', { showResultsAfter: false }, 4);
    const a = await start(learner(), q);
    const r = await submit(learner(), a.body.data.attemptId, allRight(a.body.data.questions));
    assert.equal(r.body.data.review, null);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes('Hidden question'), 'no question text');
    assert.ok(!text.includes('"right"'), 'no options / answers');
    assert.equal(r.body.data.score, 100);
    assert.equal(r.body.data.isPassed, true);
  });

  it('one question at a time: only the current question, no going back', async () => {
    const q = await makeQuiz('Sequential', { oneQuestionAtATime: true }, 3, []);
    const s = await start(learner(), q);
    assert.equal(s.body.data.sequential, true);
    assert.equal(s.body.data.questions.length, 1);
    assert.equal(s.body.data.totalQuestions, 3);
    const q1 = s.body.data.questions[0].id;
    const ans = await call(quizzes.answerQuestion, req(learner(), { params: { attemptId: s.body.data.attemptId }, body: { questionId: q1, answer: 0 } }));
    assert.equal(ans.statusCode, 200);
    assert.equal(ans.body.data.currentIndex, 1);
    assert.notEqual(ans.body.data.questions[0].id, q1);
    // Going back to question 1 is refused
    const back = await call(quizzes.answerQuestion, req(learner(), { params: { attemptId: s.body.data.attemptId }, body: { questionId: q1, answer: 1 } }));
    assert.equal(back.statusCode, 409);
    // Autosave cannot rewrite answers either
    await call(quizzes.saveProgress, req(learner(), { params: { attemptId: s.body.data.attemptId }, body: { answers: { [q1]: 2 } } }));
    const row = await prisma.assessmentAttempt.findUnique({ where: { id: s.body.data.attemptId } });
    assert.equal(row.answers[q1], 0);
    assert.ok(Number.isInteger(row.questionTimes[q1]));
    // Refresh shows the current (second) question, not the first
    const resumed = await start(learner(), q);
    assert.equal(resumed.body.data.currentIndex, 1);
  });

  it('per-question time is recorded and shown in Student Results', async () => {
    const q = await makeQuiz('Timing', {}, 2, []);
    const s = await start(learner(), q);
    const [x, y] = s.body.data.questions;
    await submit(learner(), s.body.data.attemptId, allRight([x, y]), { questionTimes: { [x.id]: 0, [y.id]: 99999 } });
    const list = await call(quizzes.listQuizAttempts, req(admin(), { params: { id: q.quiz.id } }));
    const a = list.body.data[0];
    assert.ok(a.startedAt && a.completedAt);
    assert.equal(a.ipAddress, '203.0.113.7');
    assert.equal(a.userAgent, 'node-test-agent');
    assert.ok(a.questionTimes[y.id] <= 5, 'clamped to how long the attempt lasted');
  });

  it('an existing-style quiz (no new settings) behaves exactly as before', async () => {
    // Same shape as "Financial Acumen - Final Test": defaults, one attempt, points-weighted questions, results shown
    const quiz = await prisma.assessment.create({ data: { title: `Financial Acumen - Final Test ${runId}`, type: 'QUIZ', isPublished: true, passingScore: 60, maxAttempts: 1 } });
    await prisma.question.createMany({
      data: [1, 2, 3, 4, 5].map((n, i) => ({ assessmentId: quiz.id, text: `FA ${n}`, type: 'MCQ', options: ['a', 'b'], correctAnswer: '0', points: n === 5 ? 3 : 1, order: i })),
    });
    const lesson = await prisma.content.create({ data: { title: 'Final test', type: 'QUIZ', sectionId: ids.section.id, assessmentId: quiz.id, isPublished: true } });
    const q = { quiz, lesson };
    const info = await call(quizzes.getAssessment, req(learner(), { params: { id: quiz.id }, query: { contentId: lesson.id } }));
    assert.equal(info.body.data.questionCount, 5);
    assert.equal(info.body.data.totalPoints, 7);
    assert.equal(info.body.data.requireDeclaration, false);
    assert.equal(info.body.data.canStart, true);
    const s = await start(learner(), q); // no declaration needed
    assert.deepEqual(s.body.data.questions.map((x) => x.text), ['FA 1', 'FA 2', 'FA 3', 'FA 4', 'FA 5'], 'all questions, bank order');
    assert.equal(s.body.data.sequential, false);
    const byText = Object.fromEntries(s.body.data.questions.map((x) => [x.text, x.id]));
    // right on 1,2 and the 3-point question 5 → 5 / 7 points
    const r = await submit(learner(), s.body.data.attemptId, { [byText['FA 1']]: 0, [byText['FA 2']]: 0, [byText['FA 3']]: 1, [byText['FA 5']]: 0 });
    assert.equal(r.body.data.earnedPoints, 5);
    assert.equal(r.body.data.totalPoints, 7);
    assert.equal(Math.round(r.body.data.score * 100) / 100, 71.43);
    assert.equal(r.body.data.isPassed, true);
    assert.equal(r.body.data.review.length, 5, 'review shown as before');
    const row = await prisma.assessmentAttempt.findUnique({ where: { id: s.body.data.attemptId } });
    assert.equal(row.isDrawn, false);
    const again = await start(learner(), q);
    assert.equal(again.statusCode, 400);
    assert.equal(again.body.message, 'You have used all allowed attempts.');
  });

  describe('prerequisites and assignments', () => {
    let unitQuiz, asg, pdf;

    before(async () => {
      unitQuiz = await makeQuiz('Unit quiz', { passingScore: 50 }, 2, []);
      const created = await call(content.createContent, req(admin(), { params: { sectionId: ids.section.id }, body: { title: 'Assignment 1', type: 'ASSIGNMENT' } }));
      assert.equal(created.statusCode, 201);
      asg = created.body.data;
      pdf = await prisma.content.create({ data: { title: 'Locked notes', type: 'PDF', sectionId: ids.section.id, isPublished: true, s3Key: 'docs/x.pdf' } });
      for (const id of [asg.id, pdf.id]) {
        const r = await call(content.updateContent, req(admin(), { params: { id }, body: { unlockAfterQuizContentIds: [unitQuiz.lesson.id] } }));
        assert.equal(r.statusCode, 200, JSON.stringify(r.body));
      }
      // Prerequisites must be quiz lessons of the same course
      const bad = await call(content.updateContent, req(admin(), { params: { id: pdf.id }, body: { unlockAfterQuizContentIds: [asg.id] } }));
      assert.equal(bad.statusCode, 400);
      for (const n of [1, 2, 3]) {
        const b = await call(assignments.adminAddBrief, req(admin(), { params: { id: asg.id }, body: { label: `Version ${n}` }, file: { originalname: `brief-${n}.pdf`, size: 10, buffer: Buffer.from('%PDF') } }));
        assert.equal(b.statusCode, 201);
        assert.equal(b.body.data.versionNo, n);
      }
    });

    it('defaults of a new assignment', async () => {
      const r = await call(assignments.adminGetAssignment, req(admin(), { params: { id: asg.id } }));
      const d = r.body.data;
      assert.deepEqual(d.allowedTypes, ['pdf', 'docx']);
      assert.equal(d.maxSizeMb, 20);
      assert.equal(d.windowDays, 14);
      assert.equal(d.taskCount, 12);
      assert.equal(d.maxMarksPerTask, 5);
      assert.equal(d.minMarksPerTask, 3);
      assert.equal(d.autoAssignVersion, true);
      assert.deepEqual(d.gradeBands, [{ grade: 'Distinction', min: 51 }, { grade: 'Merit', min: 45 }, { grade: 'Pass', min: 42 }]);
    });

    it('locked until the quiz is passed (course page, lesson, assignment)', async () => {
      const page = await call(courses.getCourseBySlug, req(learner(), { params: { slug: ids.course.slug } }));
      const lessons = page.body.data.sections.flatMap((s) => s.contents);
      const locked = lessons.find((c) => c.id === asg.id);
      assert.equal(locked.isLocked, true);
      assert.equal(locked.lockReason, 'Pass "Unit quiz" to unlock');
      assert.equal(lessons.find((c) => c.id === unitQuiz.lesson.id).isLocked, false);

      const lesson = await call(content.getContentForStudent, req(learner(), { params: { id: pdf.id } }));
      assert.equal(lesson.statusCode, 403);
      assert.equal(lesson.body.locked, true);
      const a = await call(assignments.learnerGetAssignment, req(learner(), { params: { contentId: asg.id } }));
      assert.equal(a.statusCode, 403);
      const up = await call(assignments.learnerSubmit, req(learner(), { params: { contentId: asg.id }, body: { declarationAccepted: 'true' }, file: { originalname: 'w.pdf', size: 10, buffer: Buffer.from('x') } }));
      assert.equal(up.statusCode, 403);
      // Admin preview is never locked
      assert.equal((await call(content.getContentForStudent, req(admin(), { params: { id: pdf.id } }))).statusCode, 200);

      const s = await start(learner(), unitQuiz);
      await submit(learner(), s.body.data.attemptId, allRight(s.body.data.questions));
      assert.equal((await call(content.getContentForStudent, req(learner(), { params: { id: pdf.id } }))).statusCode, 200);
      const page2 = await call(courses.getCourseBySlug, req(learner(), { params: { slug: ids.course.slug } }));
      assert.equal(page2.body.data.sections.flatMap((x) => x.contents).find((c) => c.id === asg.id).isLocked, false);
    });

    it('window starts when it unlocked; version 1 allocated; upload rules', async () => {
      const pass = await prisma.assessmentAttempt.findFirst({ where: { userId: ids.learner.id, assessmentId: unitQuiz.quiz.id, isPassed: true } });
      const a = await call(assignments.learnerGetAssignment, req(learner(), { params: { contentId: asg.id } }));
      assert.equal(a.statusCode, 200);
      const d = a.body.data;
      assert.equal(new Date(d.window.opensAt).getTime(), pass.completedAt.getTime(), 'window opens at the unlock');
      assert.equal(new Date(d.window.deadline).getTime(), pass.completedAt.getTime() + 14 * 86400e3);
      assert.equal(d.brief.versionNo, 1);
      assert.equal(d.canSubmit, true);

      const brief = await call(assignments.learnerBriefFile, req(learner(), { params: { contentId: asg.id } }));
      assert.match(brief.body.data.url, /assignments\/briefs/);

      const send = (body, file) => call(assignments.learnerSubmit, req(learner(), { params: { contentId: asg.id }, body, file }));
      assert.equal((await send({}, { originalname: 'w.pdf', size: 10, buffer: Buffer.from('x') })).body.code, 'DECLARATION_REQUIRED');
      assert.equal((await send({ declarationAccepted: 'true' }, { originalname: 'w.exe', size: 10, buffer: Buffer.from('x') })).body.code, 'INVALID_FILE');
      assert.equal((await send({ declarationAccepted: 'true' }, { originalname: 'w.pdf', size: 21 * 1024 * 1024, buffer: Buffer.from('x') })).body.code, 'INVALID_FILE');
      const ok = await send({ declarationAccepted: 'true' }, { originalname: 'my-work.docx', size: 1000, buffer: Buffer.from('docx') });
      assert.equal(ok.statusCode, 201, JSON.stringify(ok.body));
      assert.equal(ok.body.data.versionNo, 1);
      assert.equal(ok.body.data.isLate, false);
      const row = await prisma.assignmentSubmission.findUnique({ where: { id: ok.body.data.id } });
      assert.equal(row.ipAddress, '203.0.113.7');
      assert.ok(row.declarationAcceptedAt);
      assert.ok(stored.has(row.s3Key));
      // One file per attempt: waiting for marking
      assert.equal((await send({ declarationAccepted: 'true' }, { originalname: 'again.pdf', size: 10, buffer: Buffer.from('x') })).body.code, 'AWAITING_MARKING');
    });

    it('marking: draft hidden from learner; any task below 3 is Not yet met; release notifies', async () => {
      const list = await call(assignments.adminListSubmissions, req(admin(), { params: { id: asg.id } }));
      const sub = list.body.data.submissions[0];
      assert.match(sub.learnerRef, /^L-[0-9A-F]{8}$/);
      assert.equal(sub.status, 'SUBMITTED');
      assert.equal(sub.versionNo, 1);

      const marks = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 2]; // 57 total, one task at 2
      const bad = await call(assignments.adminMarkSubmission, req(admin(), { params: { id: sub.id }, body: { marks: [5, 5] } }));
      assert.equal(bad.statusCode, 400);
      const draft = await call(assignments.adminMarkSubmission, req(admin(), { params: { id: sub.id }, body: { marks, feedback: 'Task 12 needs work.' } }));
      assert.equal(draft.statusCode, 200);
      assert.equal(draft.body.data.grade, 'Not yet met');
      assert.equal(draft.body.data.totalMarks, 57);
      assert.equal(draft.body.data.status, 'SUBMITTED');
      const learnerView = await call(assignments.learnerGetAssignment, req(learner(), { params: { contentId: asg.id } }));
      assert.equal(learnerView.body.data.submissions[0].marks, undefined, 'draft marks are not visible');

      const before = notices.length;
      const rel = await call(assignments.adminMarkSubmission, req(admin(), { params: { id: sub.id }, body: { marks, feedback: 'Task 12 needs work.', release: true } }));
      assert.equal(rel.body.data.status, 'NOT_YET_MET');
      assert.equal(notices.length, before + 1);
      assert.equal(notices[notices.length - 1].userId, ids.learner.id);
      const again = await call(assignments.adminMarkSubmission, req(admin(), { params: { id: sub.id }, body: { marks, release: true } }));
      assert.equal(again.statusCode, 400, 'released results are final');
    });

    it('resubmission gets version 2 with a new window; deadline and one-time extension', async () => {
      const sub1 = await prisma.assignmentSubmission.findFirst({ where: { contentId: asg.id, userId: ids.learner.id, attemptNo: 1 } });
      // Released 15 days ago: the 14-day resubmission window has closed
      await prisma.assignmentSubmission.update({ where: { id: sub1.id }, data: { releasedAt: new Date(Date.now() - 15 * 86400e3) } });
      const a = await call(assignments.learnerGetAssignment, req(learner(), { params: { contentId: asg.id } }));
      assert.equal(a.body.data.attemptNo, 2);
      assert.equal(a.body.data.brief.versionNo, 2);
      assert.equal(a.body.data.canSubmit, false);
      assert.equal(a.body.data.blockedReason, 'DEADLINE_PASSED');
      assert.equal(a.body.data.submissions[0].grade, 'Not yet met');
      assert.deepEqual(a.body.data.submissions[0].marks, [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 2]);
      const file = { originalname: 'v2.pdf', size: 10, buffer: Buffer.from('x') };
      const late = await call(assignments.learnerSubmit, req(learner(), { params: { contentId: asg.id }, body: { declarationAccepted: 'true' }, file }));
      assert.equal(late.body.code, 'DEADLINE_PASSED');

      assert.equal((await call(assignments.adminGrantExtension, req(admin(), { params: { id: asg.id }, body: { userId: ids.learner.id, extraDays: 8 } }))).statusCode, 400, 'max 7 days');
      const ext = await call(assignments.adminGrantExtension, req(admin(), { params: { id: asg.id }, body: { userId: ids.learner.id, extraDays: 7 } }));
      assert.equal(ext.statusCode, 201);
      assert.equal(ext.body.data.attemptNo, 2);
      const twice = await call(assignments.adminGrantExtension, req(admin(), { params: { id: asg.id }, body: { userId: ids.learner.id, extraDays: 3 } }));
      assert.equal(twice.statusCode, 409, 'one-time only');

      const ok = await call(assignments.learnerSubmit, req(learner(), { params: { contentId: asg.id }, body: { declarationAccepted: 'true' }, file }));
      assert.equal(ok.statusCode, 201);
      assert.equal(ok.body.data.versionNo, 2);
      assert.equal(ok.body.data.isLate, true, 'inside the extension = late');
    });

    it('a passing grade completes the lesson; full history is kept', async () => {
      const sub2 = await prisma.assignmentSubmission.findFirst({ where: { contentId: asg.id, userId: ids.learner.id, attemptNo: 2 } });
      const rel = await call(assignments.adminMarkSubmission, req(admin(), { params: { id: sub2.id }, body: { marks: Array(12).fill(4), release: true } }));
      assert.equal(rel.body.data.grade, 'Merit');
      assert.equal(rel.body.data.status, 'MARKED');
      const progress = await prisma.contentProgress.findUnique({ where: { userId_contentId: { userId: ids.learner.id, contentId: asg.id } } });
      assert.equal(progress.isCompleted, true);
      const detail = await call(assignments.adminGetSubmission, req(admin(), { params: { id: sub2.id } }));
      assert.equal(detail.body.data.history.length, 2);
      const a = await call(assignments.learnerGetAssignment, req(learner(), { params: { contentId: asg.id } }));
      assert.equal(a.body.data.canSubmit, false);
      assert.equal(a.body.data.submissions.length, 2);
      // Learners cannot tick an assignment lesson complete themselves
      const tick = await call(content.updateProgress, req(other(), { params: { id: asg.id }, body: { isCompleted: true } }));
      assert.equal(tick.statusCode, 400);
    });

    it('marking scheme cannot change after marking started', async () => {
      const r = await call(assignments.adminUpdateAssignment, req(admin(), { params: { id: asg.id }, body: { taskCount: 10 } }));
      assert.equal(r.statusCode, 400);
      const ok = await call(assignments.adminUpdateAssignment, req(admin(), { params: { id: asg.id }, body: { windowDays: 21, instructions: 'Read the brief.' } }));
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.body.data.windowDays, 21);
    });
  });

  it('lesson reorder saves the new order and rejects partial lists', async () => {
    const section = await prisma.section.create({ data: { title: 'Reorder', courseId: ids.course.id, isPublished: true } });
    const made = [];
    for (const t of ['A', 'B', 'C']) made.push(await prisma.content.create({ data: { title: t, type: 'LINK', sectionId: section.id, order: made.length } }));
    const newOrder = [made[2].id, made[0].id, made[1].id];
    const r = await call(content.reorderContents, req(admin(), { params: { sectionId: section.id }, body: { ids: newOrder } }));
    assert.equal(r.statusCode, 200);
    const rows = await prisma.content.findMany({ where: { sectionId: section.id }, orderBy: { order: 'asc' } });
    assert.deepEqual(rows.map((x) => x.title), ['C', 'A', 'B']);
    const partial = await call(content.reorderContents, req(admin(), { params: { sectionId: section.id }, body: { ids: [made[0].id] } }));
    assert.equal(partial.statusCode, 400);
  });

  it('moves a lesson to another section, keeping its file and progress', async () => {
    const s1 = await prisma.section.create({ data: { title: 'Move from', courseId: ids.course.id, isPublished: true } });
    const s2 = await prisma.section.create({ data: { title: 'Move to', courseId: ids.course.id, isPublished: true } });
    const video = await prisma.content.create({ data: { title: 'Video', type: 'VIDEO', sectionId: s1.id, order: 0, s3Key: 'courses/videos/keep.mp4', duration: 90 } });
    const after = await prisma.content.create({ data: { title: 'After', type: 'LINK', sectionId: s1.id, order: 1 } });
    const x = await prisma.content.create({ data: { title: 'X', type: 'LINK', sectionId: s2.id, order: 0 } });
    const y = await prisma.content.create({ data: { title: 'Y', type: 'LINK', sectionId: s2.id, order: 1 } });
    await prisma.contentProgress.create({ data: { userId: ids.learner.id, contentId: video.id, watchedSeconds: 40 } });

    const r = await call(content.moveContent, req(admin(), { params: { id: video.id }, body: { sectionId: s2.id, index: 1 } }));
    assert.equal(r.statusCode, 200);
    const inS2 = await prisma.content.findMany({ where: { sectionId: s2.id }, orderBy: { order: 'asc' } });
    assert.deepEqual(inS2.map((c) => c.title), ['X', 'Video', 'Y']);
    assert.deepEqual(inS2.map((c) => c.order), [0, 1, 2]);
    const moved = inS2[1];
    assert.equal(moved.id, video.id);
    assert.equal(moved.s3Key, 'courses/videos/keep.mp4');
    assert.equal((await prisma.content.findUnique({ where: { id: after.id } })).order, 0, 'gap closed in the old section');
    const progress = await prisma.contentProgress.findUnique({ where: { userId_contentId: { userId: ids.learner.id, contentId: video.id } } });
    assert.equal(progress.watchedSeconds, 40);

    // Not to another course
    const otherCourse = await prisma.course.create({ data: { title: `Other ${runId}`, slug: `other-${runId}`, description: 'x', categoryId: ids.category.id } });
    const foreign = await prisma.section.create({ data: { title: 'Foreign', courseId: otherCourse.id } });
    const bad = await call(content.moveContent, req(admin(), { params: { id: video.id }, body: { sectionId: foreign.id } }));
    assert.equal(bad.statusCode, 400);
    await prisma.course.delete({ where: { id: otherCourse.id } });
    void x; void y;
  });
});
