const prisma = require('../config/database');
const { extractText, parseQuestions } = require('../utils/quizImport');
const { markLessonComplete, accessFilter } = require('../services/progress');
const { logActivity } = require('./auditController');
const { usesDraw, drawQuestions, seenQuestionIds, attemptAllowance, gradeAnswers } = require('../services/quizRules');
const { lessonLock } = require('../services/prerequisites');

// Answers arriving this long after the deadline are still accepted (network latency)
const GRACE_MS = 30 * 1000;

const { shuffle } = require('../services/quizRules');

const clientIp = (req) => String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 64) || null;
const clientAgent = (req) => String(req.headers['user-agent'] || '').slice(0, 500) || null;

const toInt = (v, fallback) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? fallback : n;
};

// ==================== ADMIN: QUIZ BANK ====================

const pickQuizFields = (body) => {
  const data = {};
  if (body.title !== undefined) data.title = String(body.title).trim();
  if (body.description !== undefined) data.description = body.description || null;
  if (body.passingScore !== undefined) data.passingScore = Math.min(100, Math.max(0, toInt(body.passingScore, 60)));
  if (body.timeLimit !== undefined) {
    const minutes = toInt(body.timeLimit, 0);
    data.timeLimit = minutes > 0 ? minutes : null;
  }
  if (body.maxAttempts !== undefined) data.maxAttempts = Math.max(1, toInt(body.maxAttempts, 1));
  if (body.shuffleQuestions !== undefined) data.shuffleQuestions = !!body.shuffleQuestions;
  if (body.shuffleOptions !== undefined) data.shuffleOptions = !!body.shuffleOptions;
  if (body.showResultsAfter !== undefined) data.showResultsAfter = !!body.showResultsAfter;
  if (body.isPublished !== undefined) data.isPublished = !!body.isPublished;
  // Empty / 0 = no limit (the original behaviour)
  const optionalPositive = (v) => { const n = toInt(v, 0); return n > 0 ? n : null; };
  if (body.questionsPerAttempt !== undefined) data.questionsPerAttempt = optionalPositive(body.questionsPerAttempt);
  if (body.spreadAcrossTags !== undefined) data.spreadAcrossTags = !!body.spreadAcrossTags;
  if (body.minHoursBetweenAttempts !== undefined) data.minHoursBetweenAttempts = optionalPositive(body.minHoursBetweenAttempts);
  if (body.cooldownDaysAfterFinalFail !== undefined) data.cooldownDaysAfterFinalFail = optionalPositive(body.cooldownDaysAfterFinalFail);
  if (body.oneQuestionAtATime !== undefined) data.oneQuestionAtATime = !!body.oneQuestionAtATime;
  if (body.requireDeclaration !== undefined) data.requireDeclaration = !!body.requireDeclaration;
  if (body.declarationText !== undefined) data.declarationText = body.declarationText ? String(body.declarationText).trim() || null : null;
  return data;
};

// GET /api/admin/quizzes
const listQuizzes = async (req, res) => {
  try {
    const quizzes = await prisma.assessment.findMany({
      where: { type: 'QUIZ' },
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { questions: true, contents: true } },
        questions: { select: { points: true } },
      },
    });
    const attemptCounts = await prisma.assessmentAttempt.groupBy({
      by: ['assessmentId'],
      where: { status: 'SUBMITTED' },
      _count: { _all: true },
    });
    const countMap = Object.fromEntries(attemptCounts.map((a) => [a.assessmentId, a._count._all]));
    res.json({
      success: true,
      data: quizzes.map(({ questions, ...q }) => ({
        ...q,
        totalPoints: questions.reduce((s, x) => s + x.points, 0),
        submittedAttempts: countMap[q.id] || 0,
      })),
    });
  } catch (error) {
    console.error('listQuizzes error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch quizzes.' });
  }
};

// GET /api/admin/quizzes/:id
const getQuizAdmin = async (req, res) => {
  try {
    const quiz = await prisma.assessment.findUnique({
      where: { id: req.params.id },
      include: {
        questions: { orderBy: { order: 'asc' } },
        contents: {
          select: { id: true, title: true, section: { select: { title: true, course: { select: { id: true, title: true } } } } },
        },
      },
    });
    if (!quiz) return res.status(404).json({ success: false, message: 'Quiz not found.' });
    res.json({ success: true, data: quiz });
  } catch (error) {
    console.error('getQuizAdmin error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch quiz.' });
  }
};

