/**
 * Assignment rules that do not touch the database: marking, grade bands, brief versions and deadlines.
 */

const DAY = 24 * 60 * 60 * 1000;

const DEFAULT_BANDS = [
  { grade: 'Distinction', min: 51 },
  { grade: 'Merit', min: 45 },
  { grade: 'Pass', min: 42 },
];
const NOT_YET_MET = 'Not yet met';
const MAX_EXTENSION_DAYS = 7;

const normaliseBands = (bands) => {
  const list = Array.isArray(bands) && bands.length ? bands : DEFAULT_BANDS;
  return list
    .map((b) => ({ grade: String(b.grade || '').trim(), min: Number(b.min) }))
    .filter((b) => b.grade && Number.isFinite(b.min))
    .sort((a, b) => b.min - a.min);
};

/**
 * Validate marks and work out total and grade.
 * Any task below the per-task minimum makes the result Not yet met, whatever the total.
 * Returns { error } when the marks are not valid for this marking scheme.
 */
const gradeSubmission = (marks, config) => {
  const taskCount = config.taskCount ?? 12;
  const maxPer = config.maxMarksPerTask ?? 5;
  const minPer = config.minMarksPerTask ?? 3;
  if (!Array.isArray(marks) || marks.length !== taskCount) return { error: `Enter marks for all ${taskCount} tasks.` };
  const clean = [];
  for (let i = 0; i < marks.length; i++) {
    const n = Number(marks[i]);
    if (!Number.isInteger(n) || n < 0 || n > maxPer) return { error: `Task ${i + 1}: marks must be a whole number from 0 to ${maxPer}.` };
    clean.push(n);
  }
  const total = clean.reduce((s, n) => s + n, 0);
  const tasksBelowMinimum = clean.map((n, i) => (n < minPer ? i + 1 : null)).filter(Boolean);
  let grade = NOT_YET_MET;
  if (!tasksBelowMinimum.length) {
    const band = normaliseBands(config.gradeBands).find((b) => total >= b.min);
    if (band) grade = band.grade;
  }
  return { marks: clean, total, grade, tasksBelowMinimum, passed: grade !== NOT_YET_MET };
};

/**
 * Which brief version a learner gets for a given attempt (1-based).
 * Auto-assign: attempt 1 → first version, after each Not yet met the next one, staying on the last.
 * Otherwise everyone keeps the first version.
 */
const allocateVersion = (attemptNo, versionNos, autoAssign) => {
  const versions = [...new Set(versionNos)].sort((a, b) => a - b);
  if (!versions.length) return 1;
  if (!autoAssign) return versions[0];
  return versions[Math.min(Math.max(1, attemptNo), versions.length) - 1];
};

/**
 * Submission window for the current attempt.
 * opensAt: when the lesson unlocked for this learner (attempt 1), or when the previous Not yet met
 * result was released (resubmissions). extensionDays only counts if granted for this attempt.
 */
const submissionWindow = ({ opensAt, windowDays, extensionDays = 0 }) => {
  const open = new Date(opensAt);
  const deadline = new Date(open.getTime() + (windowDays ?? 14) * DAY);
  const finalDeadline = new Date(deadline.getTime() + Math.max(0, extensionDays) * DAY);
  return { opensAt: open, deadline, finalDeadline };
};

// Can a file be submitted at `now`, and is it late (after the original deadline, inside an extension)?
const submissionTiming = (window, now = new Date()) => {
  if (now > window.finalDeadline) return { allowed: false, late: true, message: 'The submission deadline has passed.' };
  return { allowed: true, late: now > window.deadline };
};

// What the learner may do next, from their submission history (newest last)
const nextAttempt = (submissions) => {
  const sorted = [...submissions].sort((a, b) => a.attemptNo - b.attemptNo);
  const last = sorted[sorted.length - 1];
  if (!last) return { canSubmit: true, attemptNo: 1, reopenedAt: null };
  if (last.status === 'NOT_YET_MET' && last.releasedAt) return { canSubmit: true, attemptNo: last.attemptNo + 1, reopenedAt: new Date(last.releasedAt) };
  return { canSubmit: false, attemptNo: last.attemptNo, reopenedAt: null, current: last };
};

const fileExtension = (name) => {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
};

const checkFile = (file, config) => {
  const allowed = (config.allowedTypes && config.allowedTypes.length ? config.allowedTypes : ['pdf', 'docx']).map((t) => t.toLowerCase().replace(/^\./, ''));
  if (!file) return 'Choose a file to upload.';
  if (!allowed.includes(fileExtension(file.originalname))) return `Allowed file types: ${allowed.map((t) => t.toUpperCase()).join(', ')}.`;
  const maxMb = config.maxSizeMb ?? 20;
  if (file.size > maxMb * 1024 * 1024) return `The file is larger than ${maxMb} MB.`;
  return null;
};

module.exports = {
  DEFAULT_BANDS, NOT_YET_MET, MAX_EXTENSION_DAYS,
  normaliseBands, gradeSubmission, allocateVersion, submissionWindow, submissionTiming, nextAttempt, checkFile, fileExtension,
};
