/**
 * Quiz rules that do not touch the database: the random question draw and the attempt allowance.
 * Every setting defaults to the original behaviour (all questions, no waiting periods).
 */

const shuffle = (arr, random = Math.random) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// True when this quiz gives each attempt a subset of its bank
const usesDraw = (quiz, bankSize) =>
  Number.isInteger(quiz.questionsPerAttempt) && quiz.questionsPerAttempt > 0 && quiz.questionsPerAttempt < bankSize;

/**
 * Pick the questions for one attempt.
 * - Questions the learner has not seen in earlier attempts come first; seen ones only when the unseen run out.
 * - With spreadAcrossTags, picks go round-robin across tags: every tag gets one question first,
 *   then the rest are filled the same way (still unseen first).
 * Returns questions in bank order; the caller shuffles when the quiz asks for it.
 */
const drawQuestions = (questions, { count, spreadAcrossTags = false, seenIds = [], random = Math.random } = {}) => {
  if (!Number.isInteger(count) || count <= 0 || count >= questions.length) return [...questions];
  const seen = new Set(seenIds);
  const isUnseen = (q) => !seen.has(q.id);
  let picked;

  if (!spreadAcrossTags) {
    picked = [...shuffle(questions.filter(isUnseen), random), ...shuffle(questions.filter((q) => !isUnseen(q)), random)].slice(0, count);
  } else {
    const groups = new Map();
    for (const q of questions) {
      const tag = (q.tag || '').trim().toLowerCase();
      if (!groups.has(tag)) groups.set(tag, { unseen: [], seen: [] });
      groups.get(tag)[isUnseen(q) ? 'unseen' : 'seen'].push(q);
    }
    for (const g of groups.values()) {
      g.unseen = shuffle(g.unseen, random);
      g.seen = shuffle(g.seen, random);
    }
    const tags = shuffle([...groups.keys()], random);
    picked = [];
    // 1. one question from every tag (unseen first) so every tag is represented
    for (const t of tags) {
      if (picked.length >= count) break;
      const g = groups.get(t);
      const q = g.unseen.shift() || g.seen.shift();
      if (q) picked.push(q);
    }
    // 2. fill round-robin from unseen questions, then 3. from seen ones
    for (const pool of ['unseen', 'seen']) {
      let progress = true;
      while (picked.length < count && progress) {
        progress = false;
        for (const t of tags) {
          if (picked.length >= count) break;
          const q = groups.get(t)[pool].shift();
          if (q) { picked.push(q); progress = true; }
        }
      }
    }
  }

  const position = new Map(questions.map((q, i) => [q.id, i]));
  return picked.sort((a, b) => position.get(a.id) - position.get(b.id));
};

// Question ids shown in earlier attempts
const seenQuestionIds = (attempts) => {
  const ids = new Set();
  for (const a of attempts) {
    for (const o of Array.isArray(a.questionOrder) ? a.questionOrder : []) if (o && o.questionId) ids.add(o.questionId);
  }
  return [...ids];
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Can the learner start a new attempt now?
 * attempts: every attempt of this learner on this quiz (any order, in-progress included).
 *
 * Max attempts is counted per "cycle". With a cooldown set, the cycle ends when the last allowed
 * attempt fails; once the cooldown has passed a fresh cycle (all attempts again) begins.
 * Without a cooldown there is a single cycle, which is the original rule.
 */
const attemptAllowance = (quiz, attempts, now = new Date()) => {
  const max = quiz.maxAttempts;
  const cooldownMs = quiz.cooldownDaysAfterFinalFail > 0 ? quiz.cooldownDaysAfterFinalFail * DAY : 0;
  const gapMs = quiz.minHoursBetweenAttempts > 0 ? quiz.minHoursBetweenAttempts * HOUR : 0;
  const sorted = [...attempts].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));

  let used = 0;
  let cycleEndedAt = null;
  for (const a of sorted) {
    if (cycleEndedAt && cooldownMs && new Date(a.startedAt).getTime() >= cycleEndedAt.getTime() + cooldownMs) {
      used = 0;
      cycleEndedAt = null;
    }
    used++;
    if (cooldownMs && used >= max && a.status === 'SUBMITTED' && !a.isPassed) cycleEndedAt = new Date(a.completedAt || a.startedAt);
  }
  if (cycleEndedAt && cooldownMs && now.getTime() >= cycleEndedAt.getTime() + cooldownMs) {
    used = 0;
    cycleEndedAt = null;
  }

  const inProgress = sorted.find((a) => a.status === 'IN_PROGRESS') || null;
  const attemptsLeft = Math.max(0, max - used);
  const base = { attemptsUsed: used, attemptsLeft, inProgress: Boolean(inProgress) };
  if (inProgress) return { ...base, allowed: true };

  if (attemptsLeft <= 0) {
    if (cycleEndedAt && cooldownMs) {
      const at = new Date(cycleEndedAt.getTime() + cooldownMs);
      return { ...base, allowed: false, code: 'COOLDOWN', nextAvailableAt: at, message: `You can try again after ${at.toISOString()}.` };
    }
    return { ...base, allowed: false, code: 'NO_ATTEMPTS', nextAvailableAt: null, message: 'You have used all allowed attempts.' };
  }

  if (gapMs) {
    const last = sorted.filter((a) => a.status === 'SUBMITTED').pop();
    if (last) {
      const at = new Date(new Date(last.completedAt || last.startedAt).getTime() + gapMs);
      if (now < at) {
        return { ...base, allowed: false, code: 'GAP', nextAvailableAt: at, message: `Your next attempt opens at ${at.toISOString()}.` };
      }
    }
  }
  return { ...base, allowed: true, nextAvailableAt: null };
};

/**
 * Grade answers. Drawn attempts score correct ÷ questions drawn over exactly the drawn set;
 * other attempts keep the original points-based marking over the whole bank.
 */
const gradeAnswers = (questions, questionOrder, saved, { drawn = false } = {}) => {
  let pool = questions;
  if (drawn) {
    const byId = new Map(questions.map((q) => [q.id, q]));
    pool = (questionOrder || []).map((o) => byId.get(o.questionId)).filter(Boolean);
  }
  let totalPoints = 0;
  let earnedPoints = 0;
  const graded = pool.map((q) => {
    const weight = drawn ? 1 : q.points;
    totalPoints += weight;
    const chosen = saved[q.id] !== undefined && saved[q.id] !== null ? String(saved[q.id]) : null;
    const isCorrect = chosen !== null && chosen === q.correctAnswer;
    if (isCorrect) earnedPoints += weight;
    return { questionId: q.id, selected: chosen === null ? null : Number(chosen), correct: Number(q.correctAnswer), isCorrect, points: weight };
  });
  const score = totalPoints > 0 ? (earnedPoints / totalPoints) * 100 : 0;
  return { graded, totalPoints, earnedPoints, score };
};

module.exports = { shuffle, usesDraw, drawQuestions, seenQuestionIds, attemptAllowance, gradeAnswers };