// POST /api/admin/quizzes
const createQuiz = async (req, res) => {
  try {
    const data = pickQuizFields(req.body);
    if (!data.title) return res.status(400).json({ success: false, message: 'Quiz name is required.' });
    const quiz = await prisma.assessment.create({ data: { maxAttempts: 1, ...data, type: 'QUIZ' } });
    res.status(201).json({ success: true, data: quiz });
  } catch (error) {
    console.error('createQuiz error:', error);
    res.status(500).json({ success: false, message: 'Failed to create quiz.' });
  }
};

// PUT /api/admin/quizzes/:id
const updateQuiz = async (req, res) => {
  try {
    const data = pickQuizFields(req.body);
    if (data.title !== undefined && !data.title) {
      return res.status(400).json({ success: false, message: 'Quiz name is required.' });
    }
    if (data.isPublished) {
      const count = await prisma.question.count({ where: { assessmentId: req.params.id } });
      if (count === 0) return res.status(400).json({ success: false, message: 'Add at least one question before publishing.' });
    }
    const quiz = await prisma.assessment.update({ where: { id: req.params.id }, data });
    res.json({ success: true, data: quiz });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ success: false, message: 'Quiz not found.' });
    console.error('updateQuiz error:', error);
    res.status(500).json({ success: false, message: 'Failed to update quiz.' });
  }
};

// DELETE /api/admin/quizzes/:id
const deleteQuiz = async (req, res) => {
  try {
    await prisma.assessment.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Quiz deleted.' });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ success: false, message: 'Quiz not found.' });
    console.error('deleteQuiz error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete quiz.' });
  }
};

// MCQ: options = string[], correctAnswer = index (as string) of the right option
const parseMcq = (body) => {
  const text = String(body.text || '').trim();
  const options = Array.isArray(body.options) ? body.options.map((o) => String(o).trim()) : [];
  const correct = toInt(body.correctAnswer, -1);
  if (!text) return { error: 'Question text is required.' };
  if (options.length < 2 || options.length > 6) return { error: 'Provide between 2 and 6 options.' };
  if (options.some((o) => !o)) return { error: 'Options cannot be empty.' };
  if (correct < 0 || correct >= options.length) return { error: 'Select the correct option.' };
  return {
    data: {
      text,
      type: 'MCQ',
      options,
      correctAnswer: String(correct),
      explanation: body.explanation ? String(body.explanation) : null,
      points: Math.max(1, toInt(body.points, 1)),
      tag: body.tag ? String(body.tag).trim().slice(0, 50) || null : null,
    },
  };
};

// POST /api/admin/quizzes/:id/questions
const addQuestion = async (req, res) => {
  try {
    const { id: assessmentId } = req.params;
    const { data, error } = parseMcq(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const lastQ = await prisma.question.findFirst({ where: { assessmentId }, orderBy: { order: 'desc' } });
    const question = await prisma.question.create({
      data: { ...data, assessmentId, order: (lastQ?.order ?? -1) + 1 },
    });
    res.status(201).json({ success: true, data: question });
  } catch (error) {
    console.error('addQuestion error:', error);
    res.status(500).json({ success: false, message: 'Failed to add question.' });
  }
};

// PUT /api/admin/questions/:id
const updateQuestion = async (req, res) => {
  try {
    const { data, error } = parseMcq(req.body);
    if (error) return res.status(400).json({ success: false, message: error });
    const question = await prisma.question.update({ where: { id: req.params.id }, data });
    res.json({ success: true, data: question });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ success: false, message: 'Question not found.' });
    console.error('updateQuestion error:', error);
    res.status(500).json({ success: false, message: 'Failed to update question.' });
  }
};

// DELETE /api/admin/questions/:id
const deleteQuestion = async (req, res) => {
  try {
    await prisma.question.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Question deleted.' });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ success: false, message: 'Question not found.' });
    res.status(500).json({ success: false, message: 'Failed to delete question.' });
  }
};

// POST /api/admin/quizzes/:id/import/preview  (multipart "file": .docx or .txt)
// Parses the document and returns the questions for review — nothing is saved yet.
const previewImport = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded.' });
    let text;
    try {
      text = await extractText(req.file);
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
    }
    const { questions, errors } = parseQuestions(text);
    if (questions.length === 0 && errors.length === 0) {
      return res.status(400).json({ success: false, message: 'No questions found. Check the document follows the sample format.' });
    }
    res.json({ success: true, data: { questions, errors } });
  } catch (error) {
    console.error('previewImport error:', error);
    res.status(500).json({ success: false, message: 'Failed to read the document.' });
  }
};

