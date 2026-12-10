const prisma = require('../config/database');
const cache = require('../config/cache');
const { getActiveEnrollment, recomputeCourseProgress } = require('../services/progress');
const { logActivity } = require('./auditController');
const { lessonLock } = require('../services/prerequisites');
const {
  uploadToS3, generateS3Key, deleteFromS3, getPresignedUploadUrl, getPresignedDownloadUrl,
  isAwsConfigured, createMultipartUpload, getUploadPartUrl, abortMultipartUpload,
  getCloudFrontUrl,
} = require('../config/aws');
const { completeUploadOnce, UploadCompletionError, validParts } = require('../services/multipartCompletion');

const PART_SIZE = 8 * 1024 * 1024;
const LAST_ACCESS_REFRESH_MS = 5 * 60 * 1000;

// What progress tracking needs to know about a lesson. Cached under "courses:", which the course router
// clears after every successful admin change to courses, sections or lessons.
const lessonMetaKey = (id) => `courses:lesson-meta:${id}`;
const loadLessonMeta = async (id) => (await cache.wrap(lessonMetaKey(id), 120, async () => (
  await prisma.content.findUnique({
    where: { id },
    select: { id: true, title: true, type: true, assessmentId: true, unlockAfterQuizContentIds: true, duration: true, isPublished: true, section: { select: { courseId: true, isPublished: true } } },
  })
) || false)) || null;

// POST /api/admin/courses/:courseId/sections
const createSection = async (req, res) => {
  try {
    const { courseId } = req.params;
    const { title, description } = req.body;

    const lastSection = await prisma.section.findFirst({
      where: { courseId },
      orderBy: { order: 'desc' },
    });

    const section = await prisma.section.create({
      data: {
        title,
        description,
        courseId,
        isPublished: true,
        order: (lastSection?.order ?? -1) + 1,
      },
      include: { contents: true },
    });

    res.status(201).json({ success: true, data: section });
  } catch (error) {
    console.error('Create section error:', error);
    res.status(500).json({ success: false, message: 'Failed to create section.' });
  }
};

// PUT /api/admin/sections/:id
const updateSection = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, isPublished } = req.body;

    const section = await prisma.section.update({
      where: { id },
      data: { title, description, isPublished },
    });

    res.json({ success: true, data: section });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update section.' });
  }
};

// DELETE /api/admin/sections/:id
const deleteSection = async (req, res) => {
  try {
    const { id } = req.params;
    const section = await prisma.section.findUnique({
      where: { id },
      select: { courseId: true },
    });
    await prisma.section.delete({ where: { id } });
    if (section?.courseId) {
      await updateCourseStats(section.courseId);
    }
    res.json({ success: true, message: 'Section deleted.' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to delete section.' });
  }
};

// PUT /api/admin/courses/:courseId/sections/reorder
const reorderSections = async (req, res) => {
  try {
    const { sections } = req.body; // Array of { id, order }
    await Promise.all(
      sections.map(({ id, order }) =>
        prisma.section.update({ where: { id }, data: { order } })
      )
    );
    res.json({ success: true, message: 'Sections reordered.' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to reorder sections.' });
  }
};

// PUT /api/admin/sections/:sectionId/contents/reorder  { ids: [contentId, ...] } — the section's lessons in their new order
const reorderContents = async (req, res) => {
  try {
    const { sectionId } = req.params;
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : [];
    const existing = await prisma.content.findMany({ where: { sectionId }, select: { id: true } });
    const known = new Set(existing.map((c) => c.id));
    if (!ids.length || ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
      return res.status(400).json({ success: false, message: 'Send every lesson of this section exactly once.' });
    }
    await prisma.$transaction(ids.map((id, order) => prisma.content.update({ where: { id }, data: { order } })));
    res.json({ success: true, message: 'Lessons reordered.' });
  } catch (error) {
    console.error('reorderContents error:', error);
    res.status(500).json({ success: false, message: 'Failed to reorder lessons.' });
  }
};

const updateCourseStats = async (courseId) => {
  if (!courseId) return;
  try {
    const contents = await prisma.content.findMany({
      where: { section: { courseId } },
      select: { duration: true },
    });
    const totalLessons = contents.length;
    const totalDuration = contents.reduce((acc, c) => acc + (c.duration || 0), 0);
    await prisma.course.update({
      where: { id: courseId },
      data: { totalLessons, totalDuration },
    });
  } catch (err) {
    console.error('Error updating course stats:', err);
  }
};

// PUT /api/admin/contents/:id/move  { sectionId, index } — move a lesson to any position in any section of
// the same course. The lesson row is kept, so its uploaded file, quiz link and learner progress move with it.
const moveContent = async (req, res) => {
  try {
    const { id } = req.params;
    const targetSectionId = String(req.body.sectionId || '');
    const content = await prisma.content.findUnique({ where: { id }, select: { id: true, sectionId: true, section: { select: { courseId: true } } } });
    if (!content) return res.status(404).json({ success: false, message: 'Lesson not found.' });
    const target = await prisma.section.findUnique({ where: { id: targetSectionId }, select: { id: true, courseId: true } });
    if (!target || target.courseId !== content.section.courseId) {
      return res.status(400).json({ success: false, message: 'Lessons can only move to a section of the same course.' });
    }
    const siblings = await prisma.content.findMany({
      where: { sectionId: target.id, id: { not: id } }, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }], select: { id: true },
    });
    const index = Math.max(0, Math.min(siblings.length, Number.isInteger(req.body.index) ? req.body.index : siblings.length));
    const ordered = siblings.map((s) => s.id);
    ordered.splice(index, 0, id);
    const ops = ordered.map((cid, order) => prisma.content.update({ where: { id: cid }, data: cid === id ? { order, sectionId: target.id } : { order } }));
    // Close the gap left in the old section
    if (content.sectionId !== target.id) {
      const old = await prisma.content.findMany({ where: { sectionId: content.sectionId, id: { not: id } }, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }], select: { id: true } });
      old.forEach((s, order) => ops.push(prisma.content.update({ where: { id: s.id }, data: { order } })));
    }
    await prisma.$transaction(ops);
    res.json({ success: true, message: 'Lesson moved.' });
  } catch (error) {
    console.error('moveContent error:', error);
    res.status(500).json({ success: false, message: 'Failed to move lesson.' });
  }
};

