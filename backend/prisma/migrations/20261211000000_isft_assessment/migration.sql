-- AlterTable
ALTER TABLE "assessment_attempts" ADD COLUMN     "currentIndex" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "currentShownAt" TIMESTAMP(3),
ADD COLUMN     "declarationAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "ipAddress" TEXT,
ADD COLUMN     "isDrawn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "questionTimes" JSONB,
ADD COLUMN     "submitIp" TEXT,
ADD COLUMN     "userAgent" TEXT;

-- AlterTable
ALTER TABLE "assessments" ADD COLUMN     "cooldownDaysAfterFinalFail" INTEGER,
ADD COLUMN     "declarationText" TEXT,
ADD COLUMN     "minHoursBetweenAttempts" INTEGER,
ADD COLUMN     "oneQuestionAtATime" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "questionsPerAttempt" INTEGER,
ADD COLUMN     "requireDeclaration" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "spreadAcrossTags" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "contents" ADD COLUMN     "unlockAfterQuizContentIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "questions" ADD COLUMN     "tag" TEXT;

-- CreateTable
CREATE TABLE "assignment_configs" (
    "id" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "instructions" TEXT,
    "allowedTypes" TEXT[] DEFAULT ARRAY['pdf', 'docx']::TEXT[],
    "maxSizeMb" INTEGER NOT NULL DEFAULT 20,
    "windowDays" INTEGER NOT NULL DEFAULT 14,
    "declarationText" TEXT,
    "taskCount" INTEGER NOT NULL DEFAULT 12,
    "maxMarksPerTask" INTEGER NOT NULL DEFAULT 5,
    "minMarksPerTask" INTEGER NOT NULL DEFAULT 3,
    "gradeBands" JSONB,
    "autoAssignVersion" BOOLEAN NOT NULL DEFAULT true,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assignment_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignment_briefs" (
    "id" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSize" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assignment_briefs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignment_submissions" (
    "id" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "s3Key" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSize" INTEGER,
    "mimeType" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadlineAt" TIMESTAMP(3),
    "isLate" BOOLEAN NOT NULL DEFAULT false,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "declarationAcceptedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "marks" JSONB,
    "totalMarks" INTEGER,
    "grade" TEXT,
    "feedback" TEXT,
    "markedById" TEXT,
    "markedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "assignment_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignment_extensions" (
    "id" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "extraDays" INTEGER NOT NULL,
    "reason" TEXT,
    "grantedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assignment_extensions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "assignment_configs_contentId_key" ON "assignment_configs"("contentId");

-- CreateIndex
CREATE UNIQUE INDEX "assignment_briefs_contentId_versionNo_key" ON "assignment_briefs"("contentId", "versionNo");

-- CreateIndex
CREATE INDEX "assignment_submissions_contentId_status_idx" ON "assignment_submissions"("contentId", "status");

-- CreateIndex
CREATE INDEX "assignment_submissions_userId_idx" ON "assignment_submissions"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "assignment_submissions_contentId_userId_attemptNo_key" ON "assignment_submissions"("contentId", "userId", "attemptNo");

-- CreateIndex
CREATE UNIQUE INDEX "assignment_extensions_contentId_userId_key" ON "assignment_extensions"("contentId", "userId");

-- AddForeignKey
ALTER TABLE "assignment_configs" ADD CONSTRAINT "assignment_configs_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "contents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_briefs" ADD CONSTRAINT "assignment_briefs_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "contents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "contents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_submissions" ADD CONSTRAINT "assignment_submissions_markedById_fkey" FOREIGN KEY ("markedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_extensions" ADD CONSTRAINT "assignment_extensions_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "contents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assignment_extensions" ADD CONSTRAINT "assignment_extensions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