// POST /api/admin/quizzes/:id/questions/bulk  { questions: [...] }
const bulkAddQuestions = async (req, res) => {
  try {
    const { id: assessmentId } = req.params;
    const input = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (input.length === 0) return res.status(400).json({ success: false, message: 'No questions to import.' });
    if (input.length > 500) return res.status(400).json({ success: false, message: 'Import at most 500 questions at a time.' });

    const quiz = await prisma.assessment.findUnique({ where: { id: assessmentId }, select: { id: true } });
    if (!quiz) return res.status(404).json({ success: false, message: 'Quiz not found.' });

    const parsed = [];
    for (let i = 0; i < input.length; i++) {
      const { data, error } = parseMcq(input[i]);
      if (error) return res.status(400).json({ success: false, message: `Question ${i + 1}: ${error}` });
      parsed.push(data);
    }

    const lastQ = await prisma.question.findFirst({ where: { assessmentId }, orderBy: { order: 'desc' } });
    const base = (lastQ?.order ?? -1) + 1;
    const { count } = await prisma.question.createMany({
      data: parsed.map((d, i) => ({ ...d, assessmentId, order: base + i })),
    });
    res.status(201).json({ success: true, data: { count } });
  } catch (error) {
    console.error('bulkAddQuestions error:', error);
    res.status(500).json({ success: false, message: 'Failed to import questions.' });
  }
};

// GET /api/admin/quizzes/:id/attempts
const listQuizAttempts = async (req, res) => {
  try {
    const attempts = await prisma.assessmentAttempt.findMany({
      where: { assessmentId: req.params.id, status: 'SUBMITTED' },
      orderBy: { completedAt: 'desc' },
      select: {
        id: true, score: true, isPassed: true, earnedPoints: true, totalPoints: true,
        tabSwitches: true, autoSubmitted: true, timeTaken: true, startedAt: true, completedAt: true,
        isDrawn: true, declarationAcceptedAt: true, ipAddress: true, submitIp: true, userAgent: true,
        questionTimes: true, questionOrder: true,
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });
    res.json({ success: true, data: attempts });
  } catch (error) {
    console.error('listQuizAttempts error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch attempts.' });
  }
};

// GET /api/admin/quizzes/:id/analytics — how each question performed across submitted attempts
const getQuizAnalytics = async (req, res) => {
  try {
    const quiz = await prisma.assessment.findUnique({
      where: { id: req.params.id },
      include: { questions: { orderBy: { order: 'asc' } } },
    });
    if (!quiz) return res.status(404).json({ success: false, message: 'Quiz not found.' });

    const attempts = await prisma.assessmentAttempt.findMany({
      where: { assessmentId: quiz.id, status: 'SUBMITTED' },
      select: { answers: true, score: true, isPassed: true },
    });

    const stats = Object.fromEntries(quiz.questions.map((q) => [q.id, {
      questionId: q.id, text: q.text, options: q.options, correct: Number(q.correctAnswer),
      answered: 0, correctCount: 0, skipped: 0, optionCounts: (Array.isArray(q.options) ? q.options : []).map(() => 0),
    }]));
    for (const a of attempts) {
      for (const g of Array.isArray(a.answers) ? a.answers : []) {
        const st = stats[g.questionId];
        if (!st) continue;
        if (g.selected === null || g.selected === undefined) { st.skipped++; continue; }
        st.answered++;
        if (g.isCorrect) st.correctCount++;
        if (st.optionCounts[g.selected] !== undefined) st.optionCounts[g.selected]++;
      }
    }

    const n = attempts.length;
    res.json({
      success: true,
      data: {
        attempts: n,
        passRate: n ? (attempts.filter((a) => a.isPassed).length / n) * 100 : 0,
        averageScore: n ? attempts.reduce((sum, a) => sum + Number(a.score), 0) / n : 0,
        questions: quiz.questions.map((q) => {
          const st = stats[q.id];
          // Drawn quizzes show each question to only some attempts: rate over the attempts that saw it
          const seen = st.answered + st.skipped;
          return { ...st, attemptsShown: seen, correctRate: seen ? (st.correctCount / seen) * 100 : 0 };
        }),
      },
    });
  } catch (error) {
    console.error('getQuizAnalytics error:', error);
    res.status(500).json({ success: false, message: 'Failed to load analytics.' });
  }
};

// ==================== STUDENT: TAKING A QUIZ ====================

