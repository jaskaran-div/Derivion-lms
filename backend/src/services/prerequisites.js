/**
 * Lesson prerequisites: a lesson can require passing some quiz lessons of the same course first.
 * Lessons without prerequisites are never locked (the original behaviour).
 */
// Loaded on first use so the pure lock logic can be required without a database client
const db = () => require('../config/database');

const joinNames = (names) => {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

/**
 * Pure: lock state for every lesson.
 * contents: [{ id, title, type, assessmentId, unlockAfterQuizContentIds }] (one course)
 * passedAt: Map assessmentId -> Date of the learner's first passing attempt
 * Returns Map contentId -> { locked, reason, requires: [contentId], unlockedAt }
 */
const computeLocks = (contents, passedAt) => {
  const byId = new Map(contents.map((c) => [c.id, c]));
  const out = new Map();
  for (const c of contents) {
    const required = (c.unlockAfterQuizContentIds || [])
      .map((id) => byId.get(id))
      .filter((r) => r && r.id !== c.id && r.type === 'QUIZ' && r.assessmentId);
    if (!required.length) {
      out.set(c.id, { locked: false, reason: null, requires: [], unlockedAt: null });
      continue;
    }
    const missing = required.filter((r) => !passedAt.has(r.assessmentId));
    const times = required.map((r) => passedAt.get(r.assessmentId)).filter(Boolean);
    out.set(c.id, {
      locked: missing.length > 0,
      reason: missing.length ? `Pass ${joinNames(missing.map((r) => `"${r.title}"`))} to unlock` : null,
      requires: required.map((r) => r.id),
      unlockedAt: missing.length ? null : new Date(Math.max(...times.map((t) => new Date(t).getTime()))),
    });
  }
  return out;
};

// When the learner first passed each quiz
const passTimes = async (userId, assessmentIds) => {
  const ids = [...new Set(assessmentIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const passes = await db().assessmentAttempt.findMany({
    where: { userId, assessmentId: { in: ids }, status: 'SUBMITTED', isPassed: true },
    select: { assessmentId: true, completedAt: true },
    orderBy: { completedAt: 'asc' },
  });
  const map = new Map();
  for (const p of passes) if (!map.has(p.assessmentId)) map.set(p.assessmentId, p.completedAt);
  return map;
};

const lessonSelect = { id: true, title: true, type: true, assessmentId: true, unlockAfterQuizContentIds: true };

// Lock state of every lesson of a course for one learner
const courseLocks = async (userId, courseId) => {
  const contents = await db().content.findMany({ where: { section: { courseId } }, select: lessonSelect });
  if (!contents.some((c) => c.unlockAfterQuizContentIds && c.unlockAfterQuizContentIds.length)) return new Map();
  return computeLocks(contents, await passTimes(userId, contents.map((c) => c.assessmentId)));
};

// Lock state of one lesson; loads only what it needs
const lessonLock = async (userId, content) => {
  const ids = content.unlockAfterQuizContentIds || [];
  if (!ids.length) return { locked: false, reason: null, requires: [], unlockedAt: null };
  // Draft quiz lessons do not lock anyone (matches what the course page shows)
  const required = await db().content.findMany({ where: { id: { in: ids }, isPublished: true, section: { isPublished: true } }, select: lessonSelect });
  const all = [{ ...content, unlockAfterQuizContentIds: ids }, ...required];
  return computeLocks(all, await passTimes(userId, required.map((r) => r.assessmentId))).get(content.id);
};

module.exports = { computeLocks, passTimes, courseLocks, lessonLock, joinNames };
