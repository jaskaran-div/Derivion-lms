/**
 * ISFT accredited-assessment rules (pure functions, no database):
 * question draw, attempt allowance, drawn-quiz marking, assignment grading, versions, deadlines, prerequisites.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { drawQuestions, usesDraw, seenQuestionIds, attemptAllowance, gradeAnswers } = require('../src/services/quizRules');
const A = require('../src/services/assignmentRules');
const { computeLocks } = require('../src/services/prerequisites');
const { parseQuestions } = require('../src/utils/quizImport');

// 4 tags × 3 questions
const bank = ['AC 1.1', 'AC 1.2', 'AC 2.1', 'AC 2.2'].flatMap((tag, t) =>
  [0, 1, 2].map((i) => ({ id: `q${t}${i}`, tag, correctAnswer: '0', points: 1 })));

// Deterministic random for repeatable tests
const seeded = (seed) => () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

describe('random question draw', () => {
  it('draws exactly N questions, all from the bank, no duplicates', () => {
    for (let s = 1; s < 30; s++) {
      const picked = drawQuestions(bank, { count: 5, random: seeded(s) });
      assert.equal(picked.length, 5);
      assert.equal(new Set(picked.map((q) => q.id)).size, 5);
      picked.forEach((q) => assert.ok(bank.includes(q)));
    }
  });

  it('empty "questions per attempt" (or N >= bank) uses every question in bank order, as before', () => {
    assert.deepEqual(drawQuestions(bank, { count: null }), bank);
    assert.deepEqual(drawQuestions(bank, { count: 12 }), bank);
    assert.deepEqual(drawQuestions(bank, { count: 50 }), bank);
    assert.equal(usesDraw({ questionsPerAttempt: null }, 12), false);
    assert.equal(usesDraw({ questionsPerAttempt: 12 }, 12), false);
    assert.equal(usesDraw({ questionsPerAttempt: 4 }, 12), true);
  });

  it('spread across tags: every tag is represented', () => {
    for (let s = 1; s < 50; s++) {
      const picked = drawQuestions(bank, { count: 4, spreadAcrossTags: true, random: seeded(s) });
      assert.deepEqual(new Set(picked.map((q) => q.tag)).size, 4, `seed ${s}`);
    }
  });

  it('spread across tags fills evenly beyond one per tag', () => {
    const picked = drawQuestions(bank, { count: 8, spreadAcrossTags: true, random: seeded(7) });
    const perTag = {};
    picked.forEach((q) => { perTag[q.tag] = (perTag[q.tag] || 0) + 1; });
    assert.deepEqual(Object.values(perTag).sort(), [2, 2, 2, 2]);
  });

  it('prefers unseen questions across attempts; reuses seen ones only when the bank runs out', () => {
    const attempts = [];
    const seenAll = new Set();
    for (let n = 0; n < 3; n++) {
      const picked = drawQuestions(bank, { count: 4, spreadAcrossTags: true, seenIds: seenQuestionIds(attempts), random: seeded(n + 3) });
      picked.forEach((q) => { assert.ok(!seenAll.has(q.id), `attempt ${n + 1} repeated ${q.id}`); seenAll.add(q.id); });
      attempts.push({ questionOrder: picked.map((q) => ({ questionId: q.id })) });
    }
    assert.equal(seenAll.size, 12);
    // 4th attempt: everything has been seen, so it must reuse — still 4 questions, one per tag
    const fourth = drawQuestions(bank, { count: 4, spreadAcrossTags: true, seenIds: seenQuestionIds(attempts), random: seeded(99) });
    assert.equal(fourth.length, 4);
    assert.equal(new Set(fourth.map((q) => q.tag)).size, 4);
  });

  it('without tag spread also prefers unseen', () => {
    const seen = bank.slice(0, 8).map((q) => q.id);
    const picked = drawQuestions(bank, { count: 6, seenIds: seen, random: seeded(5) });
    const unseenPicked = picked.filter((q) => !seen.includes(q.id));
    assert.equal(unseenPicked.length, 4, 'all 4 unseen questions are used before any seen one');
  });
});

describe('marking', () => {
  const qs = [
    { id: 'a', correctAnswer: '0', points: 1 },
    { id: 'b', correctAnswer: '1', points: 3 },
    { id: 'c', correctAnswer: '2', points: 1 },
  ];
  it('original quizzes: points-based over the whole bank (unchanged)', () => {
    const r = gradeAnswers(qs, null, { a: 0, b: 1, c: 0 });
    assert.equal(r.totalPoints, 5);
    assert.equal(r.earnedPoints, 4);
    assert.equal(r.score, 80);
    assert.equal(r.graded.length, 3);
  });
  it('drawn quizzes: correct ÷ questions drawn, over exactly the drawn set', () => {
    const r = gradeAnswers(qs, [{ questionId: 'b' }, { questionId: 'c' }], { a: 0, b: 1, c: 0 }, { drawn: true });
    assert.equal(r.totalPoints, 2);
    assert.equal(r.earnedPoints, 1);
    assert.equal(r.score, 50);
    assert.deepEqual(r.graded.map((g) => g.questionId), ['b', 'c']);
  });
});

describe('attempt rules', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const hoursAgo = (h) => new Date(now.getTime() - h * 3600e3);
  const sub = (h, passed = false) => ({ status: 'SUBMITTED', isPassed: passed, startedAt: hoursAgo(h + 0.5), completedAt: hoursAgo(h) });

  it('defaults behave as before: max attempts counts every attempt', () => {
    const quiz = { maxAttempts: 2 };
    assert.equal(attemptAllowance(quiz, [], now).allowed, true);
    assert.equal(attemptAllowance(quiz, [sub(1)], now).attemptsLeft, 1);
    const r = attemptAllowance(quiz, [sub(2), sub(1)], now);
    assert.equal(r.allowed, false);
    assert.equal(r.code, 'NO_ATTEMPTS');
    assert.equal(r.message, 'You have used all allowed attempts.');
  });

  it('an in-progress attempt can always be resumed', () => {
    const r = attemptAllowance({ maxAttempts: 1, minHoursBetweenAttempts: 24 }, [{ status: 'IN_PROGRESS', startedAt: hoursAgo(0.1) }], now);
    assert.equal(r.allowed, true);
  });

  it('minimum hours between attempts', () => {
    const quiz = { maxAttempts: 3, minHoursBetweenAttempts: 24 };
    const blocked = attemptAllowance(quiz, [sub(10)], now);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'GAP');
    assert.equal(blocked.nextAvailableAt.getTime(), hoursAgo(10).getTime() + 24 * 3600e3);
    assert.equal(attemptAllowance(quiz, [sub(25)], now).allowed, true);
  });

  it('cooldown after the final failed attempt, then a fresh set of attempts', () => {
    const quiz = { maxAttempts: 2, cooldownDaysAfterFinalFail: 7 };
    const blocked = attemptAllowance(quiz, [sub(48), sub(24)], now);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'COOLDOWN');
    assert.equal(blocked.nextAvailableAt.getTime(), hoursAgo(24).getTime() + 7 * 86400e3);
    const after = attemptAllowance(quiz, [sub(10 * 24), sub(9 * 24)], now);
    assert.equal(after.allowed, true);
    assert.equal(after.attemptsLeft, 2);
    // the new cycle counts only attempts after the cooldown
    const oneInNewCycle = attemptAllowance(quiz, [sub(20 * 24), sub(19 * 24), sub(2)], now);
    assert.equal(oneInNewCycle.attemptsLeft, 1);
  });

  it('cooldown does not apply when the last attempt passed', () => {
    const r = attemptAllowance({ maxAttempts: 1, cooldownDaysAfterFinalFail: 7 }, [sub(24, true)], now);
    assert.equal(r.code, 'NO_ATTEMPTS');
  });
});

describe('assignment grading', () => {
  const config = { taskCount: 12, maxMarksPerTask: 5, minMarksPerTask: 3 };
  const marks = (total, low = null) => {
    const m = Array(12).fill(3);
    let extra = total - 36;
    for (let i = 0; i < 12 && extra > 0; i++) { const add = Math.min(2, extra); m[i] += add; extra -= add; }
    if (low !== null) m[11] = low;
    return m;
  };
  it('default grade bands', () => {
    assert.equal(A.gradeSubmission(Array(12).fill(5), config).grade, 'Distinction');
    assert.equal(A.gradeSubmission(marks(51), config).grade, 'Distinction');
    assert.equal(A.gradeSubmission(marks(50), config).grade, 'Merit');
    assert.equal(A.gradeSubmission(marks(45), config).grade, 'Merit');
    assert.equal(A.gradeSubmission(marks(44), config).grade, 'Pass');
    assert.equal(A.gradeSubmission(marks(42), config).grade, 'Pass');
    assert.equal(A.gradeSubmission(marks(41), config).grade, 'Not yet met');
  });
  it('any task below the per-task minimum is Not yet met, whatever the total', () => {
    const m = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 2]; // 57 marks, one task at 2
    const r = A.gradeSubmission(m, config);
    assert.equal(r.total, 57);
    assert.equal(r.grade, 'Not yet met');
    assert.deepEqual(r.tasksBelowMinimum, [12]);
    assert.equal(r.passed, false);
  });
  it('rejects incomplete or out-of-range marks', () => {
    assert.ok(A.gradeSubmission([5, 5], config).error);
    assert.ok(A.gradeSubmission(Array(12).fill(6), config).error);
    assert.ok(A.gradeSubmission([...Array(11).fill(3), 2.5], config).error);
  });
  it('custom bands are honoured', () => {
    const r = A.gradeSubmission(Array(12).fill(4), { ...config, gradeBands: [{ grade: 'Pass', min: 40 }] });
    assert.equal(r.grade, 'Pass');
  });
});

describe('assignment versions and deadlines', () => {
  it('auto-assign: V1, then V2 after Not yet met, then V3, staying on the last', () => {
    assert.equal(A.allocateVersion(1, [1, 2, 3], true), 1);
    assert.equal(A.allocateVersion(2, [1, 2, 3], true), 2);
    assert.equal(A.allocateVersion(3, [1, 2, 3], true), 3);
    assert.equal(A.allocateVersion(4, [1, 2, 3], true), 3);
    assert.equal(A.allocateVersion(3, [1, 2, 3], false), 1);
  });
  it('next attempt only after a released Not yet met', () => {
    assert.deepEqual(A.nextAttempt([]).attemptNo, 1);
    assert.equal(A.nextAttempt([{ attemptNo: 1, status: 'SUBMITTED' }]).canSubmit, false);
    const r = A.nextAttempt([{ attemptNo: 1, status: 'NOT_YET_MET', releasedAt: '2026-12-01T00:00:00Z' }]);
    assert.equal(r.canSubmit, true);
    assert.equal(r.attemptNo, 2);
    assert.equal(A.nextAttempt([{ attemptNo: 1, status: 'MARKED', releasedAt: '2026-12-01T00:00:00Z' }]).canSubmit, false);
  });
  it('window, deadline, extension and lateness', () => {
    const w = A.submissionWindow({ opensAt: '2026-12-01T00:00:00Z', windowDays: 14, extensionDays: 7 });
    assert.equal(w.deadline.toISOString(), '2026-12-15T00:00:00.000Z');
    assert.equal(w.finalDeadline.toISOString(), '2026-12-22T00:00:00.000Z');
    assert.deepEqual(A.submissionTiming(w, new Date('2026-12-10T00:00:00Z')), { allowed: true, late: false });
    assert.deepEqual(A.submissionTiming(w, new Date('2026-12-18T00:00:00Z')), { allowed: true, late: true });
    assert.equal(A.submissionTiming(w, new Date('2026-12-23T00:00:00Z')).allowed, false);
    const noExt = A.submissionWindow({ opensAt: '2026-12-01T00:00:00Z', windowDays: 14 });
    assert.equal(A.submissionTiming(noExt, new Date('2026-12-16T00:00:00Z')).allowed, false);
  });
  it('file checks: type and size', () => {
    const cfg = { allowedTypes: ['pdf', 'docx'], maxSizeMb: 20 };
    assert.equal(A.checkFile({ originalname: 'work.PDF', size: 1000 }, cfg), null);
    assert.match(A.checkFile({ originalname: 'work.exe', size: 1000 }, cfg), /Allowed file types/);
    assert.match(A.checkFile({ originalname: 'work.docx', size: 21 * 1024 * 1024 }, cfg), /larger than 20 MB/);
    assert.match(A.checkFile(null, cfg), /Choose a file/);
  });
});

describe('lesson prerequisites', () => {
  const contents = [
    { id: 'u1', title: 'Unit 1 quiz', type: 'QUIZ', assessmentId: 'a1', unlockAfterQuizContentIds: [] },
    { id: 'u2', title: 'Unit 2 quiz', type: 'QUIZ', assessmentId: 'a2', unlockAfterQuizContentIds: [] },
    { id: 'u3', title: 'Unit 3 quiz', type: 'QUIZ', assessmentId: 'a3', unlockAfterQuizContentIds: [] },
    { id: 'asg', title: 'Assignment', type: 'ASSIGNMENT', assessmentId: null, unlockAfterQuizContentIds: ['u1', 'u2', 'u3'] },
    { id: 'free', title: 'Video', type: 'VIDEO', assessmentId: null, unlockAfterQuizContentIds: [] },
  ];
  it('locked until every listed quiz is passed, with a reason', () => {
    const locks = computeLocks(contents, new Map([['a1', new Date('2026-12-01')]]));
    assert.equal(locks.get('asg').locked, true);
    assert.equal(locks.get('asg').reason, 'Pass "Unit 2 quiz" and "Unit 3 quiz" to unlock');
    assert.equal(locks.get('free').locked, false);
    assert.equal(locks.get('u1').locked, false);
  });
  it('unlocks when all are passed; the unlock time is the last pass', () => {
    const passed = new Map([['a1', new Date('2026-12-01')], ['a2', new Date('2026-12-05')], ['a3', new Date('2026-12-03')]]);
    const l = computeLocks(contents, passed).get('asg');
    assert.equal(l.locked, false);
    assert.equal(l.unlockedAt.toISOString(), new Date('2026-12-05').toISOString());
  });
  it('ignores prerequisites that are not quiz lessons of the course', () => {
    const l = computeLocks([...contents, { id: 'x', title: 'X', type: 'PDF', unlockAfterQuizContentIds: ['free', 'missing'] }], new Map()).get('x');
    assert.equal(l.locked, false);
  });
});

describe('quiz import tags', () => {
  it('reads an optional "Tag:" line', () => {
    const { questions, errors } = parseQuestions(`Q1. First?
Tag: AC 1.1
A) yes
B) no
Answer: A

Q2. Second?
A) yes
B) no
Answer: B`);
    assert.equal(errors.length, 0);
    assert.equal(questions[0].tag, 'AC 1.1');
    assert.equal(questions[1].tag, undefined);
  });
});