// Student may take a quiz if it is published and linked to a lesson of a course they are enrolled in.
// Returns { quiz, content } or { status, message }.
const resolveAccess = async (user, assessmentId, contentId) => {
  const quiz = await prisma.assessment.findUnique({
    where: { id: assessmentId },
    include: { questions: { orderBy: { order: 'asc' } } },
  });
  if (!quiz) return { status: 404, message: 'Quiz not found.' };

  let content = null;
  if (contentId) {
    content = await prisma.content.findFirst({
      where: { id: contentId, assessmentId },
      select: { id: true, title: true, section: { select: { course: { select: { id: true, title: true, slug: true } } } } },
    });
  }

  if (user.role === 'ADMIN') return { quiz, content };

  if (!quiz.isPublished) return { status: 404, message: 'Quiz not found.' };
  if (!content) {
    // Fall back to any lesson linking this quiz in a course the user is enrolled in
    content = await prisma.content.findFirst({
      where: {
        assessmentId,
        section: { course: { enrollments: { some: { userId: user.id, status: { not: 'REFUNDED' } } } } },
      },
      select: { id: true, title: true, section: { select: { course: { select: { id: true, title: true, slug: true } } } } },
    });
    if (!content) return { status: 403, message: 'You are not enrolled in a course that contains this quiz.' };
  } else {
    const enrolled = await prisma.enrollment.findFirst({
      where: { userId: user.id, courseId: content.section.course.id, ...accessFilter() },
      select: { id: true },
    });
    if (!enrolled) return { status: 403, message: 'You are not enrolled in this course.' };
  }
  const full = await prisma.content.findUnique({ where: { id: content.id }, select: { id: true, title: true, type: true, assessmentId: true, unlockAfterQuizContentIds: true } });
  const lock = full ? await lessonLock(user.id, full) : null;
  if (lock && lock.locked) return { status: 403, message: lock.reason, locked: true };
  return { quiz, content };
};

// Grade an in-progress attempt from its saved answers and mark it submitted
const finalizeAttempt = async (attempt, quiz, { autoSubmitted = false, submitIp = null } = {}) => {
  const saved = attempt.answers && typeof attempt.answers === 'object' && !Array.isArray(attempt.answers) ? attempt.answers : {};
  // Drawn attempts are marked on exactly the questions they were given: correct ÷ questions drawn
  const { graded, totalPoints, earnedPoints, score } = gradeAnswers(quiz.questions, attempt.questionOrder, saved, { drawn: attempt.isDrawn });
  const isPassed = score >= quiz.passingScore;
  const now = new Date();
  const end = attempt.expiresAt && now > attempt.expiresAt ? attempt.expiresAt : now;

  // Only finalize if still in progress (guards against double submit)
  const { count } = await prisma.assessmentAttempt.updateMany({
    where: { id: attempt.id, status: 'IN_PROGRESS' },
    data: {
      status: 'SUBMITTED',
      answers: graded,
      score,
      isPassed,
      earnedPoints,
      totalPoints,
      autoSubmitted,
      completedAt: now,
      ...(submitIp ? { submitIp } : {}),
      timeTaken: Math.max(0, Math.round((end - attempt.startedAt) / 1000)),
    },
  });
  if (count === 0) return prisma.assessmentAttempt.findUnique({ where: { id: attempt.id } });

  // A pass completes every lesson that uses this quiz in courses the learner is enrolled in
  if (isPassed) {
    const lessons = await prisma.content.findMany({
      where: {
        assessmentId: quiz.id,
        section: { course: { enrollments: { some: { userId: attempt.userId, ...accessFilter() } } } },
      },
      select: { id: true, section: { select: { courseId: true } } },
    });
    for (const l of lessons) {
      await markLessonComplete(attempt.userId, l.id, l.section.courseId).catch((e) => console.error('quiz completion error:', e.message));
    }
  }

  await prisma.notification.create({
    data: {
      userId: attempt.userId,
      title: isPassed ? 'Quiz passed!' : 'Quiz submitted',
      message: `You scored ${score.toFixed(1)}% on "${quiz.title}". ${isPassed ? 'Well done!' : `Passing score is ${quiz.passingScore}%.`}`,
      type: isPassed ? 'SUCCESS' : 'INFO',
    },
  }).catch(() => {});

  return prisma.assessmentAttempt.findUnique({ where: { id: attempt.id } });
};

// Auto-submit any of this user's attempts whose time has run out
const closeExpiredAttempts = async (userId, quiz) => {
  const expired = await prisma.assessmentAttempt.findMany({
    where: { userId, assessmentId: quiz.id, status: 'IN_PROGRESS', expiresAt: { lt: new Date(Date.now() - GRACE_MS) } },
  });
  for (const a of expired) await finalizeAttempt(a, quiz, { autoSubmitted: true });
};

