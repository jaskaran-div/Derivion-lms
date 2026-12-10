/**
 * Assignment lessons: the learner downloads their allocated brief, uploads one file inside the
 * submission window, and an assessor marks it per task. Every rule is enforced here.
 */
const crypto = require('crypto');
const prisma = require('../config/database');
const { uploadToS3, deleteFromS3, getPresignedDownloadUrl, isAwsConfigured } = require('../config/aws');
const { getActiveEnrollment, markLessonComplete } = require('../services/progress');
const { notifyUser } = require('../services/notify');
const { lessonLock } = require('../services/prerequisites');
const rules = require('../services/assignmentRules');

const toInt = (v, fallback) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? fallback : n;
};
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const clientIp = (req) => String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 64) || null;
const clientAgent = (req) => String(req.headers['user-agent'] || '').slice(0, 500) || null;
const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
  txt: 'text/plain',
};
const ALLOWED_TYPE_CHOICES = Object.keys(MIME);
const DEFAULT_DECLARATION = 'I confirm that this assignment is my own work and that I have acknowledged all sources I used.';
const fileKey = (folder, ext) => `${folder}/${crypto.randomUUID()}${ext ? `.${ext}` : ''}`;

class StorageError extends Error {}
// Learner work and briefs stay private: when S3 is configured but the upload fails, refuse rather than
// fall back to the public local uploads folder
const storePrivate = async (buffer, key, contentType) => {
  const up = await uploadToS3(buffer, key, contentType);
  if (isAwsConfigured() && String(up.s3Key).startsWith('local://')) {
    await deleteFromS3(up.s3Key).catch(() => {});
    throw new StorageError('File storage is unavailable. Please try again in a few minutes.');
  }
  return up.s3Key;
};

const loadAssignment = (contentId) => prisma.content.findUnique({
  where: { id: contentId },
  include: {
    assignment: true,
    briefs: { orderBy: { versionNo: 'asc' } },
    section: { select: { courseId: true, isPublished: true, course: { select: { id: true, title: true, slug: true, status: true } } } },
  },
});

// Settings row, created with defaults when missing
const ensureConfig = async (content) => content.assignment
  || prisma.assignmentConfig.upsert({ where: { contentId: content.id }, update: {}, create: { contentId: content.id, publishedAt: content.isPublished ? new Date() : null } });

const configView = (c) => ({
  instructions: c.instructions || '',
  allowedTypes: c.allowedTypes && c.allowedTypes.length ? c.allowedTypes : ['pdf', 'docx'],
  maxSizeMb: c.maxSizeMb,
  windowDays: c.windowDays,
  declarationText: c.declarationText || DEFAULT_DECLARATION,
  taskCount: c.taskCount,
  maxMarksPerTask: c.maxMarksPerTask,
  minMarksPerTask: c.minMarksPerTask,
  gradeBands: rules.normaliseBands(c.gradeBands),
  autoAssignVersion: c.autoAssignVersion,
});

// ==================== ADMIN ====================

// GET /api/courses/admin/contents/:id/assignment
const adminGetAssignment = async (req, res) => {
  try {
    const content = await loadAssignment(req.params.id);
    if (!content || content.type !== 'ASSIGNMENT') return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const config = await ensureConfig(content);
    res.json({
      success: true,
      data: {
        id: content.id, title: content.title, course: content.section.course,
        ...configView(config),
        briefs: content.briefs.map((b) => ({ id: b.id, versionNo: b.versionNo, label: b.label, fileName: b.fileName, fileSize: b.fileSize })),
        allowedTypeChoices: ALLOWED_TYPE_CHOICES,
      },
    });
  } catch (error) {
    console.error('adminGetAssignment error:', error);
    res.status(500).json({ success: false, message: 'Failed to load assignment.' });
  }
};

