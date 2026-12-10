"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import AppLayout from "@/components/layout/AppLayout";
import { assignmentAPI, apiErrorMessage } from "@/lib/api";
import toast from "react-hot-toast";
import { ArrowLeft, Download, Upload, Clock, Lock } from "lucide-react";

interface LearnerSubmission {
  id: string; attemptNo: number; versionNo: number; fileName: string; submittedAt: string; isLate: boolean;
  status: string; released: boolean; marks?: number[]; totalMarks?: number; grade?: string; feedback?: string | null; releasedAt?: string;
}
interface LearnerAssignment {
  id: string; title: string; description?: string | null; course: { id: string; title: string; slug: string };
  instructions: string; allowedTypes: string[]; maxSizeMb: number; declarationText: string;
  taskCount: number; maxMarksPerTask: number; minMarksPerTask: number;
  brief: { versionNo: number; label: string; fileName: string } | null;
  window: { opensAt: string; deadline: string; finalDeadline: string; extensionDays: number };
  serverNow: string; attemptNo: number; canSubmit: boolean;
  blockedReason: "AWAITING_MARKING" | "DEADLINE_PASSED" | "NO_BRIEF" | null;
  submissions: LearnerSubmission[];
}

const fmt = (d: string) => new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const countdown = (ms: number) => {
  if (ms <= 0) return "closed";
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return d > 0 ? `${d}d ${h}h left` : `${h}h ${m}m left`;
};