const attemptSummary = (a) => ({
  id: a.id,
  score: Number(a.score),
  isPassed: a.isPassed,
  earnedPoints: a.earnedPoints,
  totalPoints: a.totalPoints,
  timeTaken: a.timeTaken,
  autoSubmitted: a.autoSubmitted,
  tabSwitches: a.tabSwitches,
  completedAt: a.completedAt,
});

// Questions as shown to the student (no correct answers), in the attempt's order
const presentQuestions = (quiz, questionOrder, { onlyIndex = null } = {}) => {
  const byId = Object.fromEntries(quiz.questions.map((q) => [q.id, q]));
  const order = (questionOrder || []).filter((o) => byId[o.questionId]);
  return (onlyIndex === null ? order : order.slice(onlyIndex, onlyIndex + 1))
    .map((o) => {
      const q = byId[o.questionId];
      const opts = Array.isArray(q.options) ? q.options : [];
      return {
        id: q.id,
        text: q.text,
        points: q.points,
        options: o.optionOrder.filter((i) => i < opts.length).map((i) => ({ index: i, text: opts[i] })),
      };
    });
};

// Full review (with correct answers) — only when the quiz allows showing results
const buildReview = (quiz, attempt) => {
  const byId = Object.fromEntries(quiz.questions.map((q) => [q.id, q]));
  const graded = Array.isArray(attempt.answers) ? attempt.answers : [];
  return graded
    .filter((g) => byId[g.questionId])
    .map((g) => ({
      ...g,
      text: byId[g.questionId].text,
      options: byId[g.questionId].options,
      explanation: byId[g.questionId].explanation,
    }));
};

// GET /api/student/assessments/:id?contentId=
const getAssessment = async (req, res) => {
  try {
    const access = await resolveAccess(req.user, req.params.id, req.query.contentId);
    if (access.status) return res.status(access.status).json({ success: false, message: access.message, locked: !!access.locked });
    const { quiz, content } = access;

    await closeExpiredAttempts(req.user.id, quiz);
    const attempts = await prisma.assessmentAttempt.findMany({
      where: { userId: req.user.id, assessmentId: quiz.id },
      orderBy: { startedAt: 'desc' },
    });
    const submitted = attempts.filter((a) => a.status === 'SUBMITTED');
    const inProgress = attempts.find((a) => a.status === 'IN_PROGRESS');
    const allowance = attemptAllowance(quiz, attempts);
    const drawn = usesDraw(quiz, quiz.questions.length);

    res.json({
      success: true,
      data: {
        id: quiz.id,
        title: quiz.title,
        description: quiz.description,
        timeLimit: quiz.timeLimit,
        passingScore: quiz.passingScore,
        maxAttempts: quiz.maxAttempts,
        showResultsAfter: quiz.showResultsAfter,
        questionCount: drawn ? quiz.questionsPerAttempt : quiz.questions.length,
        totalPoints: drawn ? quiz.questionsPerAttempt : quiz.questions.reduce((s, q) => s + q.points, 0),
        isDrawn: drawn,
        oneQuestionAtATime: quiz.oneQuestionAtATime,
        requireDeclaration: quiz.requireDeclaration,
        declarationText: quiz.requireDeclaration ? quiz.declarationText || DEFAULT_DECLARATION : null,
        minHoursBetweenAttempts: quiz.minHoursBetweenAttempts,
        cooldownDaysAfterFinalFail: quiz.cooldownDaysAfterFinalFail,
        content: content ? { id: content.id, title: content.title, course: content.section.course } : null,
        attemptsUsed: allowance.attemptsUsed,
        attemptsLeft: allowance.attemptsLeft,
        canStart: allowance.allowed,
        blockedCode: allowance.allowed ? null : allowance.code,
        nextAvailableAt: allowance.nextAvailableAt || null,
        bestScore: submitted.length ? Math.max(...submitted.map((a) => Number(a.score))) : null,
        hasPassed: submitted.some((a) => a.isPassed),
        inProgressAttemptId: inProgress?.id || null,
        attempts: submitted.map(attemptSummary),
      },
    });
  } catch (error) {
    console.error('getAssessment error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch quiz.' });
  }
};

const DEFAULT_DECLARATION = 'I confirm that I will complete this assessment on my own, without help from other people or materials that are not allowed.';