// PUT /api/courses/admin/contents/:id/assignment
const adminUpdateAssignment = async (req, res) => {
  try {
    const content = await loadAssignment(req.params.id);
    if (!content || content.type !== 'ASSIGNMENT') return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const b = req.body || {};
    const data = {};
    if (b.instructions !== undefined) data.instructions = b.instructions ? String(b.instructions).slice(0, 20000) : null;
    if (b.allowedTypes !== undefined) {
      const types = [...new Set((Array.isArray(b.allowedTypes) ? b.allowedTypes : []).map((t) => String(t).toLowerCase().replace(/^\./, '')))];
      if (!types.length || types.some((t) => !ALLOWED_TYPE_CHOICES.includes(t))) {
        return res.status(400).json({ success: false, message: `Allowed file types must be chosen from: ${ALLOWED_TYPE_CHOICES.join(', ')}.` });
      }
      data.allowedTypes = types;
    }
    if (b.maxSizeMb !== undefined) data.maxSizeMb = clamp(toInt(b.maxSizeMb, 20), 1, 50);
    if (b.windowDays !== undefined) data.windowDays = clamp(toInt(b.windowDays, 14), 1, 365);
    if (b.declarationText !== undefined) data.declarationText = b.declarationText ? String(b.declarationText).trim().slice(0, 2000) || null : null;
    if (b.taskCount !== undefined) data.taskCount = clamp(toInt(b.taskCount, 12), 1, 50);
    if (b.maxMarksPerTask !== undefined) data.maxMarksPerTask = clamp(toInt(b.maxMarksPerTask, 5), 1, 100);
    if (b.minMarksPerTask !== undefined) data.minMarksPerTask = clamp(toInt(b.minMarksPerTask, 3), 0, 100);
    if (b.autoAssignVersion !== undefined) data.autoAssignVersion = !!b.autoAssignVersion;
    if (b.gradeBands !== undefined) {
      const bands = rules.normaliseBands(b.gradeBands);
      if (!bands.length) return res.status(400).json({ success: false, message: 'Add at least one grade band.' });
      if (bands.some((x) => x.grade.toLowerCase() === rules.NOT_YET_MET.toLowerCase())) {
        return res.status(400).json({ success: false, message: '"Not yet met" is applied automatically below the lowest band.' });
      }
      data.gradeBands = bands;
    }
    const merged = { ...configView(await ensureConfig(content)), ...data };
    if (merged.minMarksPerTask > merged.maxMarksPerTask) {
      return res.status(400).json({ success: false, message: 'The per-task minimum cannot be higher than the maximum marks per task.' });
    }
    // Marking schemes change only while nothing has been marked under them
    if (['taskCount', 'maxMarksPerTask'].some((k) => data[k] !== undefined && data[k] !== content.assignment?.[k])) {
      const marked = await prisma.assignmentSubmission.count({ where: { contentId: content.id, marks: { not: null } } });
      if (marked) return res.status(400).json({ success: false, message: 'Tasks and marks per task cannot change after marking has started.' });
    }
    const config = await prisma.assignmentConfig.update({ where: { contentId: content.id }, data });
    res.json({ success: true, data: configView(config) });
  } catch (error) {
    console.error('adminUpdateAssignment error:', error);
    res.status(500).json({ success: false, message: 'Failed to save assignment settings.' });
  }
};

// POST /api/courses/admin/contents/:id/assignment/briefs  (multipart "file": PDF, label)
const adminAddBrief = async (req, res) => {
  try {
    const content = await loadAssignment(req.params.id);
    if (!content || content.type !== 'ASSIGNMENT') return res.status(404).json({ success: false, message: 'Assignment not found.' });
    if (!req.file) return res.status(400).json({ success: false, message: 'Choose a PDF brief.' });
    if (rules.fileExtension(req.file.originalname) !== 'pdf') return res.status(400).json({ success: false, message: 'Briefs must be PDF files.' });
    const versionNo = (content.briefs.length ? Math.max(...content.briefs.map((x) => x.versionNo)) : 0) + 1;
    const label = String(req.body.label || '').trim().slice(0, 100) || `Version ${versionNo}`;
    const key = await storePrivate(req.file.buffer, fileKey(`assignments/briefs/${content.id}`, 'pdf'), 'application/pdf');
    try {
      const brief = await prisma.assignmentBrief.create({
        data: { contentId: content.id, versionNo, label, s3Key: key, fileName: req.file.originalname.slice(0, 200), fileSize: req.file.size },
      });
      res.status(201).json({ success: true, data: { id: brief.id, versionNo, label, fileName: brief.fileName, fileSize: brief.fileSize } });
    } catch (e) {
      await deleteFromS3(key).catch(() => {});
      if (e.code === 'P2002') return res.status(409).json({ success: false, message: 'Another brief was added at the same time. Try again.' });
      throw e;
    }
  } catch (error) {
    if (error instanceof StorageError) return res.status(503).json({ success: false, message: error.message });
    console.error('adminAddBrief error:', error);
    res.status(500).json({ success: false, message: 'Failed to upload the brief.' });
  }
};

