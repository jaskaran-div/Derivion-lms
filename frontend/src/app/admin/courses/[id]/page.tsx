"use client";

import { Fragment, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import AppLayout from "@/components/layout/AppLayout";
import { coursesAPI, quizAPI, apiErrorMessage } from "@/lib/api";
import Link from "next/link";
import toast from "react-hot-toast";
import CourseDetailsEditor, { type EditableCourse } from "@/components/course/CourseDetailsEditor";
import CourseSheetsAdmin from "@/components/course/CourseSheetsAdmin";
import CourseLearnersAdmin from "@/components/course/CourseLearnersAdmin";
import AddLearnerModal from "@/components/course/AddLearnerModal";
import ErrorState from "@/components/ui/ErrorState";
import PageSkeleton from "@/components/ui/PageSkeleton";
import { readVideoMeta } from "@/lib/videoMeta";
import {
  ArrowLeft, Plus, Trash2, Upload, ChevronDown, ChevronUp, FileText, Link2, HelpCircle, ToggleLeft, ToggleRight, GripVertical, Lock, Unlock, Film, Book, Pencil, Check, X, Eye, EyeOff, ExternalLink, ArrowUp, ArrowDown, FileUp, ClipboardList, UserPlus,
} from "lucide-react";
import { useBusy } from "@/lib/useBusy";
import LoadingButton from "@/components/ui/LoadingButton";

type ContentType = "VIDEO" | "PDF" | "DOCUMENT" | "QUIZ" | "ASSIGNMENT" | "LINK";

interface Content {
  id: string; title: string; type: ContentType; duration?: number;
  isFree: boolean; isPublished: boolean; s3Key?: string; cloudFrontUrl?: string; order: number;
  assessmentId?: string | null;
  unlockAfterQuizContentIds?: string[];
  assessment?: { id: string; title: string; isPublished: boolean } | null;
}
interface QuizOption { id: string; title: string; isPublished: boolean; _count: { questions: number } }
interface Section {
  id: string; title: string; order: number; isPublished: boolean; contents: Content[];
}
interface Course extends EditableCourse {
  slug: string; status: string;
  sections: Section[];
}

const contentTypeIcon = (type: ContentType) => {
  const icons: Record<ContentType, React.ReactNode> = {
    VIDEO: <Film size={14} />,
    PDF: <FileText size={14} />,
    DOCUMENT: <Book size={14} />,
    QUIZ: <HelpCircle size={14} />,
    ASSIGNMENT: <FileUp size={14} />,
    LINK: <Link2 size={14} />,
  };
  return icons[type] || <FileText size={14} />;
};

const contentTypeClass: Record<ContentType, string> = {
  VIDEO: "video", PDF: "pdf", DOCUMENT: "pdf", QUIZ: "quiz", ASSIGNMENT: "quiz", LINK: "link",
};

export default function CourseEditPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [course, setCourse] = useState<Course | null>(null);
  const [loading, setLoading] = useState(true);
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set());
  const [addingSectionTitle, setAddingSectionTitle] = useState("");
  const [showAddSection, setShowAddSection] = useState(false);
  const [addingContent, setAddingContent] = useState<{ sectionId: string; title: string; type: ContentType; assessmentId?: string } | null>(null);
  const [quizzes, setQuizzes] = useState<QuizOption[] | null>(null);
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  // Inline rename of a section or lesson title
  const [renaming, setRenaming] = useState<{ kind: "section" | "content"; id: string; title: string } | null>(null);
  const { run, isBusy } = useBusy();
  // Lesson whose "Unlock when these quizzes are passed" panel is open, with the ticked quiz lessons
  const [prereqFor, setPrereqFor] = useState<{ id: string; ids: string[] } | null>(null);
  const [addingLearner, setAddingLearner] = useState(false);
  const [learnersKey, setLearnersKey] = useState(0);


  // Load the quiz bank the first time the admin picks "Quiz" as a content type
  useEffect(() => {
    if (addingContent?.type === "QUIZ" && quizzes === null) {
      quizAPI.list().then((res) => setQuizzes(res.data.data)).catch(() => setQuizzes([]));
    }
  }, [addingContent?.type, quizzes]);

  const loadCourse = () => {
    return coursesAPI.adminGetOne(id as string)
      .then((res) => {
        setCourse(res.data.data);
        // Auto-expand all sections the first time so the admin sees all lessons
        setExpandedSections((prev) => (prev.size ? prev : new Set(res.data.data.sections.map((s: Section) => s.id))));
      })
      .catch(() => {
        toast.error("Failed to load course.");
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => { if (id) loadCourse(); }, [id]);

  const saveRename = () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    if (!title) return toast.error("Title cannot be empty.");
    return run("rename", async () => {
      try {
        if (renaming.kind === "section") await coursesAPI.updateSection(renaming.id, { title });
        else await coursesAPI.updateContent(renaming.id, { title });
        await loadCourse();
        setRenaming(null);
        toast.success("Title updated.");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to rename."));
      }
    });
  };

  // Lesson toggles: free preview for visitors, and published (visible to learners)
  const handleToggleContent = (content: Content, field: "isFree" | "isPublished") =>
    run(`${field}:${content.id}`, async () => {
      try {
        await coursesAPI.updateContent(content.id, { [field]: !content[field] });
        await loadCourse();
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to update lesson."));
      }
    });

  // Move a lesson up or down inside its section; the whole new order is saved in one request
  const moveContent = (section: Section, contentId: string, dir: -1 | 1) =>
    run(`move:${contentId}`, async () => {
      const ordered = [...section.contents].sort((a, b) => a.order - b.order).map((c) => c.id);
      const i = ordered.indexOf(contentId);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= ordered.length) return;
      [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
      try {
        await coursesAPI.reorderContents(section.id, ordered);
        await loadCourse();
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to move lesson."));
      }
    });

  // Drag a lesson onto another lesson (lands before it) or onto a section (lands at its end), in any section
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const moveToSection = (contentId: string, sectionId: string, index?: number) =>
    run(`move:${contentId}`, async () => {
      try {
        await coursesAPI.moveContent(contentId, sectionId, index);
        setExpandedSections((prev) => new Set(prev).add(sectionId));
        await loadCourse();
        toast.success("Lesson moved.");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to move lesson."));
      }
    });
  const dropOn = (e: React.DragEvent, sectionId: string, index?: number) => {
    e.preventDefault();
    e.stopPropagation();
    const id = dragId || e.dataTransfer.getData("text/plain");
    setDragId(null);
    setDropTarget(null);
    if (!id || !course) return;
    // Dropping a lesson below its own position: account for it leaving the list first
    const from = course.sections.find((s) => s.contents.some((c) => c.id === id));
    let target = index;
    if (from && from.id === sectionId && target !== undefined) {
      const ordered = [...from.contents].sort((a, b) => a.order - b.order);
      const cur = ordered.findIndex((c) => c.id === id);
      if (cur === target || cur + 1 === target) return;
      if (cur < target) target -= 1;
    }
    moveToSection(id, sectionId, target);
  };
  const allowDrop = (key: string) => (e: React.DragEvent) => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    if (dropTarget !== key) setDropTarget(key);
  };

  const savePrereqs = () => {
    if (!prereqFor) return;
    return run("prereqs", async () => {
      try {
        await coursesAPI.updateContent(prereqFor.id, { unlockAfterQuizContentIds: prereqFor.ids });
        await loadCourse();
        setPrereqFor(null);
        toast.success("Unlock rule saved.");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to save the unlock rule."));
      }
    });
  };

  const renameInput = (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: 1 }} onClick={(e) => e.stopPropagation()}>
      <input
        className="form-control"
        style={{ height: 32, padding: "4px 10px", fontSize: 14 }}
        value={renaming?.title ?? ""}
        autoFocus
        aria-label="New title"
        onChange={(e) => setRenaming((r) => (r ? { ...r, title: e.target.value } : r))}
        onKeyDown={(e) => {
          if (e.key === "Enter") saveRename();
          if (e.key === "Escape") setRenaming(null);
        }}
      />
      <LoadingButton className="btn btn-ghost btn-icon btn-sm" onClick={saveRename} loading={isBusy("rename")} aria-label="Save title"><Check size={14} color="var(--success)" /></LoadingButton>
      <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setRenaming(null)} aria-label="Cancel rename"><X size={14} /></button>
    </span>
  );

  const handleAddSection = () => {
    if (!addingSectionTitle.trim()) return;
    return run("add-section", async () => {
      try {
        await coursesAPI.createSection(id as string, { title: addingSectionTitle });
        await loadCourse();
        setAddingSectionTitle("");
        setShowAddSection(false);
        toast.success("Section added.");
      } catch {
        toast.error("Failed to add section.");
      }
    });
  };

  const handleDeleteSection = (sectionId: string) => {
    if (!confirm("Delete this section and all its content?")) return;
    return run(`delete-section:${sectionId}`, async () => {
      try {
        await coursesAPI.deleteSection(sectionId);
        await loadCourse();
        toast.success("Section deleted.");
      } catch {
        toast.error("Failed to delete section.");
      }
    });
  };

  const handleToggleSectionPublish = (sectionId: string, isPublished: boolean) =>
    run(`publish-section:${sectionId}`, async () => {
      try {
        await coursesAPI.updateSection(sectionId, { isPublished: !isPublished });
        await loadCourse();
      } catch {
        toast.error("Failed to update section.");
      }
    });

  const handleAddContent = () => {
    if (!addingContent) return;
    const isQuiz = addingContent.type === "QUIZ";
    if (isQuiz && !addingContent.assessmentId) {
      toast.error("Select a quiz.");
      return;
    }
    const title = addingContent.title.trim() || (isQuiz ? quizzes?.find((q) => q.id === addingContent.assessmentId)?.title : "") || "";
    if (!title) return;
    return run("add-content", async () => {
      try {
        await coursesAPI.createContent(addingContent.sectionId, {
          title,
          type: addingContent.type,
          ...(isQuiz && { assessmentId: addingContent.assessmentId }),
        });
        await loadCourse();
        setAddingContent(null);
        toast.success("Content added.");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to add content."));
      }
    });
  };

  const handleDeleteContent = (contentId: string) => {
    if (!confirm("Delete this content?")) return;
    return run(`delete-content:${contentId}`, async () => {
      try {
        await coursesAPI.deleteContent(contentId);
        await loadCourse();
        toast.success("Content deleted.");
      } catch {
        toast.error("Failed to delete content.");
      }
    });
  };

  const handleVideoUpload = (contentId: string, file: File) =>
    run(`upload:${contentId}`, async () => {
      setUploadProgress((p) => ({ ...p, [contentId]: 0 }));
      // Read the video's length from the file while it uploads, so the lesson shows its duration at once
      const meta = readVideoMeta(file);
      try {
        await coursesAPI.uploadVideo(contentId, file, (progress) => {
          setUploadProgress((p) => ({ ...p, [contentId]: progress }));
        }, meta);
        await loadCourse();
        toast.success("Video uploaded successfully!");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to upload video."));
      } finally {
        setUploadProgress((p) => { const { [contentId]: _, ...rest } = p; return rest; });
      }
    });

  const handleDocumentUpload = (contentId: string, file: File) =>
    run(`upload:${contentId}`, async () => {
      try {
        await coursesAPI.uploadDocument(contentId, file);
        await loadCourse();
        toast.success("Document uploaded!");
      } catch (err) {
        toast.error(apiErrorMessage(err, "Failed to upload document."));
      }
    });

  const handlePublishCourse = () => {
    if (!course) return;
    return run("publish-course", async () => {
      try {
        await coursesAPI.togglePublish(course.id);
        await loadCourse();
        toast.success(`Course ${course.status === "PUBLISHED" ? "unpublished" : "published"}.`);
      } catch {
        toast.error("Failed to update course status.");
      }
    });
  };

  const toggleSection = (sectionId: string) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  };

  const formatDuration = (seconds?: number) => {
    if (!seconds) return "";
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  if (loading) {
    return (
      <AppLayout requiredRole="ADMIN">
        <PageSkeleton cards={0} />
      </AppLayout>
    );
  }

  if (!course) {
    return (
      <AppLayout requiredRole="ADMIN">
        <div className="card">
          <ErrorState title="Couldn't load this course" onRetry={loadCourse} />
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout requiredRole="ADMIN">
      {/* Header */}
      <div className="page-header">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button className="btn btn-ghost btn-icon" onClick={() => router.push("/admin/courses")}>
            <ArrowLeft size={20} />
          </button>
          <div>
            <h1 className="page-title">{course.title}</h1>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
              <span className={`badge ${course.status === "PUBLISHED" ? "badge-success" : "badge-warning"}`}>
                {course.status}
              </span>
              <span style={{ fontSize: 13, color: "var(--gray-400)" }}>
                {course.sections.length} sections •{" "}
                {course.sections.reduce((acc, s) => acc + s.contents.length, 0)} lessons
              </span>
            </div>
          </div>
        </div>
        <div className="page-actions">
          <button className="btn btn-primary" onClick={() => setAddingLearner(true)}>
            <UserPlus size={16} /> Add student
          </button>
          <Link href={`/courses/${course.slug}`} target="_blank" className="btn btn-secondary">
            <ExternalLink size={16} /> View as learner
          </Link>
          <LoadingButton loading={isBusy("publish-course")}
            className={`btn ${course.status === "PUBLISHED" ? "btn-secondary" : "btn-success"}`}
            onClick={handlePublishCourse}
          >
            {course.status === "PUBLISHED" ? (
              <><ToggleRight size={16} /> Unpublish</>
            ) : (
              <><ToggleLeft size={16} /> Publish Course</>
            )}
          </LoadingButton>
        </div>
      </div>

      <CourseDetailsEditor course={course} onSaved={loadCourse} />

      {/* Curriculum Builder */}
      <div className="card">
        <div className="card-header">
          <span className="card-title">Course Curriculum</span>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => setShowAddSection(true)}
          >
            <Plus size={14} /> Add Section
          </button>
        </div>

        <div style={{ padding: "16px" }}>
          {/* Add Section form */}
          {showAddSection && (
            <div
              style={{
                background: "var(--primary-50)",
                border: "2px dashed var(--primary-light)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                marginBottom: 12,
                display: "flex",
                gap: 10,
              }}
            >
              <input
                className="form-control"
                placeholder="Section title e.g., Introduction to HTML"
                value={addingSectionTitle}
                onChange={(e) => setAddingSectionTitle(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSection()}
                autoFocus
              />
              <LoadingButton className="btn btn-primary btn-sm" onClick={handleAddSection} loading={isBusy("add-section")}>Add</LoadingButton>
              <button className="btn btn-secondary btn-sm" onClick={() => setShowAddSection(false)}>Cancel</button>
            </div>
          )}

          {course.sections.length === 0 && !showAddSection ? (
            <div className="empty-state" style={{ padding: "48px 24px" }}>
              <div className="empty-state-icon">📖</div>
              <div className="empty-state-title">No sections yet</div>
              <div className="empty-state-text">
                Start building your course curriculum by adding sections.
              </div>
              <button className="btn btn-primary" onClick={() => setShowAddSection(true)}>
                <Plus size={16} /> Add First Section
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {course.sections.sort((a, b) => a.order - b.order).map((section, si) => (
                <div key={section.id} className="accordion-item"
                  onDragOver={allowDrop(`section:${section.id}`)}
                  onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(null); }}
                  onDrop={(e) => dropOn(e, section.id)}
                  style={dropTarget === `section:${section.id}` ? { outline: "2px dashed var(--primary)", outlineOffset: 2 } : undefined}>
                  {/* Section header */}
                  <div className="accordion-header">
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1 }}>
                      <GripVertical size={16} color="var(--gray-300)" style={{ cursor: "grab" }} />
                      <span style={{ fontSize: 13, color: "var(--gray-400)", fontWeight: 500 }}>
                        Section {si + 1}
                      </span>
                      {renaming?.kind === "section" && renaming.id === section.id ? renameInput : (
                        <span style={{ fontWeight: 600, fontSize: 14 }}>{section.title}</span>
                      )}
                      <span style={{ fontSize: 12, color: "var(--gray-400)", marginLeft: 4 }}>
                        ({section.contents.length} lessons)
                      </span>
                      {!section.isPublished && (
                        <span className="badge badge-warning" style={{ fontSize: 10 }}>Draft</span>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <button
                        className="btn btn-ghost btn-icon btn-sm"
                        onClick={() => setRenaming({ kind: "section", id: section.id, title: section.title })}
                        title="Rename section"
                        aria-label={`Rename section ${section.title}`}
                      >
                        <Pencil size={14} />
                      </button>
                      <LoadingButton loading={isBusy(`publish-section:${section.id}`)}
                        className="btn btn-ghost btn-icon btn-sm"
                        onClick={() => handleToggleSectionPublish(section.id, section.isPublished)}
                        title={section.isPublished ? "Unpublish" : "Publish"}
                      >
                        {section.isPublished ? <Unlock size={14} color="var(--success)" /> : <Lock size={14} />}
                      </LoadingButton>
                      <LoadingButton loading={isBusy(`delete-section:${section.id}`)}
                        className="btn btn-ghost btn-icon btn-sm"
                        onClick={() => handleDeleteSection(section.id)}
                        title="Delete section"
                      >
                        <Trash2 size={14} color="var(--danger)" />
                      </LoadingButton>
                      <button
                        className="btn btn-ghost btn-icon btn-sm"
                        onClick={() => toggleSection(section.id)}
                      >
                        {expandedSections.has(section.id) ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </button>
                    </div>
                  </div>

                  {/* Section contents */}
                  {expandedSections.has(section.id) && (
                    <div className="accordion-body" style={{ maxHeight: "none", overflow: "visible" }}>
                      {section.contents.sort((a, b) => a.order - b.order).map((content, ci, list) => (
                        <Fragment key={content.id}>
                        <div
                          className="accordion-lesson"
                          draggable={uploadProgress[content.id] === undefined && renaming?.id !== content.id}
                          onDragStart={(e) => { setDragId(content.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", content.id); }}
                          onDragEnd={() => { setDragId(null); setDropTarget(null); }}
                          onDragOver={allowDrop(`lesson:${content.id}`)}
                          onDrop={(e) => dropOn(e, section.id, ci)}
                          style={{
                            flexWrap: "wrap", gap: 10, alignItems: "flex-start",
                            opacity: dragId === content.id ? 0.4 : 1,
                            boxShadow: dropTarget === `lesson:${content.id}` && dragId !== content.id ? "inset 0 3px 0 var(--primary)" : undefined,
                          }}
                        >
                          <GripVertical size={14} color="var(--gray-400)" style={{ cursor: "grab", flexShrink: 0, marginTop: 2 }} aria-label="Drag to move" />
                          <div style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
                            <LoadingButton loading={isBusy(`move:${content.id}`)} className="btn btn-ghost btn-icon btn-sm" style={{ height: 18, padding: 0 }}
                              onClick={() => moveContent(section, content.id, -1)} disabled={ci === 0} title="Move up" aria-label={`Move ${content.title} up`}>
                              <ArrowUp size={12} />
                            </LoadingButton>
                            <button className="btn btn-ghost btn-icon btn-sm" style={{ height: 18, padding: 0 }}
                              onClick={() => moveContent(section, content.id, 1)} disabled={ci === list.length - 1 || isBusy(`move:${content.id}`)} title="Move down" aria-label={`Move ${content.title} down`}>
                              <ArrowDown size={12} />
                            </button>
                          </div>
                          <div className={`lesson-type-icon ${contentTypeClass[content.type]}`}>
                            {contentTypeIcon(content.type)}
                          </div>
                          <div style={{ flex: 1, minWidth: 200 }}>
                            <div style={{ fontSize: 13, fontWeight: 500, color: "var(--gray-800)", display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
                              {renaming?.kind === "content" && renaming.id === content.id ? renameInput : content.title}
                              {content.isFree && (
                                <span className="badge badge-success" style={{ marginLeft: 8, fontSize: 10 }}>Free Preview</span>
                              )}
                              {!content.isPublished && (
                                <span className="badge badge-warning" style={{ marginLeft: 4, fontSize: 10 }}>Hidden</span>
                              )}
                              {!!content.unlockAfterQuizContentIds?.length && (
                                <span className="badge badge-gray" style={{ marginLeft: 4, fontSize: 10 }} title="Locked for each learner until they pass the selected quizzes">
                                  <Lock size={9} /> After {content.unlockAfterQuizContentIds.length} quiz{content.unlockAfterQuizContentIds.length > 1 ? "zes" : ""}
                                </span>
                              )}
                              {content.duration && (
                                <span style={{ fontSize: 11, color: "var(--gray-400)", marginLeft: 8 }}>
                                  {formatDuration(content.duration)}
                                </span>
                              )}
                            </div>
                          </div>

                          {content.type === "QUIZ" && (
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              {content.assessment ? (
                                <>
                                  {!content.assessment.isPublished && (
                                    <span className="badge badge-warning" style={{ fontSize: 10 }}>Quiz is draft</span>
                                  )}
                                  <Link href={`/admin/quizzes/${content.assessment.id}`}>
                                    <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: 12 }}>
                                      <HelpCircle size={12} /> {content.assessment.title}
                                    </button>
                                  </Link>
                                </>
                              ) : (
                                <span className="badge badge-danger" style={{ fontSize: 10 }}>No quiz linked</span>
                              )}
                            </div>
                          )}

                          {content.type === "ASSIGNMENT" && (
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <Link href={`/admin/assignments/${content.id}`}>
                                <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: 12 }}>
                                  <FileUp size={12} /> Assignment settings
                                </button>
                              </Link>
                              <Link href={`/admin/assignments/${content.id}?tab=submissions`}>
                                <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: 12 }}>
                                  <ClipboardList size={12} /> Submissions
                                </button>
                              </Link>
                            </div>
                          )}

                          {/* Upload actions for Video/PDF */}
                          {(content.type === "VIDEO" || content.type === "PDF" || content.type === "DOCUMENT") && (
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              {uploadProgress[content.id] !== undefined ? (
                                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--primary)" }}>
                                  <div className="progress-bar" style={{ width: 100 }}>
                                    <div className="progress-fill" style={{ width: `${uploadProgress[content.id]}%` }} />
                                  </div>
                                  {uploadProgress[content.id] >= 90 && uploadProgress[content.id] < 100
                                    ? "Saving to AWS…"
                                    : `${uploadProgress[content.id]}%`}
                                </div>
                              ) : (
                                <>
                                  {content.cloudFrontUrl ? (
                                    <span className="badge badge-success" style={{ fontSize: 10 }}>✓ Uploaded</span>
                                  ) : null}
                                  <label
                                    style={{ cursor: "pointer" }}
                                    title={content.type === "VIDEO" ? "Upload video" : "Upload document"}
                                  >
                                    <LoadingButton loading={isBusy(`upload:${content.id}`)}
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => document.getElementById(`file-input-${content.id}`)?.click()}
                                      style={{ fontSize: 12 }}
                                    >
                                      <Upload size={12} />
                                      {content.cloudFrontUrl ? "Replace" : "Upload"}
                                    </LoadingButton>
                                    <input
                                      id={`file-input-${content.id}`}
                                      type="file"
                                      style={{ display: "none" }}
                                      accept={content.type === "VIDEO" ? "video/*" : ".pdf,.doc,.docx,.ppt,.pptx"}
                                      onChange={(e) => {
                                        const file = e.target.files?.[0];
                                        e.target.value = ""; // the same file can be chosen again after a failed upload
                                        if (!file) return;
                                        if (content.type === "VIDEO") {
                                          handleVideoUpload(content.id, file);
                                        } else {
                                          handleDocumentUpload(content.id, file);
                                        }
                                      }}
                                    />
                                  </label>
                                </>
                              )}
                            </div>
                          )}

                          <button
                            className="btn btn-ghost btn-icon btn-sm"
                            onClick={() => setRenaming({ kind: "content", id: content.id, title: content.title })}
                            title="Rename lesson"
                            aria-label={`Rename lesson ${content.title}`}
                          >
                            <Pencil size={13} />
                          </button>
                          {course.sections.length > 1 && (
                            <select
                              className="form-control"
                              style={{ width: 150, height: 30, padding: "2px 8px", fontSize: 12 }}
                              value=""
                              disabled={isBusy(`move:${content.id}`)}
                              aria-label={`Move ${content.title} to another section`}
                              title="Move to another section"
                              onChange={(e) => e.target.value && moveToSection(content.id, e.target.value)}
                            >
                              <option value="">Move to section…</option>
                              {[...course.sections].sort((a, b) => a.order - b.order).filter((s) => s.id !== section.id).map((s) => (
                                <option key={s.id} value={s.id}>{s.title}</option>
                              ))}
                            </select>
                          )}
                          <button
                            className="btn btn-ghost btn-icon btn-sm"
                            onClick={() => setPrereqFor(prereqFor?.id === content.id ? null : { id: content.id, ids: content.unlockAfterQuizContentIds || [] })}
                            title="Unlock when these quizzes are passed"
                            aria-label={`Unlock rule for ${content.title}`}
                          >
                            <Lock size={13} color={content.unlockAfterQuizContentIds?.length ? "var(--primary)" : undefined} />
                          </button>
                          {content.type !== "QUIZ" && content.type !== "ASSIGNMENT" && (
                            <LoadingButton loading={isBusy(`isFree:${content.id}`)}
                              className="btn btn-ghost btn-sm"
                              style={{ fontSize: 11, padding: "2px 8px" }}
                              onClick={() => handleToggleContent(content, "isFree")}
                              title={content.isFree ? "Stop offering as a free preview" : "Let visitors watch this lesson for free"}
                            >
                              {content.isFree ? "Remove free preview" : "Make free preview"}
                            </LoadingButton>
                          )}
                          <LoadingButton loading={isBusy(`isPublished:${content.id}`)}
                            className="btn btn-ghost btn-icon btn-sm"
                            onClick={() => handleToggleContent(content, "isPublished")}
                            title={content.isPublished ? "Hide lesson from learners" : "Show lesson to learners"}
                            aria-label={content.isPublished ? `Hide ${content.title}` : `Show ${content.title}`}
                          >
                            {content.isPublished ? <Eye size={13} color="var(--success)" /> : <EyeOff size={13} />}
                          </LoadingButton>
                          <LoadingButton loading={isBusy(`delete-content:${content.id}`)}
                            className="btn btn-ghost btn-icon btn-sm"
                            onClick={() => handleDeleteContent(content.id)}
                            disabled={uploadProgress[content.id] !== undefined}
                            title={uploadProgress[content.id] !== undefined ? "Uploading..." : "Delete"}
                          >
                            <Trash2 size={13} color={uploadProgress[content.id] !== undefined ? "var(--gray-300)" : "var(--danger)"} />
                          </LoadingButton>
                        </div>
                        {prereqFor?.id === content.id && (() => {
                          const quizLessons = course.sections.flatMap((s) => s.contents.map((c) => ({ ...c, sectionTitle: s.title })))
                            .filter((c) => c.type === "QUIZ" && c.assessmentId && c.id !== content.id);
                          return (
                            <div style={{ padding: "12px 18px 12px 52px", background: "var(--gray-50)", borderTop: "1px solid var(--gray-100)" }}>
                              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Unlock when these quizzes are passed</div>
                              {quizLessons.length === 0 ? (
                                <div className="form-hint">This course has no quiz lessons yet.</div>
                              ) : quizLessons.map((q) => (
                                <label key={q.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, marginBottom: 4, cursor: "pointer" }}>
                                  <input type="checkbox" style={{ accentColor: "var(--primary)" }}
                                    checked={prereqFor.ids.includes(q.id)}
                                    onChange={(e) => setPrereqFor({ id: content.id, ids: e.target.checked ? [...prereqFor.ids, q.id] : prereqFor.ids.filter((x) => x !== q.id) })} />
                                  {q.title} <span style={{ color: "var(--gray-400)" }}>({q.sectionTitle})</span>
                                </label>
                              ))}
                              <div className="form-hint" style={{ margin: "6px 0 10px" }}>
                                Learners see a lock and cannot open this lesson until they pass every ticked quiz. None ticked = always open.
                                {content.type === "ASSIGNMENT" && " The submission window starts when it unlocks."}
                              </div>
                              <div style={{ display: "flex", gap: 8 }}>
                                <LoadingButton className="btn btn-primary btn-sm" onClick={savePrereqs} loading={isBusy("prereqs")}>Save</LoadingButton>
                                <button className="btn btn-secondary btn-sm" onClick={() => setPrereqFor(null)}>Cancel</button>
                              </div>
                            </div>
                          );
                        })()}
                        </Fragment>
                      ))}

                      {/* Add content */}
                      {addingContent?.sectionId === section.id ? (
                        <div style={{ padding: "12px 18px", background: "var(--gray-50)", borderTop: "1px solid var(--gray-100)" }}>
                          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                            <select
                              className="form-control"
                              style={{ width: 140 }}
                              value={addingContent.type}
                              onChange={(e) => setAddingContent({ ...addingContent, type: e.target.value as ContentType, assessmentId: undefined })}
                            >
                              <option value="VIDEO">📹 Video</option>
                              <option value="PDF">📄 PDF</option>
                              <option value="DOCUMENT">📝 Document</option>
                              <option value="QUIZ">🎯 Quiz</option>
                              <option value="ASSIGNMENT">📤 Assignment</option>
                              <option value="LINK">🔗 Link</option>
                            </select>
                            {addingContent.type === "QUIZ" && (
                              <select
                                className="form-control"
                                style={{ flex: 1, minWidth: 200 }}
                                value={addingContent.assessmentId || ""}
                                onChange={(e) => setAddingContent({ ...addingContent, assessmentId: e.target.value || undefined })}
                              >
                                <option value="">{quizzes === null ? "Loading quizzes…" : quizzes.length === 0 ? "No quizzes — create one first" : "Select a quiz…"}</option>
                                {(quizzes || []).map((q) => (
                                  <option key={q.id} value={q.id}>
                                    {q.title} ({q._count.questions} Q{q.isPublished ? "" : ", draft"})
                                  </option>
                                ))}
                              </select>
                            )}
                            <input
                              className="form-control"
                              style={{ flex: 1, minWidth: 200 }}
                              placeholder={addingContent.type === "QUIZ" ? "Lesson title (defaults to quiz name)" : "Content title"}
                              value={addingContent.title}
                              onChange={(e) => setAddingContent({ ...addingContent, title: e.target.value })}
                              onKeyDown={(e) => e.key === "Enter" && handleAddContent()}
                              autoFocus
                            />
                            <LoadingButton className="btn btn-primary btn-sm" onClick={handleAddContent} loading={isBusy("add-content")}>Add</LoadingButton>
                            <button className="btn btn-secondary btn-sm" onClick={() => setAddingContent(null)}>Cancel</button>
                          </div>
                          {addingContent.type === "QUIZ" && (
                            <div className="form-hint" style={{ marginTop: 6 }}>
                              Quizzes are managed in <Link href="/admin/quizzes" style={{ color: "var(--primary)" }}>Quizzes</Link>.
                            </div>
                          )}
                        </div>
                      ) : (
                        <div style={{ padding: "10px 18px", borderTop: "1px solid var(--gray-100)" }}>
                          <button
                            className="btn btn-ghost btn-sm"
                            style={{ color: "var(--primary)", fontSize: 13 }}
                            onClick={() => setAddingContent({ sectionId: section.id, title: "", type: "VIDEO" })}
                          >
                            <Plus size={14} /> Add Content
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <CourseLearnersAdmin courseId={course.id} courseSlug={course.slug} reloadKey={learnersKey} />
      {addingLearner && (
        <AddLearnerModal courseId={course.id} onClose={() => setAddingLearner(false)} onEnrolled={() => setLearnersKey((k) => k + 1)} />
      )}

      <CourseSheetsAdmin courseId={course.id} />
    </AppLayout>
  );
}