// What the learner's quiz screen needs for an attempt (sequential quizzes reveal only the current question)
const attemptPayload = (quiz, attempt) => {
  const total = Array.isArray(attempt.questionOrder) ? attempt.questionOrder.length : 0;
  const sequential = quiz.oneQuestionAtATime;
  return {
    attemptId: attempt.id,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    serverNow: new Date(),
    answers: sequential ? {} : attempt.answers || {},
    tabSwitches: attempt.tabSwitches,
    sequential,
    currentIndex: sequential ? attempt.currentIndex : 0,
    totalQuestions: total,
    questions: presentQuestions(quiz, attempt.questionOrder, sequential ? { onlyIndex: attempt.currentIndex } : {}),
  };
};

// POST /api/student/assessments/:id/start  { contentId, declarationAccepted }
// Resumes the in-progress attempt or starts a new one. The deadline, the question draw and every
// attempt rule are decided here, on the server.
const startAttempt = async (req, res) => {
  try {
    const access = await resolveAccess(req.user, req.params.id, req.body.contentId);
    if (access.status) return res.status(access.status).json({ success: false, message: access.message, locked: !!access.locked });
    const { quiz } = access;
    if (quiz.questions.length === 0) return res.status(400).json({ success: false, message: 'This quiz has no questions yet.' });

    await closeExpiredAttempts(req.user.id, quiz);

    let attempt = await prisma.assessmentAttempt.findFirst({
      where: { userId: req.user.id, assessmentId: quiz.id, status: 'IN_PROGRESS' },
    });

    if (!attempt) {
      const previous = await prisma.assessmentAttempt.findMany({
        where: { userId: req.user.id, assessmentId: quiz.id },
        select: { status: true, isPassed: true, startedAt: true, completedAt: true, questionOrder: true },
      });
      const allowance = attemptAllowance(quiz, previous);
      if (!allowance.allowed) {
        return res.status(400).json({ success: false, message: allowance.message, code: allowance.code, nextAvailableAt: allowance.nextAvailableAt });
      }
      if (quiz.requireDeclaration && req.body.declarationAccepted !== true) {
        return res.status(400).json({ success: false, message: 'Please read and accept the declaration to start.', code: 'DECLARATION_REQUIRED' });
      }

      const drawn = usesDraw(quiz, quiz.questions.length);
      const pool = drawn
        ? drawQuestions(quiz.questions, { count: quiz.questionsPerAttempt, spreadAcrossTags: quiz.spreadAcrossTags, seenIds: seenQuestionIds(previous) })
        : quiz.questions;
      const qs = quiz.shuffleQuestions ? shuffle(pool) : pool;
      const questionOrder = qs.map((q) => {
        const idx = (Array.isArray(q.options) ? q.options : []).map((_, i) => i);
        return { questionId: q.id, optionOrder: quiz.shuffleOptions ? shuffle(idx) : idx };
      });
      const startedAt = new Date();
      attempt = await prisma.assessmentAttempt.create({
        data: {
          userId: req.user.id,
          assessmentId: quiz.id,
          status: 'IN_PROGRESS',
          answers: {},
          questionOrder,
          isDrawn: drawn,
          startedAt,
          expiresAt: quiz.timeLimit ? new Date(startedAt.getTime() + quiz.timeLimit * 60 * 1000) : null,
          declarationAcceptedAt: quiz.requireDeclaration ? startedAt : null,
          ipAddress: clientIp(req),
          userAgent: clientAgent(req),
          questionTimes: {},
          currentIndex: 0,
          currentShownAt: quiz.oneQuestionAtATime ? startedAt : null,
        },
      });
      logActivity(req, 'QUIZ_STARTED', { targetId: quiz.id, targetType: 'assessment', quiz: quiz.title });
    }

    res.json({ success: true, data: attemptPayload(quiz, attempt) });
  } catch (error) {
    console.error('startAttempt error:', error);
    res.status(500).json({ success: false, message: 'Failed to start quiz.' });
  }
};

// Only answers to questions that are on this attempt's paper, with a valid option
const sanitizeAnswers = (quiz, answers, questionOrder) => {
  const valid = {};
  if (!answers || typeof answers !== 'object') return valid;
  const onPaper = Array.isArray(questionOrder) ? new Set(questionOrder.map((o) => o.questionId)) : null;
  for (const q of quiz.questions) {
    if (onPaper && !onPaper.has(q.id)) continue;
    const v = answers[q.id];
    if (v === undefined || v === null || v === '') continue;
    const n = toInt(v, -1);
    if (n >= 0 && n < (Array.isArray(q.options) ? q.options.length : 0)) valid[q.id] = n;
  }
  return valid;
};

