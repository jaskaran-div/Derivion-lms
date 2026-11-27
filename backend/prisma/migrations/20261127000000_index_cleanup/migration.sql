-- Index cleanup (no table data is changed).
--
-- 1. Drop indexes that duplicate one PostgreSQL already keeps: a column with @unique has its own unique
--    index, and a composite unique index (a, b) already serves lookups on a alone. The duplicates only
--    cost extra work on every insert/update and extra memory.
-- 2. Add the two foreign-key indexes that were missing: progress rows by lesson (lesson delete cascades,
--    per-lesson completion stats) and quiz attempts by quiz (attempt lists and quiz analytics).
--
-- Rollback: recreate any dropped index with CREATE INDEX "<name>" ON "<table>"("<column>");

DROP INDEX IF EXISTS "schools_code_idx";                         -- schools_code_key
DROP INDEX IF EXISTS "school_memberships_schoolId_idx";          -- school_memberships_schoolId_userId_key
DROP INDEX IF EXISTS "student_batches_classId_idx";              -- student_batches_classId_studentId_key
DROP INDEX IF EXISTS "teacher_class_assignments_teacherId_idx";  -- teacher_class_assignments_teacherId_classId_key
DROP INDEX IF EXISTS "school_course_assignments_schoolId_idx";   -- school_course_assignments_schoolId_courseId_key
DROP INDEX IF EXISTS "class_course_assignments_classId_idx";     -- class_course_assignments_classId_courseId_key
DROP INDEX IF EXISTS "users_email_idx";                          -- users_email_key
DROP INDEX IF EXISTS "users_username_idx";                       -- users_username_key
DROP INDEX IF EXISTS "revoked_tokens_tokenHash_idx";             -- revoked_tokens_tokenHash_key
DROP INDEX IF EXISTS "courses_slug_idx";                         -- courses_slug_key
DROP INDEX IF EXISTS "enrollments_userId_idx";                   -- enrollments_userId_courseId_key
DROP INDEX IF EXISTS "content_progress_userId_idx";              -- content_progress_userId_contentId_key
DROP INDEX IF EXISTS "certificates_certificateId_idx";           -- certificates_certificateId_key

CREATE INDEX IF NOT EXISTS "content_progress_contentId_idx" ON "content_progress"("contentId");
CREATE INDEX IF NOT EXISTS "assessment_attempts_assessmentId_idx" ON "assessment_attempts"("assessmentId");