// POST /api/admin/sections/:sectionId/contents
const createContent = async (req, res) => {
  try {
    const { sectionId } = req.params;
    const { title, type, description, externalUrl, isFree, assessmentId } = req.body;

    if (type === 'QUIZ') {
      if (!assessmentId) return res.status(400).json({ success: false, message: 'Select a quiz.' });
      const quiz = await prisma.assessment.findUnique({ where: { id: assessmentId }, select: { id: true } });
      if (!quiz) return res.status(400).json({ success: false, message: 'Quiz not found.' });
    }

    const section = await prisma.section.findUnique({
      where: { id: sectionId },
      select: { courseId: true },
    });

    const lastContent = await prisma.content.findFirst({
      where: { sectionId },
      orderBy: { order: 'desc' },
    });

    const content = await prisma.content.create({
      data: {
        title,
        type,
        description,
        externalUrl,
        assessmentId: type === 'QUIZ' ? assessmentId : null,
        isFree: isFree === true || isFree === 'true',
        isPublished: true,
        sectionId,
        order: (lastContent?.order ?? -1) + 1,
        // Assignment lessons get their settings row with the default marking scheme
        ...(type === 'ASSIGNMENT' && { assignment: { create: { publishedAt: new Date() } } }),
      },
    });

    if (section?.courseId) {
      await updateCourseStats(section.courseId);
    }

    res.status(201).json({ success: true, data: content });
  } catch (error) {
    console.error('Create content error:', error);
    res.status(500).json({ success: false, message: 'Failed to create content.' });
  }
};

