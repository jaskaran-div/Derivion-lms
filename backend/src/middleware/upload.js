const multer = require('multer');

// Use memory storage for S3 uploads
const storage = multer.memoryStorage();

const fileFilter = (allowedMimes) => (req, file, cb) => {
  if (allowedMimes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid file type. Allowed types: ${allowedMimes.join(', ')}`), false);
  }
};

// For video uploads
const videoUpload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2GB
  fileFilter: fileFilter([
    'video/mp4',
    'video/webm',
    'video/ogg',
    'video/quicktime',
    'video/x-msvideo',
  ]),
});

// For document/PDF uploads
const documentUpload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: fileFilter([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
  ]),
});

// For quiz question import (.docx / .txt)
const quizDocUpload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    if (name.endsWith('.docx') || name.endsWith('.txt')) cb(null, true);
    else cb(new Error('Upload a Word (.docx) or text (.txt) file.'), false);
  },
});

// For course sheet templates (.xlsx / .csv); only the header row is read
const sheetTemplateUpload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    if (name.endsWith('.xlsx') || name.endsWith('.csv')) cb(null, true);
    else cb(new Error('Upload an Excel (.xlsx) or CSV (.csv) file.'), false);
  },
});

// For image uploads (thumbnails, avatars)
const imageUpload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: fileFilter([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/svg+xml',
  ]),
});

// General file upload
const generalUpload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
});

// Assignment briefs and learner submissions. The type and size limits of each assignment are checked
// by the controller; this is only the hard ceiling (nginx allows 50 MB).
const assignmentUpload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
});

module.exports = { videoUpload, documentUpload, imageUpload, generalUpload, quizDocUpload, sheetTemplateUpload, assignmentUpload };
