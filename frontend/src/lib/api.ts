import axios, { AxiosError, InternalAxiosRequestConfig } from "axios";
import type { VideoMeta } from "./videoMeta";
import { UploadError, uploadFileDirectOrProxy } from "./multipartUpload";

// The default (no timeout) would let a completion request on a dead connection hang forever instead of being
// retried; S3 assembles even large files well within this
const COMPLETE_TIMEOUT_MS = 2 * 60 * 1000;

export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api";

export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: { "Content-Type": "application/json" },
  // Sends the httpOnly refresh cookie to /auth/*; the refresh token is never readable by page scripts
  withCredentials: true,
  timeout: 0,
});

// Request interceptor - add the short-lived access token
api.interceptors.request.use(
  (config) => {
    if (typeof window !== "undefined") {
      const token = localStorage.getItem("access_token");
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// One refresh at a time: concurrent 401s wait for the same refresh call
let refreshing: Promise<string> | null = null;

export const refreshAccessToken = (): Promise<string> => {
  if (!refreshing) {
    refreshing = axios
      .post(`${API_BASE_URL}/auth/refresh`, {}, { withCredentials: true })
      .then(({ data }) => {
        const token = data.data.accessToken as string;
        localStorage.setItem("access_token", token);
        return token;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
};

type RetriableConfig = InternalAxiosRequestConfig & { _retry?: boolean };

const endSession = (reason?: string) => {
  clearAuth();
  if (typeof window === "undefined") return;
  // Let the persisted store reset itself, then go to login (keeping where the user was)
  window.dispatchEvent(new Event("lms:logged-out"));
  const here = window.location.pathname + window.location.search;
  if (!window.location.pathname.startsWith("/login")) {
    window.location.href = `/login?next=${encodeURIComponent(here)}${reason ? `&reason=${reason}` : ""}`;
  }
};

const errorCode = (err: unknown) =>
  axios.isAxiosError<{ code?: string }>(err) ? err.response?.data?.code : undefined;

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError<{ code?: string }>) => {
    const originalRequest = error.config as RetriableConfig | undefined;
    const status = error.response?.status;
    const code = error.response?.data?.code;

    if (status === 403 && code === "MUST_CHANGE_PASSWORD" && typeof window !== "undefined") {
      window.dispatchEvent(new Event("lms:must-change-password"));
      return Promise.reject(error);
    }

    const isAuthCall = originalRequest?.url?.includes("/auth/login") || originalRequest?.url?.includes("/auth/refresh");
    const hadToken = typeof window !== "undefined" && Boolean(localStorage.getItem("access_token"));

    if (status === 401 && originalRequest && !originalRequest._retry && !isAuthCall && hadToken) {
      originalRequest._retry = true;
      try {
        const token = await refreshAccessToken();
        originalRequest.headers.Authorization = `Bearer ${token}`;
        return api(originalRequest);
      } catch (refreshError) {
        // Learners can be signed in on one device only; a newer sign-in elsewhere ends this one
        const replaced = code === "SESSION_REPLACED" || errorCode(refreshError) === "SESSION_REPLACED";
        endSession(replaced ? "other-device" : undefined);
        return Promise.reject(error);
      }
    }

    return Promise.reject(error);
  }
);

export const clearAuth = () => {
  if (typeof window === "undefined") return;
  localStorage.removeItem("access_token");
  localStorage.removeItem("refresh_token"); // legacy key from before refresh moved to a cookie
  localStorage.removeItem("user");
};

// Message from an API error, with a fallback
export const apiErrorMessage = (err: unknown, fallback: string): string => {
  if (axios.isAxiosError<{ message?: string }>(err)) return err.response?.data?.message || fallback;
  if (err instanceof UploadError) return err.message;
  return fallback;
};

// ==================== AUTH ====================
export const authAPI = {
  login: (data: { email: string; password: string }) =>
    api.post("/auth/login", data),
  verifyOtp: (otpToken: string, otp: string) => api.post("/auth/verify-otp", { otpToken, otp }),
  resendOtp: (otpToken: string) => api.post("/auth/resend-otp", { otpToken }),
  register: (data: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
    phone?: string;
  }) => api.post("/auth/register", data),
  logout: () => api.post("/auth/logout"),
  getMe: () => api.get("/auth/me"),
  updateProfile: (data: object) => api.put("/auth/me", data),
  changePassword: (data: {
    currentPassword: string;
    newPassword: string;
  }) => api.post("/auth/change-password", data),
  forgotPassword: (email: string) =>
    api.post("/auth/forgot-password", { email }),
  resetPassword: (data: { token: string; password: string }) =>
    api.post("/auth/reset-password", data),
  verifyEmail: (token: string) => api.post("/auth/verify-email", { token }),
  resendVerification: (email: string) => api.post("/auth/resend-verification", { email }),
};

// ==================== SETTINGS ====================
export interface PublicSettings {
  siteName: string;
  siteDescription: string;
  contactEmail: string;
  currency: string;
  allowSelfRegistration: boolean;
  requireEmailVerification: boolean;
  allowGuestBrowsing: boolean;
}

export const settingsAPI = {
  getPublic: () => api.get<{ data: PublicSettings }>("/settings/public"),
  getAdmin: () => api.get("/admin/settings"),
  update: (data: object) => api.put("/admin/settings", data),
};

// ==================== LEARNER EXTRAS ====================
export const learnerAPI = {
  bookmarks: () => api.get("/student/bookmarks"),
  toggleBookmark: (courseId: string) => api.post(`/student/bookmarks/${courseId}`),
  courseNotes: (courseId: string) => api.get(`/student/courses/${courseId}/notes`),
  addNote: (data: { contentId: string; timestamp: number; text: string }) => api.post("/student/notes", data),
  deleteNote: (id: string) => api.delete(`/student/notes/${id}`),
};

// Public certificate PDF (by the unguessable public certificate ID)
export const certificatePdfUrl = (certificateId: string, download = false) =>
  `${API_BASE_URL}/courses/verify/${certificateId}/pdf${download ? "?download=1" : ""}`;

// ==================== COURSES ====================
export const coursesAPI = {
  getAll: (params?: object) => api.get("/courses", { params }),
  getBySlug: (slug: string) => api.get(`/courses/${slug}`),
  // Admin
  adminGetAll: (params?: object) => api.get("/courses/admin/all", { params }),
  adminGetOne: (id: string) => api.get(`/courses/admin/${id}`),
  create: (data: object) => api.post("/courses/admin", data),
  update: (id: string, data: object) => api.put(`/courses/admin/${id}`, data),
  delete: (id: string) => api.delete(`/courses/admin/${id}`),
  togglePublish: (id: string) => api.post(`/courses/admin/${id}/publish`),
  uploadThumbnail: (id: string, file: File) => {
    const form = new FormData();
    form.append("thumbnail", file);
    return api.post(`/courses/admin/${id}/thumbnail`, form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
  },
  uploadPreviewVideo: (id: string, file: File, onProgress?: (p: number) => void) =>
    uploadFileDirectOrProxy({
      file,
      onProgress,
      init: () =>
        api.post(`/courses/admin/${id}/preview-video/multipart/init`, {
          fileName: file.name,
          contentType: file.type || "video/mp4",
          fileSize: file.size,
        }),
      complete: (payload) =>
        api.post(`/courses/admin/${id}/preview-video/multipart/complete`, { ...payload, fileSize: file.size }, { timeout: COMPLETE_TIMEOUT_MS }),
      abort: (payload) =>
        api.post(`/courses/admin/${id}/preview-video/multipart/abort`, payload),
      proxy: () => {
        const form = new FormData();
        form.append("video", file);
        return api.post(`/courses/admin/${id}/preview-video`, form, {
          headers: { "Content-Type": "multipart/form-data" },
          timeout: 0,
          onUploadProgress: (e) => {
            if (onProgress && e.total) {
              onProgress(Math.min(90, Math.round((e.loaded / e.total) * 90)));
            }
          },
        });
      },
    }),
  // Categories
  getCategories: () => api.get("/courses/categories/all"),
  adminGetCategories: () => api.get("/courses/categories/admin"),
  createCategory: (data: object) => api.post("/courses/categories", data),
  updateCategory: (id: string, data: object) =>
    api.put(`/courses/categories/${id}`, data),
  deleteCategory: (id: string) => api.delete(`/courses/categories/${id}`),
  // Sections
  createSection: (courseId: string, data: object) =>
    api.post(`/courses/admin/${courseId}/sections`, data),
  updateSection: (id: string, data: object) =>
    api.put(`/courses/admin/sections/${id}`, data),
  deleteSection: (id: string) => api.delete(`/courses/admin/sections/${id}`),
  // Contents
  createContent: (sectionId: string, data: object) =>
    api.post(`/courses/admin/sections/${sectionId}/contents`, data),
  updateContent: (id: string, data: object) =>
    api.put(`/courses/admin/contents/${id}`, data),
  deleteContent: (id: string) => api.delete(`/courses/admin/contents/${id}`),
  moveContent: (id: string, sectionId: string, index?: number) =>
    api.put(`/courses/admin/contents/${id}/move`, { sectionId, index }),
  reorderContents: (sectionId: string, ids: string[]) =>
    api.put(`/courses/admin/sections/${sectionId}/contents/reorder`, { ids }),
  // `meta` (duration read from the file in the browser) is awaited only when the upload is saved, so it
  // never delays the transfer; the lesson's length is then known without anyone playing it first
  uploadVideo: (id: string, file: File, onProgress?: (p: number) => void, meta?: Promise<VideoMeta>) =>
    uploadFileDirectOrProxy({
      file,
      onProgress,
      init: () =>
        api.post(`/courses/admin/contents/${id}/multipart/init`, {
          fileName: file.name,
          contentType: file.type || "video/mp4",
          fileSize: file.size,
        }),
      complete: async (payload) =>
        api.post(`/courses/admin/contents/${id}/multipart/complete`, {
          ...payload,
          fileSize: file.size,
          mimeType: file.type || "video/mp4",
          duration: (await meta)?.duration,
        }, { timeout: COMPLETE_TIMEOUT_MS }),
      abort: (payload) =>
        api.post(`/courses/admin/contents/${id}/multipart/abort`, payload),
      proxy: async () => {
        const duration = (await meta)?.duration;
        const form = new FormData();
        if (duration) form.append("duration", String(duration));
        form.append("video", file);
        return api.post(`/courses/admin/contents/${id}/upload-video`, form, {
          headers: { "Content-Type": "multipart/form-data" },
          timeout: 0,
          onUploadProgress: (e) => {
            if (onProgress && e.total) {
              onProgress(Math.min(90, Math.round((e.loaded / e.total) * 90)));
            }
          },
        });
      },
    }),
  uploadDocument: (id: string, file: File) => {
    const form = new FormData();
    form.append("document", file);
    return api.post(`/courses/admin/contents/${id}/upload-doc`, form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
  },
  // Student
  getContent: (id: string) => api.get(`/courses/student/content/${id}`),
  updateProgress: (id: string, data: object) =>
    api.post(`/courses/student/content/${id}/progress`, data),
  syncDuration: (id: string, duration: number) =>
    api.post(`/courses/content/${id}/duration`, { duration }),
};

// ==================== QUIZZES ====================
export const quizAPI = {
  // Admin quiz bank
  list: () => api.get("/courses/admin/quizzes"),
  get: (id: string) => api.get(`/courses/admin/quizzes/${id}`),
  create: (data: object) => api.post("/courses/admin/quizzes", data),
  update: (id: string, data: object) => api.put(`/courses/admin/quizzes/${id}`, data),
  delete: (id: string) => api.delete(`/courses/admin/quizzes/${id}`),
  attempts: (id: string) => api.get(`/courses/admin/quizzes/${id}/attempts`),
  analytics: (id: string) => api.get(`/courses/admin/quizzes/${id}/analytics`),
  addQuestion: (quizId: string, data: object) => api.post(`/courses/admin/quizzes/${quizId}/questions`, data),
  updateQuestion: (id: string, data: object) => api.put(`/courses/admin/questions/${id}`, data),
  deleteQuestion: (id: string) => api.delete(`/courses/admin/questions/${id}`),
  previewImport: (quizId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return api.post(`/courses/admin/quizzes/${quizId}/import/preview`, form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
  },
  bulkAddQuestions: (quizId: string, questions: object[]) =>
    api.post(`/courses/admin/quizzes/${quizId}/questions/bulk`, { questions }),
  // Student
  getInfo: (id: string, contentId?: string) =>
    api.get(`/courses/student/assessments/${id}`, { params: contentId ? { contentId } : {} }),
  start: (id: string, contentId?: string, declarationAccepted?: boolean) =>
    api.post(`/courses/student/assessments/${id}/start`, { contentId, ...(declarationAccepted ? { declarationAccepted: true } : {}) }),
  answer: (attemptId: string, data: object) => api.post(`/courses/student/attempts/${attemptId}/answer`, data),
  save: (attemptId: string, data: object) => api.put(`/courses/student/attempts/${attemptId}`, data),
  submit: (attemptId: string, data: object) => api.post(`/courses/student/attempts/${attemptId}/submit`, data),
};

// ==================== ASSIGNMENTS ====================
export const assignmentAPI = {
  // Admin / assessor
  get: (contentId: string) => api.get(`/courses/admin/contents/${contentId}/assignment`),
  update: (contentId: string, data: object) => api.put(`/courses/admin/contents/${contentId}/assignment`, data),
  addBrief: (contentId: string, file: File, label: string) => {
    const form = new FormData();
    form.append("label", label);
    form.append("file", file);
    return api.post(`/courses/admin/contents/${contentId}/assignment/upload-brief`, form, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 0,
    });
  },
  renameBrief: (briefId: string, label: string) => api.put(`/courses/admin/assignment-briefs/${briefId}`, { label }),
  deleteBrief: (briefId: string) => api.delete(`/courses/admin/assignment-briefs/${briefId}`),
  briefFile: (briefId: string) => api.get(`/courses/admin/assignment-briefs/${briefId}/file`),
  submissions: (contentId: string) => api.get(`/courses/admin/contents/${contentId}/submissions`),
  learners: (contentId: string) => api.get(`/courses/admin/contents/${contentId}/learners`),
  grantExtension: (contentId: string, data: object) => api.post(`/courses/admin/contents/${contentId}/extensions`, data),
  submission: (id: string) => api.get(`/courses/admin/submissions/${id}`),
  submissionFile: (id: string) => api.get(`/courses/admin/submissions/${id}/file`),
  mark: (id: string, data: object) => api.put(`/courses/admin/submissions/${id}/mark`, data),
  // Learner
  mine: (contentId: string) => api.get(`/courses/student/assignments/${contentId}`),
  myBrief: (contentId: string) => api.get(`/courses/student/assignments/${contentId}/brief`),
  submit: (contentId: string, file: File, onProgress?: (p: number) => void) => {
    const form = new FormData();
    form.append("declarationAccepted", "true");
    form.append("file", file);
    return api.post(`/courses/student/assignments/${contentId}/upload`, form, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 0,
      onUploadProgress: (e) => { if (onProgress && e.total) onProgress(Math.round((e.loaded / e.total) * 100)); },
    });
  },
  mySubmissionFile: (id: string) => api.get(`/courses/student/assignment-submissions/${id}/file`),
};

// ==================== USERS ====================
export const usersAPI = {
  // Admin
  getAll: (params?: object) => api.get("/admin/users", { params }),
  getById: (id: string) => api.get(`/admin/users/${id}`),
  create: (data: object) => api.post("/admin/users", data),
  update: (id: string, data: object) => api.put(`/admin/users/${id}`, data),
  delete: (id: string) => api.delete(`/admin/users/${id}`),
  enrollUser: (userId: string, courseId: string) =>
    api.post(`/admin/users/${userId}/enroll`, { courseId }),
  getDashboard: () => api.get("/admin/dashboard"),
  getPayments: (params?: object) => api.get("/admin/payments", { params }),
  refundPayment: (id: string, reason?: string) => api.post(`/admin/payments/${id}/refund`, { reason }),
  broadcastNotification: (data: object) =>
    api.post("/notifications/send", data),
  // Student
  getStudentDashboard: () => api.get("/student/dashboard"),
  getEnrollments: () => api.get("/student/enrollments"),
  getCourseProgress: (courseId: string) =>
    api.get(`/student/courses/${courseId}/progress`),
  getNotifications: () => api.get("/notifications"),
  getNotificationHistory: () => api.get("/notifications/history"),
  markNotificationRead: (id: string) => api.put(`/notifications/${id}/read`),
  markAllRead: () => api.put("/notifications/read-all"),
  markReadByLink: (path: string) => api.put("/notifications/read-by-link", { path }),
  deleteNotification: (id: string) => api.delete(`/notifications/${id}`),
  getCertificates: () => api.get("/certificates"),
  uploadAvatar: (file: File) => {
    const form = new FormData();
    form.append("avatar", file);
    return api.post("/profile/avatar", form, {
      headers: { "Content-Type": "multipart/form-data" },
    });
  },
  getPaymentHistory: () => api.get("/payments/history"),
};

// ==================== PAYMENTS ====================
export const paymentsAPI = {
  createOrder: (courseId: string) =>
    api.post("/payments/create-order", { courseId }),
  verifyPayment: (data: string | { razorpay_order_id?: string; razorpay_payment_id?: string; razorpay_signature?: string; orderId?: string }) =>
    api.post("/payments/verify", typeof data === "string" ? { orderId: data } : data),
};

// ==================== MENTOR SESSIONS ====================
export const mentorAPI = {
  list: () => api.get("/mentor-sessions"),
  create: (data: object) => api.post("/admin/mentor-sessions", data),
  update: (id: string, data: object) => api.put(`/admin/mentor-sessions/${id}`, data),
  delete: (id: string) => api.delete(`/admin/mentor-sessions/${id}`),
};

// ==================== FORUM ====================
export const forumAPI = {
  getPosts: (courseId: string, params?: object) =>
    api.get(`/courses/${courseId}/forum`, { params }),
  createPost: (courseId: string, data: object) =>
    api.post(`/courses/${courseId}/forum`, data),
  getPost: (postId: string) => api.get(`/forum/posts/${postId}`),
  addReply: (postId: string, content: string) =>
    api.post(`/forum/posts/${postId}/reply`, { content }),
};

export const teacherAPI = {
  dashboard: () => api.get("/teacher/dashboard"),
  listStudents: (params?: object) => api.get("/teacher/students", { params }),
  createStudent: (data: object) => api.post("/teacher/students", data),
  updateStudent: (id: string, data: object) => api.put(`/teacher/students/${id}`, data),
  deleteStudent: (id: string) => api.delete(`/teacher/students/${id}`),
  resetStudentPassword: (id: string) => api.post(`/teacher/students/${id}/reset-password`),
  enrollStudent: (id: string, courseId: string) =>
    api.post(`/teacher/students/${id}/enroll`, { courseId }),
  listCourses: () => api.get("/teacher/courses"),
  myCourses: () => api.get("/teacher/my-courses"),
  getStudent: (id: string) => api.get(`/teacher/students/${id}`),
};

export const chatAPI = {
  searchUsers: (q: string) => api.get("/chat/users/search", { params: { q } }),
  getConversations: () => api.get("/chat/conversations"),
  startConversation: (data: { recipientId?: string; email?: string; username?: string }) =>
    api.post("/chat/conversations", data),
  getConversationMessages: (id: string) => api.get(`/chat/conversations/${id}/messages`),
  sendConversationMessage: (id: string, body: string) =>
    api.post(`/chat/conversations/${id}/messages`, { body }),
  getMyThread: () => api.get("/support/thread"),
  sendMyMessage: (body: string) => api.post("/support/thread", { body }),
  adminList: (params?: object) => api.get("/admin/support", { params }),
  adminGet: (id: string) => api.get(`/admin/support/${id}`),
  adminReply: (id: string, body: string) => api.post(`/admin/support/${id}/reply`, { body }),
  adminSetStatus: (id: string, status: string) => api.patch(`/admin/support/${id}`, { status }),
  adminResetPassword: (id: string) => api.post(`/admin/support/${id}/reset-password`),
};

// ==================== SCHOOLS ====================
export const schoolsAPI = {
  list: (params?: object) => api.get("/admin/schools", { params }),
  get: (id: string) => api.get(`/admin/schools/${id}`),
  create: (data: object) => api.post("/admin/schools", data),
  update: (id: string, data: object) => api.put(`/admin/schools/${id}`, data),
  delete: (id: string) => api.delete(`/admin/schools/${id}`),
  getAnalytics: (id: string, params?: object) => api.get(`/admin/schools/${id}/analytics`, { params }),
  getOverview: (id: string) => api.get(`/admin/schools/${id}/overview`),
  exportStudents: (id: string) => api.get(`/admin/schools/${id}/export`, { responseType: "blob" }),
  exportAll: () => api.get("/admin/schools/export", { responseType: "blob" }),
  // Academic years
  listAcademicYears: (schoolId: string) => api.get(`/admin/schools/${schoolId}/academic-years`),
  createAcademicYear: (schoolId: string, data: object) => api.post(`/admin/schools/${schoolId}/academic-years`, data),
  // Classes
  listClasses: (schoolId: string) => api.get(`/admin/schools/${schoolId}/classes`),
  createClass: (schoolId: string, data: object) => api.post(`/admin/schools/${schoolId}/classes`, data),
  updateClass: (id: string, data: object) => api.put(`/admin/classes/${id}`, data),
  // Teacher assignments
  assignTeacher: (classId: string, teacherId: string) => api.post(`/admin/classes/${classId}/teachers`, { teacherId }),
  removeTeacher: (classId: string, teacherId: string) => api.delete(`/admin/classes/${classId}/teachers/${teacherId}`),
  // Student batches
  listClassStudents: (classId: string) => api.get(`/admin/classes/${classId}/students`),
  addStudentToClass: (classId: string, studentId: string) => api.post(`/admin/classes/${classId}/students`, { studentId }),
  removeStudentFromClass: (classId: string, studentId: string) => api.delete(`/admin/classes/${classId}/students/${studentId}`),
  // Course assignments
  assignCourseToSchool: (schoolId: string, courseId: string) => api.post(`/admin/schools/${schoolId}/courses`, { courseId }),
  assignCourseToClass: (classId: string, courseId: string) => api.post(`/admin/classes/${classId}/courses`, { courseId }),
  // School Members
  listMembers: (schoolId: string, params?: object) => api.get(`/admin/schools/${schoolId}/members`, { params }),
  addMember: (schoolId: string, data: { userId?: string; email?: string; role?: string }) => api.post(`/admin/schools/${schoolId}/members`, data),
  removeMember: (schoolId: string, userId: string) => api.delete(`/admin/schools/${schoolId}/members/${userId}`),
};

// ==================== BULK IMPORT ====================
export const bulkImportAPI = {
  getTemplate: () => api.get("/teacher/students/import/template", { responseType: "blob" }),
  validate: (csvData: string) => api.post("/teacher/students/import/validate", { csvData }),
  import: (data: { csvData: string; schoolId?: string; classId?: string; courseIds?: string[] }) =>
    api.post("/teacher/students/import", data),
  listJobs: () => api.get("/teacher/students/import/jobs"),
  getJob: (id: string) => api.get(`/teacher/students/import/jobs/${id}`),
};

// ==================== ANALYTICS ====================
export const analyticsAPI = {
  getOverview: (params?: object) => api.get("/admin/analytics/overview", { params }),
  getCourses: (params?: object) => api.get("/admin/analytics/courses", { params }),
  getAtRisk: () => api.get("/admin/analytics/at-risk"),
  getClassReport: (classId: string) => api.get(`/admin/analytics/class-report/${classId}`),
  exportStudents: (params?: object) =>
    api.get("/admin/analytics/export/students", { params, responseType: "blob" }),
};

// ==================== AUDIT LOGS ====================
export const auditAPI = {
  list: (params?: object) => api.get("/admin/audit-logs", { params }),
  export: (params?: object) => api.get("/admin/audit-logs/export", { params, responseType: "blob" }),
};

// ==================== EMAIL DELIVERY & OPERATIONS SYNC ====================
export const emailsAPI = {
  listEmails: (params?: object) => api.get("/admin/emails", { params }),
  retryEmail: (id: string) => api.post(`/admin/emails/${id}/retry`),
  listOutbox: (params?: object) => api.get("/admin/outbox", { params }),
  retryOutbox: (id: string) => api.post(`/admin/outbox/${id}/retry`),
};

// ==================== ACTIVITY & SIDEBAR UPDATES ====================
export interface NavIndicators {
  items: Record<string, { count?: number; latestAt?: string | null }>;
  unreadByLink: Record<string, number>;
}

export const activityAPI = {
  // Best effort: activity tracking must never surface an error
  track: (event: "PAGE_VIEW" | "CLICK" | "DOWNLOAD", data: { path?: string; label?: string }) =>
    api.post("/activity", { event, ...data }).catch(() => {}),
  indicators: () => api.get<{ data: NavIndicators }>("/nav/indicators"),
};

// ==================== COURSE ENROLLMENTS (admin) ====================
export interface CourseEnrollmentRow {
  enrollmentId: string; userId: string; name: string; email: string | null; username: string | null;
  phone: string | null; avatar: string | null; isActive: boolean; status: string; progressPercent: number;
  enrolledAt: string; completedAt: string | null; lastAccessedAt: string | null;
  expiresAt: string | null; accessExpired: boolean;
}
export const courseEnrollmentsAPI = {
  list: (courseId: string, search?: string) =>
    api.get<{ data: CourseEnrollmentRow[] }>(`/courses/admin/${courseId}/enrollments`, { params: search ? { search } : undefined }),
  exportCsv: (courseId: string) => api.get(`/courses/admin/${courseId}/enrollments`, { params: { format: "csv" }, responseType: "blob" }),
  // expiresAt "YYYY-MM-DD" (access ends that day) or null for lifetime
  setAccess: (enrollmentId: string, expiresAt: string | null) =>
    api.put<{ data: { id: string; expiresAt: string | null } }>(`/courses/admin/enrollments/${enrollmentId}/access`, { expiresAt }),
};

// ==================== COURSE SHEETS ====================
// A sheet template on a course (e.g. a daily diary); each enrolled learner fills their own rows.
export interface SheetColumn { key: string; label: string; type: "text" | "date" | "number" }
export interface CourseSheet {
  id: string; courseId: string; title: string; description?: string | null;
  columns: SheetColumn[]; order: number; isPublished: boolean; createdAt: string; updatedAt: string;
  rowCount?: number; learnerCount?: number; myRowCount?: number;
}
export interface SheetRow { id: string; data: Record<string, string>; createdAt: string; updatedAt: string }
export interface SheetLearner {
  id: string; name: string; login: string; avatar?: string | null;
  enrollmentStatus: string | null; rowCount: number; lastEntryAt: string | null;
}

// Multipart body: an optional template file plus plain fields
const sheetForm = (fields: Record<string, string | boolean | undefined>, file?: File | null) => {
  const form = new FormData();
  if (file) form.append("file", file);
  Object.entries(fields).forEach(([k, v]) => v !== undefined && form.append(k, String(v)));
  return form;
};
const multipart = { headers: { "Content-Type": "multipart/form-data" } };

export const sheetsAPI = {
  // Admin
  list: (courseId: string) => api.get<{ data: CourseSheet[] }>(`/courses/admin/${courseId}/sheets`),
  create: (courseId: string, fields: { title?: string; description?: string; columns?: string }, file?: File | null) =>
    api.post(`/courses/admin/${courseId}/sheets`, sheetForm(fields, file), multipart),
  update: (id: string, fields: { title?: string; description?: string; isPublished?: boolean; columns?: string }, file?: File | null) =>
    api.put(`/courses/admin/sheets/${id}`, sheetForm(fields, file), multipart),
  remove: (id: string) => api.delete(`/courses/admin/sheets/${id}`),
  get: (id: string) =>
    api.get<{ data: { sheet: CourseSheet & { course: { id: string; title: string } }; learners: SheetLearner[] } }>(`/courses/admin/sheets/${id}`),
  learnerRows: (id: string, userId: string) => api.get<{ data: SheetRow[] }>(`/courses/admin/sheets/${id}/learners/${userId}`),
  export: (id: string, userId?: string) =>
    api.get(`/courses/admin/sheets/${id}/export`, { params: userId ? { userId } : undefined, responseType: "blob" }),
  // Learner
  mine: (courseId: string) => api.get<{ data: CourseSheet[] }>(`/courses/student/courses/${courseId}/sheets`),
  myRows: (id: string) => api.get<{ data: { sheet: CourseSheet; rows: SheetRow[] } }>(`/courses/student/sheets/${id}/rows`),
  addRow: (id: string, data: Record<string, string>) => api.post<{ data: SheetRow }>(`/courses/student/sheets/${id}/rows`, { data }),
  updateRow: (id: string, rowId: string, data: Record<string, string>) =>
    api.put<{ data: SheetRow }>(`/courses/student/sheets/${id}/rows/${rowId}`, { data }),
  deleteRow: (id: string, rowId: string) => api.delete(`/courses/student/sheets/${id}/rows/${rowId}`),
};

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Saves a blob response (CSV exports) as a file
export const downloadBlob = (data: BlobPart, filename: string, type = "text/csv") => {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
};

// Teacher-created learners get an internal placeholder address; show their login ID instead
export const PLACEHOLDER_EMAIL_DOMAIN = "@students.derivion.local";
export const displayLogin = (u?: { email?: string | null; username?: string | null } | null) =>
  !u ? "" : u.email && !u.email.endsWith(PLACEHOLDER_EMAIL_DOMAIN) ? u.email : u.username || "";

// ==================== CERTIFICATE VERIFICATION ====================
export const certificateAPI = {
  verify: (id: string) => api.get(`/courses/verify/${id}`),
};


export default api;