// POST /api/admin/contents/:id/upload - Upload file (video/doc) to S3
const uploadContent = async (req, res) => {
  try {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded.' });

    const content = await prisma.content.findUnique({ where: { id } });
    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });

    // Delete old file if exists
    if (content.s3Key) {
      await deleteFromS3(content.s3Key).catch(console.error);
    }

    const folder = content.type === 'VIDEO' ? 'videos' : 'documents';
    const key = generateS3Key(`courses/${folder}`, req.file.originalname);
    const { cloudFrontUrl, s3Key } = await uploadToS3(req.file.buffer, key, req.file.mimetype);

    // Verify content record still exists after file upload completes
    const contentCheck = await prisma.content.findUnique({ where: { id } });
    if (!contentCheck) {
      console.warn(`[Upload] Lesson with ID ${id} was deleted during the upload.`);
      await deleteFromS3(s3Key).catch(console.error);
      return res.status(404).json({
        success: false,
        message: 'The lesson was deleted before the upload finished. Please add the lesson again and re-upload.',
      });
    }

    let updated;
    try {
      updated = await prisma.content.update({
        where: { id },
        data: {
          s3Key,
          cloudFrontUrl,
          fileSize: req.file.size,
          mimeType: req.file.mimetype,
          isPublished: true,
        },
      });
    } catch (updateErr) {
      if (updateErr.code === 'P2025') {
        await deleteFromS3(s3Key).catch(console.error);
        return res.status(404).json({
          success: false,
          message: 'The lesson record was removed during the upload.',
        });
      }
      throw updateErr;
    }

    // Update course total duration for videos (a replaced video never keeps the previous file's length)
    if (content.type === 'VIDEO') {
      const duration = parseUploadDuration(req.body.duration);
      await prisma.content.update({ where: { id }, data: { duration } });

      // Recalculate course total duration
      const sectionWithCourse = await prisma.section.findUnique({
        where: { id: content.sectionId },
        select: { courseId: true },
      });
      if (sectionWithCourse) {
        const totalDuration = await prisma.content.aggregate({
          where: {
            section: { courseId: sectionWithCourse.courseId },
            type: 'VIDEO',
          },
          _sum: { duration: true },
        });
        await prisma.course.update({
          where: { id: sectionWithCourse.courseId },
          data: { totalDuration: totalDuration._sum.duration || 0 },
        });
      }
    }

    res.json({ success: true, data: { ...updated, cloudFrontUrl } });
  } catch (error) {
    console.error('Upload content error:', error);
    res.status(500).json({ success: false, message: 'Failed to upload content.' });
  }
};

// GET /api/admin/contents/:id/presigned-url - For direct client-to-S3 upload
const getPresignedUrl = async (req, res) => {
  try {
    const { id } = req.params;
    const { contentType, fileName } = req.query;

    const content = await prisma.content.findUnique({ where: { id } });
    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });

    const folder = content.type === 'VIDEO' ? 'videos' : 'documents';
    const key = generateS3Key(`courses/${folder}`, fileName || 'file');
    const presignedUrl = await getPresignedUploadUrl(key, contentType);

    res.json({
      success: true,
      data: { presignedUrl, key, cloudFrontUrl: getCloudFrontUrl(key) },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate presigned URL.' });
  }
};

// A video length sent by the browser at upload: whole seconds, at most 24 h; anything else is ignored
const parseUploadDuration = (value) => {
  const seconds = Math.round(Number(value));
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 24 * 60 * 60 ? seconds : null;
};

const persistContentFile = async (id, { s3Key, cloudFrontUrl, fileSize, mimeType, duration }) => {
  // Read again (not reused from before the upload finished): a parallel request may have saved it meanwhile
  const content = await prisma.content.findUnique({ where: { id } });
  if (!content) {
    await deleteFromS3(s3Key).catch(() => {});
    return null;
  }
  if (content.s3Key && content.s3Key !== s3Key) {
    await deleteFromS3(content.s3Key).catch(() => {});
  }

  const updated = await prisma.content.update({
    where: { id },
    data: {
      s3Key,
      cloudFrontUrl,
      fileSize: fileSize ? parseInt(fileSize, 10) : undefined,
      mimeType,
      isPublished: true,
      // A new video replaces the old one's length; if the browser could not read it, it is set later on
      // first staff playback (as before) rather than keeping the previous file's length
      ...(content.type === 'VIDEO' ? { duration: parseUploadDuration(duration) } : {}),
    },
  });

  if (content.type === 'VIDEO') {
    const sectionWithCourse = await prisma.section.findUnique({
      where: { id: content.sectionId },
      select: { courseId: true },
    });
    if (sectionWithCourse) {
      await updateCourseStats(sectionWithCourse.courseId);
    }
  }
  return updated;
};

const initContentMultipart = async (req, res) => {
  try {
    const { id } = req.params;
    const { fileName, contentType, fileSize } = req.body;
    const content = await prisma.content.findUnique({ where: { id } });
    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });

    if (!isAwsConfigured()) {
      return res.json({ success: true, data: { mode: 'proxy' } });
    }

    const folder = content.type === 'VIDEO' ? 'videos' : 'documents';
    const key = generateS3Key(`courses/${folder}`, fileName || 'file');
    const uploadId = await createMultipartUpload(key, contentType || 'application/octet-stream');
    const size = parseInt(fileSize, 10) || 0;
    const partCount = Math.max(1, Math.ceil(size / PART_SIZE));
    const partUrls = await Promise.all(
      Array.from({ length: partCount }, (_, i) => getUploadPartUrl(key, uploadId, i + 1))
    );

    res.json({
      success: true,
      data: {
        mode: 'direct',
        uploadId,
        key,
        partSize: PART_SIZE,
        partUrls,
        cloudFrontUrl: getCloudFrontUrl(key),
      },
    });
  } catch (error) {
    // No fallback to sending the file through this server ("proxy" is only for setups without S3): it would
    // hold the whole video in memory, and nginx refuses bodies over 50 MB anyway
    console.error('Init multipart error:', error);
    res.status(503).json({ success: false, message: 'Could not start the upload. Please try again.' });
  }
};