// PUT /api/courses/admin/assignment-briefs/:briefId  { label }
const adminRenameBrief = async (req, res) => {
  try {
    const label = String(req.body.label || '').trim().slice(0, 100);
    if (!label) return res.status(400).json({ success: false, message: 'Label is required.' });
    const brief = await prisma.assignmentBrief.update({ where: { id: req.params.briefId }, data: { label } });
    res.json({ success: true, data: { id: brief.id, label: brief.label } });
  } catch (error) {
    if (error.code === 'P2025') return res.status(404).json({ success: false, message: 'Brief not found.' });
    res.status(500).json({ success: false, message: 'Failed to rename the brief.' });
  }
};

// DELETE /api/courses/admin/assignment-briefs/:briefId — only while no learner has been given that version
const adminDeleteBrief = async (req, res) => {
  try {
    const brief = await prisma.assignmentBrief.findUnique({ where: { id: req.params.briefId } });
    if (!brief) return res.status(404).json({ success: false, message: 'Brief not found.' });
    const used = await prisma.assignmentSubmission.count({ where: { contentId: brief.contentId, versionNo: brief.versionNo } });
    if (used) return res.status(400).json({ success: false, message: 'Learners have already submitted against this version, so it is kept.' });
    await prisma.assignmentBrief.delete({ where: { id: brief.id } });
    await deleteFromS3(brief.s3Key).catch(() => {});
    res.json({ success: true, message: 'Brief deleted.' });
  } catch (error) {
    console.error('adminDeleteBrief error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete the brief.' });
  }
};