// Merge the client's per-question seconds into the stored ones: never lower, never more than the attempt has lasted
const mergeQuestionTimes = (attempt, sent) => {
  const stored = attempt.questionTimes && typeof attempt.questionTimes === 'object' ? { ...attempt.questionTimes } : {};
  if (!sent || typeof sent !== 'object') return stored;
  const elapsed = Math.max(0, Math.round((Date.now() - new Date(attempt.startedAt).getTime()) / 1000));
  const onPaper = new Set((attempt.questionOrder || []).map((o) => o.questionId));
  for (const [qid, secs] of Object.entries(sent)) {
    if (!onPaper.has(qid)) continue;
    const n = Math.min(elapsed, Math.max(0, Math.round(Number(secs) || 0)));
    stored[qid] = Math.max(stored[qid] || 0, n);
  }
  return stored;
};

const loadOwnAttempt = async (req) => {
  const attempt = await prisma.assessmentAttempt.findUnique({
    where: { id: req.params.attemptId },
    include: { assessment: { include: { questions: { orderBy: { order: 'asc' } } } } },
  });
  if (!attempt || attempt.userId !== req.user.id) return null;
  return attempt;
};

const isLate = (attempt) => attempt.expiresAt && Date.now() > attempt.expiresAt.getTime() + GRACE_MS;

// PUT /api/student/attempts/:attemptId  { answers, tabSwitches, questionTimes } — autosave
const saveProgress = async (req, res) => {
  try {
    const attempt = await loadOwnAttempt(req);
    if (!attempt) return res.status(404).json({ success: false, message: 'Attempt not found.' });
    if (attempt.status !== 'IN_PROGRESS') return res.status(400).json({ success: false, message: 'Attempt already submitted.' });
    if (isLate(attempt)) {
      return res.status(400).json({ success: false, message: 'Time is up.', expired: true });
    }
    const sequential = attempt.assessment.oneQuestionAtATime;
    await prisma.assessmentAttempt.update({
      where: { id: attempt.id },
      data: {
        // One-question-at-a-time answers are only accepted through /answer, so earlier ones cannot change
        ...(sequential ? {} : {
          answers: sanitizeAnswers(attempt.assessment, req.body.answers, attempt.questionOrder),
          questionTimes: mergeQuestionTimes(attempt, req.body.questionTimes),
        }),
        tabSwitches: Math.max(attempt.tabSwitches, toInt(req.body.tabSwitches, 0)),
      },
    });
    res.json({ success: true, data: { savedAt: new Date() } });
  } catch (error) {
    console.error('saveProgress error:', error);
    res.status(500).json({ success: false, message: 'Failed to save answers.' });
  }
};

// Record the answer to the current question of a one-question-at-a-time attempt and move on.
// Returns the updated attempt, or null when the question is not the current one.
const recordSequentialAnswer = async (attempt, questionId, answer) => {
  const order = Array.isArray(attempt.questionOrder) ? attempt.questionOrder : [];
  const current = order[attempt.currentIndex];
  if (!current || current.questionId !== questionId) return null;
  const answers = { ...(attempt.answers || {}), ...sanitizeAnswers(attempt.assessment, { [questionId]: answer }, order) };
  const now = new Date();
  const shownAt = attempt.currentShownAt || attempt.startedAt;
  const times = { ...(attempt.questionTimes || {}), [questionId]: Math.max(0, Math.round((now - shownAt) / 1000)) };
  const { count } = await prisma.assessmentAttempt.updateMany({
    where: { id: attempt.id, status: 'IN_PROGRESS', currentIndex: attempt.currentIndex },
    data: { answers, questionTimes: times, currentIndex: attempt.currentIndex + 1, currentShownAt: now },
  });
  if (!count) return null;
  return { ...attempt, answers, questionTimes: times, currentIndex: attempt.currentIndex + 1, currentShownAt: now };
};