// Videos and documents are uploaded to their own folder; a completion request may only name a key there
const uploadFolder = (content) => `courses/${content.type === 'VIDEO' ? 'videos' : 'documents'}/`;

// Safe to repeat: the browser retries this when it fails or its answer is lost (see services/multipartCompletion)
const completeContentMultipart = async (req, res) => {
  try {
    const { id } = req.params;
    const { uploadId, key, parts, fileSize, mimeType, duration } = req.body;
    if (!uploadId || typeof key !== 'string' || !validParts(parts)) {
      return res.status(400).json({ success: false, message: 'Missing multipart completion data.' });
    }
    const content = await prisma.content.findUnique({ where: { id } });
    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });
    if (!key.startsWith(uploadFolder(content))) {
      return res.status(400).json({ success: false, message: 'Missing multipart completion data.' });
    }
    // A repeat of a completion that was already saved: answer as before, touch nothing
    if (content.s3Key === key) {
      return res.json({ success: true, data: { ...content, cloudFrontUrl: getCloudFrontUrl(key) } });
    }

    const { cloudFrontUrl, s3Key } = await completeUploadOnce({ key, uploadId, parts, expectedSize: fileSize });

    const updated = await persistContentFile(id, { s3Key, cloudFrontUrl, fileSize, mimeType, duration });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'The lesson was deleted before the upload finished.' });
    }
    res.json({ success: true, data: { ...updated, cloudFrontUrl } });
  } catch (error) {
    if (error instanceof UploadCompletionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Complete multipart error:', error);
    res.status(500).json({ success: false, message: 'Failed to complete upload.' });
  }
};

const abortContentMultipart = async (req, res) => {
  try {
    const { uploadId, key } = req.body;
    if (uploadId && key) await abortMultipartUpload(key, uploadId);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to abort upload.' });
  }
};

// PUT /api/admin/contents/:id
const updateContent = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    // Editable lesson fields only (files and quiz links are set by their own endpoints)
    const data = {};
    if (body.title !== undefined) {
      data.title = String(body.title).trim().slice(0, 200);
      if (!data.title) return res.status(400).json({ success: false, message: 'Lesson title is required.' });
    }
    if (body.description !== undefined) data.description = body.description ? String(body.description).slice(0, 5000) : null;
    if (body.externalUrl !== undefined) data.externalUrl = body.externalUrl ? String(body.externalUrl).trim().slice(0, 2000) : null;
    if (body.isFree !== undefined) data.isFree = body.isFree === true || body.isFree === 'true';
    if (body.isPublished !== undefined) data.isPublished = body.isPublished === true || body.isPublished === 'true';
    if (body.duration !== undefined && Number.isFinite(parseInt(body.duration, 10))) data.duration = Math.max(0, parseInt(body.duration, 10));
    if (body.order !== undefined && Number.isFinite(parseInt(body.order, 10))) data.order = parseInt(body.order, 10);

    if (body.unlockAfterQuizContentIds !== undefined) {
      const current = await prisma.content.findUnique({ where: { id }, select: { section: { select: { courseId: true } } } });
      if (!current) return res.status(404).json({ success: false, message: 'Content not found.' });
      const wanted = [...new Set((Array.isArray(body.unlockAfterQuizContentIds) ? body.unlockAfterQuizContentIds : []).map(String))].filter((x) => x !== id);
      const valid = wanted.length ? await prisma.content.findMany({
        where: { id: { in: wanted }, type: 'QUIZ', assessmentId: { not: null }, section: { courseId: current.section.courseId } },
        select: { id: true },
      }) : [];
      if (valid.length !== wanted.length) return res.status(400).json({ success: false, message: 'Prerequisites must be quiz lessons of this course.' });
      data.unlockAfterQuizContentIds = wanted;
    }

    const content = await prisma.content.update({ where: { id }, data });
    // The submission window of an assignment can only start once it is published
    if (content.type === 'ASSIGNMENT' && content.isPublished) {
      await prisma.assignmentConfig.updateMany({ where: { contentId: id, publishedAt: null }, data: { publishedAt: new Date() } });
    }

    const section = await prisma.section.findUnique({
      where: { id: content.sectionId },
      select: { courseId: true },
    });
    if (section?.courseId) {
      await updateCourseStats(section.courseId);
    }

    res.json({ success: true, data: content });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update content.' });
  }
};