export default function LearnerAssignmentPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [a, setA] = useState<LearnerAssignment | null>(null);
  const [lockedReason, setLockedReason] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [declared, setDeclared] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  const load = useCallback(() => assignmentAPI.mine(id).then((res) => {
    const d: LearnerAssignment = res.data.data;
    setA(d);
    setOffset(Date.now() - new Date(d.serverNow).getTime());
  }).catch((err) => {
    const data = (err as { response?: { data?: { locked?: boolean; message?: string } } }).response?.data;
    if (data?.locked) setLockedReason(data.message || "Locked");
    else { toast.error(apiErrorMessage(err, "Assignment not available.")); router.back(); }
  }), [id, router]);

  useEffect(() => { if (id) load(); }, [id, load]);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, 30000);
    return () => clearInterval(t);
  }, []);

  if (lockedReason) {
    return (
      <AppLayout>
        <div className="card" style={{ maxWidth: 640, margin: "40px auto", textAlign: "center", padding: 32 }}>
          <Lock size={36} color="var(--gray-400)" />
          <h2 style={{ fontSize: 18, fontWeight: 700, margin: "12px 0 6px" }}>This assignment is locked</h2>
          <p style={{ color: "var(--gray-500)" }}>{lockedReason}</p>
          <button className="btn btn-secondary" onClick={() => router.back()}><ArrowLeft size={16} /> Back</button>
        </div>
      </AppLayout>
    );
  }
  if (!a) return <AppLayout><div className="skeleton" style={{ maxWidth: 760, margin: "0 auto", height: 240, borderRadius: 16 }} /></AppLayout>;

  const serverNow = now - offset;
  const deadlineMs = new Date(a.window.finalDeadline).getTime() - serverNow;
  const pastOriginal = serverNow > new Date(a.window.deadline).getTime();
  const allowed = a.allowedTypes.map((t) => `.${t}`).join(",");

  const openBrief = async () => {
    try { window.open((await assignmentAPI.myBrief(id)).data.data.url, "_blank", "noopener"); }
    catch (err) { toast.error(apiErrorMessage(err, "Could not open the brief.")); }
  };
  const openMine = async (sid: string) => {
    try { window.open((await assignmentAPI.mySubmissionFile(sid)).data.data.url, "_blank", "noopener"); }
    catch (err) { toast.error(apiErrorMessage(err, "Could not open the file.")); }
  };

  const submit = async () => {
    if (!file) return toast.error("Choose a file to upload.");
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    if (!a.allowedTypes.includes(ext)) return toast.error(`Allowed file types: ${a.allowedTypes.join(", ").toUpperCase()}.`);
    if (file.size > a.maxSizeMb * 1024 * 1024) return toast.error(`The file is larger than ${a.maxSizeMb} MB.`);
    if (!declared) return toast.error("Tick the declaration to submit.");
    if (!confirm("Submit this file? You can't replace it once submitted.")) return;
    setProgress(0);
    try {
      await assignmentAPI.submit(id, file, setProgress);
      toast.success("Assignment submitted.");
      setFile(null);
      setDeclared(false);
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(err, "Failed to submit. Check your connection and try again."));
    } finally {
      setProgress(null);
    }
  };

  return (
    <AppLayout>
      <div style={{ maxWidth: 800, margin: "0 auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
          <button className="btn btn-ghost btn-icon" onClick={() => router.push(`/courses/${a.course.slug}`)}><ArrowLeft size={20} /></button>
          <div>
            <div style={{ fontSize: 12, color: "var(--gray-400)" }}>{a.course.title}</div>
            <h1 className="page-title" style={{ margin: 0 }}>📤 {a.title}</h1>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-body">
            {a.instructions && <p style={{ whiteSpace: "pre-wrap", lineHeight: 1.7, color: "var(--gray-700)", marginTop: 0 }}>{a.instructions}</p>}
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              {a.brief ? (
                <button className="btn btn-secondary" onClick={openBrief}><Download size={16} /> Assignment brief ({a.brief.label})</button>
              ) : <span className="badge badge-warning">The brief has not been published yet</span>}
              <span style={{ fontSize: 13, color: "var(--gray-500)" }}>
                {a.taskCount} tasks · up to {a.maxMarksPerTask} marks each · at least {a.minMarksPerTask} needed on every task
              </span>
            </div>
          </div>
        </div>

        {a.blockedReason !== "AWAITING_MARKING" && !(a.submissions.at(-1)?.status === "MARKED") && (
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <span className="card-title">{a.attemptNo > 1 ? `Resubmission (attempt ${a.attemptNo})` : "Your submission"}</span>
              <span style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, color: deadlineMs < 86400000 ? "var(--danger)" : "var(--gray-700)" }}>
                <Clock size={16} /> {countdown(deadlineMs)}
              </span>
            </div>
            <div className="card-body">
              <div style={{ fontSize: 13, color: "var(--gray-500)", marginBottom: 12 }}>
                Deadline {fmt(a.window.deadline)}
                {a.window.extensionDays > 0 && <> · extended by {a.window.extensionDays} day{a.window.extensionDays > 1 ? "s" : ""} to {fmt(a.window.finalDeadline)}{pastOriginal && " (your submission will be recorded as late)"}</>}
              </div>
              {a.canSubmit ? (
                <>
                  <div className="form-group">
                    <label className="form-label">Upload one file ({a.allowedTypes.join(", ").toUpperCase()}, max {a.maxSizeMb} MB)</label>
                    <input type="file" className="form-control" accept={allowed} onChange={(e) => setFile(e.target.files?.[0] || null)} />
                  </div>
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 10, fontSize: 14, cursor: "pointer", marginBottom: 16 }}>
                    <input type="checkbox" checked={declared} onChange={(e) => setDeclared(e.target.checked)} style={{ width: 16, height: 16, marginTop: 3, accentColor: "var(--primary)" }} />
                    <span style={{ whiteSpace: "pre-wrap" }}>{a.declarationText}</span>
                  </label>
                  <button className="btn btn-primary" onClick={submit} disabled={progress !== null || !file || !declared}>
                    <Upload size={16} /> {progress !== null ? `Uploading… ${progress}%` : "Submit assignment"}
                  </button>
                </>
              ) : a.blockedReason === "DEADLINE_PASSED" ? (
                <div className="alert alert-warning">The submission deadline has passed. Contact your tutor if you need an extension.</div>
              ) : (
                <div className="alert alert-warning">Submissions open once the brief is published.</div>
              )}
            </div>
          </div>
        )}

        {a.submissions.length > 0 && (
          <div className="card">
            <div className="card-header"><span className="card-title">Your attempts</span></div>
            <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              {[...a.submissions].reverse().map((s) => (
                <div key={s.id} style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius-md)", padding: 14 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <div style={{ fontWeight: 600 }}>Attempt {s.attemptNo} · Version {s.versionNo}</div>
                    {!s.released ? <span className="badge badge-warning">Submitted — awaiting marking</span>
                      : <span className={`badge ${s.status === "MARKED" ? "badge-success" : "badge-danger"}`}>{s.grade}</span>}
                  </div>
                  <div style={{ fontSize: 13, color: "var(--gray-500)", margin: "6px 0" }}>
                    Submitted {fmt(s.submittedAt)}{s.isLate && " (late)"} ·{" "}
                    <button className="btn btn-ghost btn-sm" style={{ padding: 0, color: "var(--primary)" }} onClick={() => openMine(s.id)}>{s.fileName}</button>
                  </div>
                  {s.released && (
                    <>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(80px, 1fr))", gap: 6, margin: "8px 0" }}>
                        {(s.marks || []).map((m, i) => (
                          <div key={i} style={{ background: m < a.minMarksPerTask ? "var(--danger-light, #fee2e2)" : "var(--gray-50)", borderRadius: 8, padding: "6px 8px", fontSize: 12 }}>
                            Task {i + 1}<div style={{ fontWeight: 700, fontSize: 15 }}>{m}/{a.maxMarksPerTask}</div>
                          </div>
                        ))}
                      </div>
                      <div style={{ fontWeight: 700 }}>Total {s.totalMarks} / {a.taskCount * a.maxMarksPerTask} · {s.grade}</div>
                      {s.feedback && <div style={{ whiteSpace: "pre-wrap", fontSize: 14, color: "var(--gray-700)", marginTop: 8 }}><strong>Feedback:</strong> {s.feedback}</div>}
                    </>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}