// POST /api/student/attempts/:attemptId/answer  { questionId, answer, tabSwitches } — one question at a time
const answerQuestion = async (req, res) => {
  try {
    const attempt = await loadOwnAttempt(req);
    if (!attempt) return res.status(404).json({ success: false, message: 'Attempt not found.' });
    if (attempt.status !== 'IN_PROGRESS') return res.status(400).json({ success: false, message: 'Attempt already submitted.' });
    if (!attempt.assessment.oneQuestionAtATime) return res.status(400).json({ success: false, message: 'This quiz does not use one question at a time.' });
    if (isLate(attempt)) return res.status(400).json({ success: false, message: 'Time is up.', expired: true });

    const updated = await recordSequentialAnswer(attempt, req.body.questionId, req.body.answer);
    if (!updated) {
      // Going back (or answering twice) is not allowed: send the learner their current question instead
      const fresh = await loadOwnAttempt(req);
      return res.status(409).json({ success: false, message: 'That question has already been answered.', data: attemptPayload(fresh.assessment, fresh) });
    }
    const tabs = toInt(req.body.tabSwitches, 0);
    if (tabs > attempt.tabSwitches) await prisma.assessmentAttempt.update({ where: { id: attempt.id }, data: { tabSwitches: tabs } });
    res.json({ success: true, data: { ...attemptPayload(attempt.assessment, updated), done: updated.currentIndex >= updated.questionOrder.length } });
  } catch (error) {
    console.error('answerQuestion error:', error);
    res.status(500).json({ success: false, message: 'Failed to save answer.' });
  }
};

// POST /api/student/attempts/:attemptId/submit  { answers, tabSwitches, questionTimes }
const submitAttempt = async (req, res) => {
  try {
    let attempt = await loadOwnAttempt(req);
    if (!attempt) return res.status(404).json({ success: false, message: 'Attempt not found.' });
    const quiz = attempt.assessment;

    let finalAttempt = attempt;
    if (attempt.status === 'IN_PROGRESS') {
      const late = isLate(attempt);
      // Answers sent after the deadline are ignored — the last autosaved answers are graded
      if (!late) {
        if (quiz.oneQuestionAtATime) {
          // Only the question on screen can still be answered
          const current = (attempt.questionOrder || [])[attempt.currentIndex];
          if (current && req.body.answers && req.body.answers[current.questionId] !== undefined) {
            attempt = (await recordSequentialAnswer(attempt, current.questionId, req.body.answers[current.questionId])) || attempt;
          }
          attempt.tabSwitches = Math.max(attempt.tabSwitches, toInt(req.body.tabSwitches, 0));
          await prisma.assessmentAttempt.update({ where: { id: attempt.id }, data: { tabSwitches: attempt.tabSwitches } });
        } else {
          attempt.answers = sanitizeAnswers(quiz, req.body.answers, attempt.questionOrder);
          attempt.tabSwitches = Math.max(attempt.tabSwitches, toInt(req.body.tabSwitches, 0));
          attempt.questionTimes = mergeQuestionTimes(attempt, req.body.questionTimes);
          await prisma.assessmentAttempt.update({
            where: { id: attempt.id },
            data: { answers: attempt.answers, tabSwitches: attempt.tabSwitches, questionTimes: attempt.questionTimes },
          });
        }
      }
      finalAttempt = await finalizeAttempt(attempt, quiz, { autoSubmitted: !!late || !!req.body.autoSubmitted, submitIp: clientIp(req) });
      logActivity(req, 'QUIZ_SUBMITTED', {
        targetId: quiz.id, targetType: 'assessment', quiz: quiz.title,
        score: Number(finalAttempt.score), passed: finalAttempt.isPassed, autoSubmitted: finalAttempt.autoSubmitted,
      });
    }

    const all = await prisma.assessmentAttempt.findMany({
      where: { userId: req.user.id, assessmentId: quiz.id },
      select: { status: true, isPassed: true, startedAt: true, completedAt: true },
    });
    const allowance = attemptAllowance(quiz, all);
    res.json({
      success: true,
      data: {
        ...attemptSummary(finalAttempt),
        passingScore: quiz.passingScore,
        attemptsLeft: allowance.attemptsLeft,
        nextAvailableAt: allowance.allowed ? null : allowance.nextAvailableAt || null,
        // With "Show correct answers" off the learner gets only the score and the result
        review: quiz.showResultsAfter ? buildReview(quiz, finalAttempt) : null,
      },
    });
  } catch (error) {
    console.error('submitAttempt error:', error);
    res.status(500).json({ success: false, message: 'Failed to submit quiz.' });
  }
};

module.exports = {
  // admin
  listQuizzes, getQuizAdmin, createQuiz, updateQuiz, deleteQuiz,
  addQuestion, updateQuestion, deleteQuestion, listQuizAttempts,
  previewImport, bulkAddQuestions, getQuizAnalytics,
  // student
  getAssessment, startAttempt, saveProgress, answerQuestion, submitAttempt,
};