// DELETE /api/admin/contents/:id
const deleteContent = async (req, res) => {
  try {
    const { id } = req.params;
    const content = await prisma.content.findUnique({
      where: { id },
      include: { section: { select: { courseId: true } } },
    });
    if (content?.s3Key) {
      await deleteFromS3(content.s3Key).catch(console.error);
    }
    await prisma.content.delete({ where: { id } });
    if (content?.section?.courseId) {
      await updateCourseStats(content.section.courseId);
    }
    res.json({ success: true, message: 'Content deleted.' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to delete content.' });
  }
};

// GET /api/student/contents/:id - Get content for an enrolled student (or a free preview)
const getContentForStudent = async (req, res) => {
  try {
    const { id } = req.params;
    const content = await prisma.content.findUnique({
      where: { id },
      include: { section: { select: { courseId: true, isPublished: true, course: { select: { status: true } } } } },
    });

    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });

    const isAdmin = req.user.role === 'ADMIN';
    // Learners never see draft lessons, draft sections or unpublished courses
    if (!isAdmin && (!content.isPublished || !content.section.isPublished || content.section.course.status !== 'PUBLISHED')) {
      return res.status(404).json({ success: false, message: 'Content not found.' });
    }

    if (!isAdmin && !content.isFree) {
      const enrollment = await getActiveEnrollment(req.user.id, content.section.courseId);
      if (!enrollment) {
        return res.status(403).json({ success: false, message: 'You are not enrolled in this course.' });
      }
    }

    if (!isAdmin) {
      const lock = await lessonLock(req.user.id, content);
      if (lock.locked) return res.status(403).json({ success: false, message: lock.reason, locked: true });
    }

    // Short-lived signed URL; the player asks again if it expires mid-session
    let streamUrl = content.cloudFrontUrl;
    if (content.s3Key) {
      try {
        streamUrl = await getPresignedDownloadUrl(content.s3Key, 3600);
      } catch (err) {
        console.warn('Could not generate presigned download URL, using cloudFrontUrl:', err.message);
      }
    }

    const { s3Key, section, ...safe } = content;
    if (!isAdmin) logActivity(req, 'LESSON_OPENED', { targetId: content.id, targetType: 'content', lesson: content.title, type: content.type, courseId: section.courseId });
    res.json({ success: true, data: { ...safe, courseId: section.courseId, cloudFrontUrl: streamUrl } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to get content.' });
  }
};

// POST /api/student/contents/:id/progress
// Records watch position for enrolled learners. Quiz lessons can only be completed by passing the quiz.
const updateProgress = async (req, res) => {
  try {
    const { id } = req.params;
    const watchedSeconds = Number.isFinite(Number(req.body.watchedSeconds)) ? Math.max(0, Math.floor(Number(req.body.watchedSeconds))) : undefined;
    const lastPosition = Number.isFinite(Number(req.body.lastPosition)) ? Math.max(0, Math.floor(Number(req.body.lastPosition))) : undefined;
    const isCompleted = req.body.isCompleted;

    const content = await loadLessonMeta(id);
    if (!content || !content.isPublished || !content.section.isPublished) {
      return res.status(404).json({ success: false, message: 'Content not found.' });
    }
    const courseId = content.section.courseId;

    // Independent reads: one round trip instead of two
    const [enrollment, existing] = await Promise.all([
      getActiveEnrollment(req.user.id, courseId),
      prisma.contentProgress.findUnique({ where: { userId_contentId: { userId: req.user.id, contentId: id } } }),
    ]);
    if (!enrollment) {
      return res.status(403).json({ success: false, message: 'Enroll in this course to track progress.' });
    }

    if (isCompleted === true && content.type === 'QUIZ') {
      return res.status(400).json({ success: false, message: 'Pass the quiz to complete this lesson.' });
    }
    if (isCompleted === true && content.type === 'ASSIGNMENT') {
      return res.status(400).json({ success: false, message: 'This lesson is completed when your assignment is marked as achieved.' });
    }
    if (content.unlockAfterQuizContentIds && content.unlockAfterQuizContentIds.length) {
      const lock = await lessonLock(req.user.id, content);
      if (lock.locked) return res.status(403).json({ success: false, message: lock.reason, locked: true });
    }

    // Never decrement watchedSeconds, and never beyond the lesson length
    const cap = content.duration && content.duration > 0 ? content.duration : Number.MAX_SAFE_INTEGER;
    const newWatched = watchedSeconds !== undefined ? Math.min(cap, Math.max(watchedSeconds, existing?.watchedSeconds || 0)) : undefined;

    // "Last active" is shown to staff at minute granularity: refresh it at most every few minutes,
    // not on every 30-second heartbeat, and alongside the progress write rather than after it
    const touchEnrollment = () => {
      const last = enrollment.lastAccessedAt ? new Date(enrollment.lastAccessedAt).getTime() : 0;
      if (Date.now() - last < LAST_ACCESS_REFRESH_MS) return null;
      return prisma.enrollment.update({ where: { id: enrollment.id }, data: { lastAccessedAt: new Date() } });
    };

    const upsert = prisma.contentProgress.upsert({
      where: { userId_contentId: { userId: req.user.id, contentId: id } },
      update: {
        ...(newWatched !== undefined && { watchedSeconds: newWatched }),
        ...(lastPosition !== undefined && { lastPosition: Math.min(cap, lastPosition) }),
        ...(isCompleted === true && !existing?.isCompleted && { isCompleted: true, completedAt: new Date() }),
        ...(isCompleted === false && existing?.isCompleted && { isCompleted: false, completedAt: null }),
      },
      create: {
        userId: req.user.id,
        contentId: id,
        watchedSeconds: newWatched || 0,
        lastPosition: lastPosition !== undefined ? Math.min(cap, lastPosition) : 0,
        isCompleted: isCompleted === true,
        completedAt: isCompleted === true ? new Date() : null,
      },
    });

    // Completion state changed → recompute course progress (may complete the course and issue the certificate;
    // it also refreshes lastAccessedAt)
    const completionChanged = isCompleted !== undefined && Boolean(existing?.isCompleted) !== (isCompleted === true);
    const [progress] = await Promise.all([upsert, completionChanged ? null : touchEnrollment()]);
    const course = completionChanged ? await recomputeCourseProgress(req.user.id, courseId) : null;
    if (completionChanged) {
      logActivity(req, isCompleted === true ? 'LESSON_COMPLETED' : 'LESSON_UNMARKED', {
        targetId: id, targetType: 'content', type: content.type, courseId,
        ...(course?.certificate && { certificateIssued: true }),
      });
    }

    res.json({
      success: true,
      data: {
        ...progress,
        ...(course && { courseProgress: course.progressPercent, courseCompleted: course.completed, certificateIssued: Boolean(course.certificate) }),
      },
    });
  } catch (error) {
    console.error('Update progress error:', error);
    res.status(500).json({ success: false, message: 'Failed to update progress.' });
  }
};

// POST /api/courses/content/:id/duration - Sync video duration
const syncContentDuration = async (req, res) => {
  try {
    const { id } = req.params;
    const { duration } = req.body;
    if (!duration || isNaN(duration)) {
      return res.status(400).json({ success: false, message: 'Valid duration in seconds required.' });
    }
    const content = await prisma.content.findUnique({
      where: { id },
      include: { section: { select: { courseId: true } } },
    });
    if (!content) return res.status(404).json({ success: false, message: 'Content not found.' });

    await prisma.content.update({
      where: { id },
      data: { duration: Math.round(Number(duration)) },
    });
    // This route is outside /admin, so the router's cache clearing does not run: drop the cached length here
    cache.del(lessonMetaKey(id));
    if (content.section?.courseId) {
      await updateCourseStats(content.section.courseId);
    }
    res.json({ success: true, message: 'Duration synced.' });
  } catch (err) {
    console.error('Error syncing duration:', err);
    res.status(500).json({ success: false, message: 'Failed to sync duration.' });
  }
};

module.exports = {
  createSection, updateSection, deleteSection, reorderSections, reorderContents, moveContent,
  createContent, uploadContent, getPresignedUrl, updateContent, deleteContent,
  getContentForStudent, updateProgress, syncContentDuration,
  initContentMultipart, completeContentMultipart, abortContentMultipart,
};