// GET /api/courses/admin/assignment-briefs/:briefId/file
const adminBriefFile = async (req, res) => {
  try {
    const brief = await prisma.assignmentBrief.findUnique({ where: { id: req.params.briefId } });
    if (!brief) return res.status(404).json({ success: false, message: 'Brief not found.' });
    res.json({ success: true, data: { url: await getPresignedDownloadUrl(brief.s3Key, 600), fileName: brief.fileName } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to open the brief.' });
  }
};

const learnerSelect = { id: true, firstName: true, lastName: true, email: true };
// Learner id shown to assessors (anonymous marking): short and stable
const learnerRef = (userId) => `L-${userId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

const submissionRow = (s) => ({
  id: s.id,
  learnerRef: learnerRef(s.userId),
  userId: s.userId,
  learner: s.user ? { name: `${s.user.firstName} ${s.user.lastName}`.trim(), email: s.user.email } : null,
  attemptNo: s.attemptNo,
  versionNo: s.versionNo,
  fileName: s.fileName,
  fileSize: s.fileSize,
  submittedAt: s.submittedAt,
  deadlineAt: s.deadlineAt,
  isLate: s.isLate,
  status: s.status,
  hasDraft: !s.releasedAt && Array.isArray(s.marks),
  totalMarks: s.totalMarks,
  grade: s.grade,
  releasedAt: s.releasedAt,
});

// GET /api/courses/admin/contents/:id/submissions
const adminListSubmissions = async (req, res) => {
  try {
    const content = await loadAssignment(req.params.id);
    if (!content || content.type !== 'ASSIGNMENT') return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const config = await ensureConfig(content);
    const [submissions, extensions] = await Promise.all([
      prisma.assignmentSubmission.findMany({
        where: { contentId: content.id },
        orderBy: [{ submittedAt: 'desc' }],
        include: { user: { select: learnerSelect } },
      }),
      prisma.assignmentExtension.findMany({ where: { contentId: content.id }, include: { user: { select: learnerSelect } } }),
    ]);
    res.json({
      success: true,
      data: {
        id: content.id, title: content.title, course: content.section.course,
        config: configView(config),
        briefs: content.briefs.map((b) => ({ versionNo: b.versionNo, label: b.label })),
        submissions: submissions.map(submissionRow),
        extensions: extensions.map((e) => ({
          id: e.id, userId: e.userId, learnerRef: learnerRef(e.userId), attemptNo: e.attemptNo, extraDays: e.extraDays, reason: e.reason, createdAt: e.createdAt,
          learner: { name: `${e.user.firstName} ${e.user.lastName}`.trim(), email: e.user.email },
        })),
      },
    });
  } catch (error) {
    console.error('adminListSubmissions error:', error);
    res.status(500).json({ success: false, message: 'Failed to load submissions.' });
  }
};

// GET /api/courses/admin/submissions/:id
const adminGetSubmission = async (req, res) => {
  try {
    const s = await prisma.assignmentSubmission.findUnique({ where: { id: req.params.id }, include: { user: { select: learnerSelect } } });
    if (!s) return res.status(404).json({ success: false, message: 'Submission not found.' });
    const content = await loadAssignment(s.contentId);
    const config = await ensureConfig(content);
    const history = await prisma.assignmentSubmission.findMany({
      where: { contentId: s.contentId, userId: s.userId }, orderBy: { attemptNo: 'asc' },
    });
    res.json({
      success: true,
      data: {
        ...submissionRow(s),
        marks: s.marks, feedback: s.feedback, markedAt: s.markedAt,
        ipAddress: s.ipAddress, userAgent: s.userAgent, declarationAcceptedAt: s.declarationAcceptedAt,
        brief: content.briefs.find((b) => b.versionNo === s.versionNo)?.label || `Version ${s.versionNo}`,
        assignment: { id: content.id, title: content.title, course: content.section.course },
        config: configView(config),
        history: history.map((h) => ({ id: h.id, attemptNo: h.attemptNo, versionNo: h.versionNo, status: h.status, grade: h.grade, totalMarks: h.totalMarks, submittedAt: h.submittedAt, releasedAt: h.releasedAt })),
      },
    });
  } catch (error) {
    console.error('adminGetSubmission error:', error);
    res.status(500).json({ success: false, message: 'Failed to load the submission.' });
  }
};

// GET /api/courses/admin/submissions/:id/file
const adminSubmissionFile = async (req, res) => {
  try {
    const s = await prisma.assignmentSubmission.findUnique({ where: { id: req.params.id } });
    if (!s) return res.status(404).json({ success: false, message: 'Submission not found.' });
    res.json({ success: true, data: { url: await getPresignedDownloadUrl(s.s3Key, 600), fileName: s.fileName } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to open the file.' });
  }
};

// PUT /api/courses/admin/submissions/:id/mark  { marks: [..], feedback, release }
// Save draft keeps the result hidden from the learner; release publishes it and notifies them.
const adminMarkSubmission = async (req, res) => {
  try {
    const s = await prisma.assignmentSubmission.findUnique({ where: { id: req.params.id } });
    if (!s) return res.status(404).json({ success: false, message: 'Submission not found.' });
    if (s.releasedAt) return res.status(400).json({ success: false, message: 'This result has already been released.' });
    const content = await loadAssignment(s.contentId);
    const config = await ensureConfig(content);
    const result = rules.gradeSubmission(req.body.marks, config);
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    const release = req.body.release === true;
    const now = new Date();
    const { count } = await prisma.assignmentSubmission.updateMany({
      where: { id: s.id, releasedAt: null },
      data: {
        marks: result.marks,
        totalMarks: result.total,
        grade: result.grade,
        feedback: req.body.feedback ? String(req.body.feedback).slice(0, 20000) : null,
        markedById: req.user.id,
        markedAt: now,
        ...(release && { releasedAt: now, status: result.passed ? 'MARKED' : 'NOT_YET_MET' }),
      },
    });
    if (!count) return res.status(400).json({ success: false, message: 'This result has already been released.' });

    if (release) {
      if (result.passed) {
        await markLessonComplete(s.userId, s.contentId, content.section.courseId).catch((e) => console.error('assignment completion error:', e.message));
      }
      await notifyUser(s.userId, {
        title: 'Assignment result released',
        message: result.passed
          ? `Your assignment "${content.title}" has been marked: ${result.grade} (${result.total} marks).`
          : `Your assignment "${content.title}" has been marked: ${rules.NOT_YET_MET}. Read the feedback and resubmit.`,
        type: result.passed ? 'SUCCESS' : 'INFO',
        link: `/assignments/${s.contentId}`,
      }, { email: true }).catch((e) => console.error('assignment notify error:', e.message));
    }
    const saved = await prisma.assignmentSubmission.findUnique({ where: { id: s.id } });
    res.json({ success: true, data: { ...submissionRow(saved), marks: saved.marks, feedback: saved.feedback, tasksBelowMinimum: result.tasksBelowMinimum } });
  } catch (error) {
    console.error('adminMarkSubmission error:', error);
    res.status(500).json({ success: false, message: 'Failed to save marks.' });
  }
};

// POST /api/courses/admin/contents/:id/extensions  { userId, extraDays, reason } — one per learner
const adminGrantExtension = async (req, res) => {
  try {
    const content = await loadAssignment(req.params.id);
    if (!content || content.type !== 'ASSIGNMENT') return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const userId = String(req.body.userId || '');
    const extraDays = toInt(req.body.extraDays, rules.MAX_EXTENSION_DAYS);
    if (extraDays < 1 || extraDays > rules.MAX_EXTENSION_DAYS) {
      return res.status(400).json({ success: false, message: `An extension is 1 to ${rules.MAX_EXTENSION_DAYS} days.` });
    }
    const enrolled = await prisma.enrollment.findFirst({ where: { userId, courseId: content.section.courseId }, select: { id: true } });
    if (!enrolled) return res.status(400).json({ success: false, message: 'That learner is not enrolled in this course.' });
    const subs = await prisma.assignmentSubmission.findMany({ where: { contentId: content.id, userId }, select: { attemptNo: true, status: true, releasedAt: true } });
    const next = rules.nextAttempt(subs);
    if (!next.canSubmit) return res.status(400).json({ success: false, message: 'This learner has a submission waiting for marking.' });
    const already = await prisma.assignmentExtension.findUnique({ where: { contentId_userId: { contentId: content.id, userId } }, select: { id: true } });
    if (already) return res.status(409).json({ success: false, message: 'This learner has already had their one-time extension.' });
    try {
      const ext = await prisma.assignmentExtension.create({
        data: { contentId: content.id, userId, attemptNo: next.attemptNo, extraDays, reason: req.body.reason ? String(req.body.reason).slice(0, 500) : null, grantedById: req.user.id },
      });
      await notifyUser(userId, {
        title: 'Assignment deadline extended',
        message: `Your deadline for "${content.title}" has been extended by ${extraDays} day${extraDays === 1 ? '' : 's'}.`,
        link: `/assignments/${content.id}`,
      }).catch(() => {});
      res.status(201).json({ success: true, data: ext });
    } catch (e) {
      if (e.code === 'P2002') return res.status(409).json({ success: false, message: 'This learner has already had their one-time extension.' });
      throw e;
    }
  } catch (error) {
    console.error('adminGrantExtension error:', error);
    res.status(500).json({ success: false, message: 'Failed to grant the extension.' });
  }
};

// GET /api/courses/admin/contents/:id/learners — enrolled learners, for the extension picker
const adminAssignmentLearners = async (req, res) => {
  try {
    const content = await prisma.content.findUnique({ where: { id: req.params.id }, select: { section: { select: { courseId: true } } } });
    if (!content) return res.status(404).json({ success: false, message: 'Assignment not found.' });
    const enrollments = await prisma.enrollment.findMany({
      where: { courseId: content.section.courseId, status: { in: ['ACTIVE', 'COMPLETED'] } },
      select: { user: { select: learnerSelect } },
      orderBy: { enrolledAt: 'asc' },
    });
    res.json({ success: true, data: enrollments.map((e) => ({ userId: e.user.id, learnerRef: learnerRef(e.user.id), name: `${e.user.firstName} ${e.user.lastName}`.trim(), email: e.user.email })) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to load learners.' });
  }
};

// ==================== LEARNER ====================

/**
 * Everything about one learner's position on an assignment, or { status, message } when they may not open it.
 */
const learnerState = async (user, contentId, now = new Date()) => {
  const content = await loadAssignment(contentId);
  if (!content || content.type !== 'ASSIGNMENT') return { status: 404, message: 'Assignment not found.' };
  const isAdmin = user.role === 'ADMIN';
  if (!isAdmin && (!content.isPublished || !content.section.isPublished || content.section.course.status !== 'PUBLISHED')) {
    return { status: 404, message: 'Assignment not found.' };
  }
  const enrollment = isAdmin ? { enrolledAt: now } : await getActiveEnrollment(user.id, content.section.courseId);
  if (!enrollment) return { status: 403, message: 'You are not enrolled in this course.' };
  const lock = isAdmin ? { locked: false, unlockedAt: null } : await lessonLock(user.id, content);
  if (lock.locked) return { status: 403, message: lock.reason, locked: true };

  const config = await ensureConfig(content);
  const [submissions, extension] = await Promise.all([
    prisma.assignmentSubmission.findMany({ where: { contentId, userId: user.id }, orderBy: { attemptNo: 'asc' } }),
    prisma.assignmentExtension.findUnique({ where: { contentId_userId: { contentId, userId: user.id } } }),
  ]);
  const next = rules.nextAttempt(submissions);
  // The window opens when the lesson is available to this learner: enrolled, published, prerequisites passed
  const unlockedAt = new Date(Math.max(
    new Date(enrollment.enrolledAt).getTime(),
    new Date(config.publishedAt || content.createdAt).getTime(),
    lock.unlockedAt ? new Date(lock.unlockedAt).getTime() : 0,
  ));
  const opensAt = next.reopenedAt || unlockedAt;
  const extensionDays = extension && extension.attemptNo === next.attemptNo ? extension.extraDays : 0;
  const window = rules.submissionWindow({ opensAt, windowDays: config.windowDays, extensionDays });
  const versionNo = rules.allocateVersion(next.attemptNo, content.briefs.map((b) => b.versionNo), config.autoAssignVersion);
  const brief = content.briefs.find((b) => b.versionNo === versionNo) || null;
  const timing = rules.submissionTiming(window, now);
  return { content, config, submissions, next, window, extensionDays, versionNo, brief, timing, enrollment };
};

// Learners see marks only once released
const learnerSubmissionView = (s) => ({
  id: s.id,
  attemptNo: s.attemptNo,
  versionNo: s.versionNo,
  fileName: s.fileName,
  submittedAt: s.submittedAt,
  isLate: s.isLate,
  status: s.releasedAt ? s.status : 'SUBMITTED',
  released: Boolean(s.releasedAt),
  ...(s.releasedAt && { marks: s.marks, totalMarks: s.totalMarks, grade: s.grade, feedback: s.feedback, releasedAt: s.releasedAt }),
});

// GET /api/courses/student/assignments/:contentId
const learnerGetAssignment = async (req, res) => {
  try {
    const st = await learnerState(req.user, req.params.contentId);
    if (st.status) return res.status(st.status).json({ success: false, message: st.message, locked: !!st.locked });
    const { content, config, submissions, next, window, extensionDays, brief, timing } = st;
    const cfg = configView(config);
    res.json({
      success: true,
      data: {
        id: content.id,
        title: content.title,
        description: content.description,
        course: content.section.course,
        instructions: cfg.instructions,
        allowedTypes: cfg.allowedTypes,
        maxSizeMb: cfg.maxSizeMb,
        declarationText: cfg.declarationText,
        taskCount: cfg.taskCount,
        maxMarksPerTask: cfg.maxMarksPerTask,
        minMarksPerTask: cfg.minMarksPerTask,
        gradeBands: cfg.gradeBands,
        brief: brief ? { versionNo: brief.versionNo, label: brief.label, fileName: brief.fileName } : null,
        window: { opensAt: window.opensAt, deadline: window.deadline, finalDeadline: window.finalDeadline, extensionDays },
        serverNow: new Date(),
        attemptNo: next.attemptNo,
        canSubmit: next.canSubmit && timing.allowed && Boolean(brief),
        blockedReason: !next.canSubmit ? 'AWAITING_MARKING' : !timing.allowed ? 'DEADLINE_PASSED' : !brief ? 'NO_BRIEF' : null,
        submissions: submissions.map(learnerSubmissionView),
      },
    });
  } catch (error) {
    console.error('learnerGetAssignment error:', error);
    res.status(500).json({ success: false, message: 'Failed to load the assignment.' });
  }
};

// GET /api/courses/student/assignments/:contentId/brief — only the learner's allocated version
const learnerBriefFile = async (req, res) => {
  try {
    const st = await learnerState(req.user, req.params.contentId);
    if (st.status) return res.status(st.status).json({ success: false, message: st.message, locked: !!st.locked });
    // While a submission waits for marking the learner keeps the brief they submitted against
    const waiting = !st.next.canSubmit ? st.next.current : null;
    const brief = waiting ? st.content.briefs.find((b) => b.versionNo === waiting.versionNo) : st.brief;
    if (!brief) return res.status(404).json({ success: false, message: 'The brief has not been uploaded yet.' });
    res.json({ success: true, data: { url: await getPresignedDownloadUrl(brief.s3Key, 600), fileName: brief.fileName, label: brief.label } });
  } catch (error) {
    console.error('learnerBriefFile error:', error);
    res.status(500).json({ success: false, message: 'Failed to open the brief.' });
  }
};

// POST /api/courses/student/assignments/:contentId/submit  (multipart "file", declarationAccepted=true)
const learnerSubmit = async (req, res) => {
  try {
    const st = await learnerState(req.user, req.params.contentId);
    if (st.status) return res.status(st.status).json({ success: false, message: st.message, locked: !!st.locked });
    const { content, config, next, window, versionNo, brief, timing } = st;
    if (!next.canSubmit) return res.status(400).json({ success: false, message: 'Your submission is waiting to be marked.', code: 'AWAITING_MARKING' });
    if (!brief) return res.status(400).json({ success: false, message: 'The brief has not been uploaded yet.', code: 'NO_BRIEF' });
    if (!timing.allowed) return res.status(400).json({ success: false, message: timing.message, code: 'DEADLINE_PASSED' });
    const accepted = req.body.declarationAccepted === true || req.body.declarationAccepted === 'true';
    if (!accepted) return res.status(400).json({ success: false, message: 'Tick the declaration to submit.', code: 'DECLARATION_REQUIRED' });
    const fileError = rules.checkFile(req.file, config);
    if (fileError) return res.status(400).json({ success: false, message: fileError, code: 'INVALID_FILE' });

    const ext = rules.fileExtension(req.file.originalname);
    const key = await storePrivate(req.file.buffer, fileKey(`assignments/submissions/${content.id}/${req.user.id}`, ext), MIME[ext] || req.file.mimetype);
    const now = new Date();
    try {
      const sub = await prisma.assignmentSubmission.create({
        data: {
          contentId: content.id,
          userId: req.user.id,
          attemptNo: next.attemptNo,
          versionNo,
          s3Key: key,
          fileName: req.file.originalname.slice(0, 200),
          fileSize: req.file.size,
          mimeType: MIME[ext] || req.file.mimetype,
          submittedAt: now,
          deadlineAt: window.finalDeadline,
          isLate: timing.late,
          ipAddress: clientIp(req),
          userAgent: clientAgent(req),
          declarationAcceptedAt: now,
        },
      });
      res.status(201).json({ success: true, data: learnerSubmissionView(sub) });
    } catch (e) {
      await deleteFromS3(key).catch(() => {});
      if (e.code === 'P2002') return res.status(409).json({ success: false, message: 'This attempt has already been submitted.' });
      throw e;
    }
  } catch (error) {
    if (error instanceof StorageError) return res.status(503).json({ success: false, message: error.message });
    console.error('learnerSubmit error:', error);
    res.status(500).json({ success: false, message: 'Failed to submit the assignment.' });
  }
};

// GET /api/courses/student/assignment-submissions/:id/file — the learner's own file
const learnerSubmissionFile = async (req, res) => {
  try {
    const s = await prisma.assignmentSubmission.findUnique({ where: { id: req.params.id } });
    if (!s || s.userId !== req.user.id) return res.status(404).json({ success: false, message: 'Submission not found.' });
    res.json({ success: true, data: { url: await getPresignedDownloadUrl(s.s3Key, 600), fileName: s.fileName } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to open the file.' });
  }
};

module.exports = {
  adminGetAssignment, adminUpdateAssignment, adminAddBrief, adminRenameBrief, adminDeleteBrief, adminBriefFile,
  adminListSubmissions, adminGetSubmission, adminSubmissionFile, adminMarkSubmission, adminGrantExtension, adminAssignmentLearners,
  learnerGetAssignment, learnerBriefFile, learnerSubmit, learnerSubmissionFile,
  learnerState, learnerRef,
};
