"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import AppLayout from "@/components/layout/AppLayout";
import { assignmentAPI, apiErrorMessage } from "@/lib/api";
import toast from "react-hot-toast";
import { ArrowLeft, Save, Upload, Trash2, Download, Eye, EyeOff, Plus, X } from "lucide-react";
import LoadingButton from "@/components/ui/LoadingButton";
import { useBusy } from "@/lib/useBusy";

interface Band { grade: string; min: number }
interface Brief { id: string; versionNo: number; label: string; fileName: string; fileSize?: number | null }
interface Config {
  instructions: string; allowedTypes: string[]; maxSizeMb: number; windowDays: number; declarationText: string;
  taskCount: number; maxMarksPerTask: number; minMarksPerTask: number; gradeBands: Band[]; autoAssignVersion: boolean;
}
interface AssignmentData extends Config {
  id: string; title: string; course: { id: string; title: string; slug: string };
  briefs: Brief[]; allowedTypeChoices: string[];
}
interface SubmissionRow {
  id: string; learnerRef: string; userId: string; learner: { name: string; email: string } | null;
  attemptNo: number; versionNo: number; fileName: string; submittedAt: string; deadlineAt?: string | null; isLate: boolean;
  status: "SUBMITTED" | "MARKED" | "NOT_YET_MET"; hasDraft: boolean; totalMarks?: number | null; grade?: string | null; releasedAt?: string | null;
}
interface Extension { id: string; userId: string; learnerRef: string; attemptNo: number; extraDays: number; reason?: string | null; createdAt: string; learner: { name: string; email: string } }
interface SubmissionDetail extends SubmissionRow {
  marks?: number[] | null; feedback?: string | null; ipAddress?: string | null; userAgent?: string | null;
  declarationAcceptedAt?: string | null; brief: string; config: Config;
  history: { id: string; attemptNo: number; versionNo: number; status: string; grade?: string | null; totalMarks?: number | null; submittedAt: string; releasedAt?: string | null }[];
}

const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");
const NYM = "Not yet met";

// Same rule as the server: any task below the minimum → Not yet met, otherwise the highest band reached
const gradeFor = (marks: (number | null)[], cfg: Config) => {
  if (marks.some((m) => m === null)) return null;
  const nums = marks as number[];
  const total = nums.reduce((s, n) => s + n, 0);
  const below = nums.map((n, i) => (n < cfg.minMarksPerTask ? i + 1 : 0)).filter(Boolean);
  const band = below.length ? null : [...cfg.gradeBands].sort((a, b) => b.min - a.min).find((b) => total >= b.min);
  return { total, grade: band ? band.grade : NYM, below };
};

const statusBadge = (s: SubmissionRow) =>
  s.status === "MARKED" ? <span className="badge badge-success">Marked{s.grade ? ` · ${s.grade}` : ""}</span>
    : s.status === "NOT_YET_MET" ? <span className="badge badge-danger">Not yet met</span>
      : <span className="badge badge-warning">Submitted{s.hasDraft ? " · draft marks" : ""}</span>;

function AssignmentAdminInner() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const initialTab = useSearchParams().get("tab") === "submissions" ? "submissions" : "settings";
  const [tab, setTab] = useState<"settings" | "submissions">(initialTab);
  const [data, setData] = useState<AssignmentData | null>(null);
  const [form, setForm] = useState<Config | null>(null);
  const { run, isBusy } = useBusy();

  const load = useCallback(() => assignmentAPI.get(id).then((res) => {
    const d: AssignmentData = res.data.data;
    setData(d);
    setForm({
      instructions: d.instructions, allowedTypes: d.allowedTypes, maxSizeMb: d.maxSizeMb, windowDays: d.windowDays,
      declarationText: d.declarationText, taskCount: d.taskCount, maxMarksPerTask: d.maxMarksPerTask,
      minMarksPerTask: d.minMarksPerTask, gradeBands: d.gradeBands, autoAssignVersion: d.autoAssignVersion,
    });
  }).catch((err) => { toast.error(apiErrorMessage(err, "Assignment not found.")); router.push("/admin/courses"); }), [id, router]);

  useEffect(() => { if (id) load(); }, [id, load]);

  if (!data || !form) return <div className="skeleton" style={{ height: 240, borderRadius: 16 }} />;

  const save = () => run("save", async () => {
    try {
      await assignmentAPI.update(id, form);
      toast.success("Assignment settings saved.");
      await load();
    } catch (err) { toast.error(apiErrorMessage(err, "Failed to save settings.")); }
  });

  const uploadBrief = (file: File) => run("brief", async () => {
    const next = (data.briefs.length ? Math.max(...data.briefs.map((b) => b.versionNo)) : 0) + 1;
    try {
      await assignmentAPI.addBrief(id, file, `Version ${next}`);
      toast.success(`Version ${next} uploaded.`);
      await load();
    } catch (err) { toast.error(apiErrorMessage(err, "Failed to upload the brief.")); }
  });

  const openUrl = async (p: Promise<{ data: { data: { url: string } } }>) => {
    try { window.open((await p).data.data.url, "_blank", "noopener"); } catch (err) { toast.error(apiErrorMessage(err, "Could not open the file.")); }
  };

  const num = (k: keyof Config) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: Number(e.target.value) });

  return (
    <>
      <div className="page-header">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button className="btn btn-ghost btn-icon" onClick={() => router.push(`/admin/courses/${data.course.id}`)}><ArrowLeft size={20} /></button>
          <div>
            <div style={{ fontSize: 12, color: "var(--gray-400)" }}>{data.course.title}</div>
            <h1 className="page-title" style={{ margin: 0 }}>📤 {data.title}</h1>
          </div>
        </div>
      </div>

      <div className="tabs">
        <div className={`tab ${tab === "settings" ? "active" : ""}`} onClick={() => setTab("settings")}>Settings &amp; Briefs</div>
        <div className={`tab ${tab === "submissions" ? "active" : ""}`} onClick={() => setTab("submissions")}>Submissions</div>
      </div>

      {tab === "settings" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="card">
            <div className="card-header"><span className="card-title">Brief files</span></div>
            <div className="card-body">
              {data.briefs.length === 0 && <div className="form-hint" style={{ marginBottom: 10 }}>No brief yet. Learners cannot submit until Version 1 is uploaded.</div>}
              {data.briefs.map((b) => (
                <div key={b.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--gray-100)" }}>
                  <span className="badge badge-gray">V{b.versionNo}</span>
                  <input className="form-control" style={{ maxWidth: 220, height: 32 }} defaultValue={b.label}
                    onBlur={(e) => e.target.value.trim() && e.target.value !== b.label && assignmentAPI.renameBrief(b.id, e.target.value.trim()).then(load).catch((err) => toast.error(apiErrorMessage(err, "Rename failed.")))} />
                  <span style={{ fontSize: 13, color: "var(--gray-500)", flex: 1 }}>{b.fileName}</span>
                  <button className="btn btn-ghost btn-sm" onClick={() => openUrl(assignmentAPI.briefFile(b.id))}><Download size={13} /> Open</button>
                  <LoadingButton loading={isBusy(`del:${b.id}`)} className="btn btn-ghost btn-icon btn-sm" title="Delete"
                    onClick={() => confirm(`Delete ${b.label}?`) && run(`del:${b.id}`, async () => {
                      try { await assignmentAPI.deleteBrief(b.id); await load(); } catch (err) { toast.error(apiErrorMessage(err, "Failed to delete.")); }
                    })}>
                    <Trash2 size={13} color="var(--danger)" />
                  </LoadingButton>
                </div>
              ))}
              <div style={{ marginTop: 12 }}>
                <LoadingButton loading={isBusy("brief")} className="btn btn-secondary btn-sm" onClick={() => document.getElementById("brief-input")?.click()}>
                  <Upload size={13} /> Upload Version {(data.briefs.length ? Math.max(...data.briefs.map((b) => b.versionNo)) : 0) + 1} (PDF)
                </LoadingButton>
                <input id="brief-input" type="file" accept=".pdf,application/pdf" style={{ display: "none" }}
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) uploadBrief(f); }} />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 14, marginTop: 14, cursor: "pointer" }}>
                <input type="checkbox" checked={form.autoAssignVersion} onChange={(e) => setForm({ ...form, autoAssignVersion: e.target.checked })} style={{ width: 16, height: 16, accentColor: "var(--primary)" }} />
                Auto-assign version on resubmission
              </label>
              <div className="form-hint">First attempt gets Version 1, after a Not yet met Version 2, then Version 3. Learners only see their allocated brief. Off = everyone uses Version 1.</div>
            </div>
          </div>

          <div className="card">
            <div className="card-header"><span className="card-title">Instructions &amp; submission</span></div>
            <div className="card-body">
              <div className="form-group">
                <label className="form-label">Instructions</label>
                <textarea className="form-control" rows={5} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} />
              </div>
              <div className="form-group">
                <label className="form-label">Allowed file types</label>
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                  {data.allowedTypeChoices.map((t) => (
                    <label key={t} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 14, cursor: "pointer" }}>
                      <input type="checkbox" style={{ accentColor: "var(--primary)" }} checked={form.allowedTypes.includes(t)}
                        onChange={(e) => setForm({ ...form, allowedTypes: e.target.checked ? [...form.allowedTypes, t] : form.allowedTypes.filter((x) => x !== t) })} />
                      {t.toUpperCase()}
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 12 }}>
                <div className="form-group">
                  <label className="form-label">Max file size (MB)</label>
                  <input type="number" min={1} max={50} className="form-control" value={form.maxSizeMb} onChange={num("maxSizeMb")} />
                </div>
                <div className="form-group">
                  <label className="form-label">Submission window (days from unlock)</label>
                  <input type="number" min={1} className="form-control" value={form.windowDays} onChange={num("windowDays")} />
                  <div className="form-hint">Resubmissions get a new window from the day the result is released.</div>
                </div>
              </div>
              <div className="form-group">
                <label className="form-label">Declaration text</label>
                <textarea className="form-control" rows={3} value={form.declarationText} onChange={(e) => setForm({ ...form, declarationText: e.target.value })} />
                <div className="form-hint">The learner must tick this before submitting.</div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header"><span className="card-title">Marking scheme</span></div>
            <div className="card-body">
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 12 }}>
                <div className="form-group"><label className="form-label">Number of tasks</label><input type="number" min={1} className="form-control" value={form.taskCount} onChange={num("taskCount")} /></div>
                <div className="form-group"><label className="form-label">Max marks per task</label><input type="number" min={1} className="form-control" value={form.maxMarksPerTask} onChange={num("maxMarksPerTask")} /></div>
                <div className="form-group"><label className="form-label">Minimum marks per task to pass</label><input type="number" min={0} className="form-control" value={form.minMarksPerTask} onChange={num("minMarksPerTask")} /></div>
              </div>
              <label className="form-label">Grade bands (total marks, highest first)</label>
              {form.gradeBands.map((b, i) => (
                <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                  <input className="form-control" style={{ maxWidth: 200 }} value={b.grade} onChange={(e) => setForm({ ...form, gradeBands: form.gradeBands.map((x, j) => (j === i ? { ...x, grade: e.target.value } : x)) })} />
                  <span style={{ fontSize: 13 }}>≥</span>
                  <input type="number" className="form-control" style={{ maxWidth: 100 }} value={b.min} onChange={(e) => setForm({ ...form, gradeBands: form.gradeBands.map((x, j) => (j === i ? { ...x, min: Number(e.target.value) } : x)) })} />
                  <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setForm({ ...form, gradeBands: form.gradeBands.filter((_, j) => j !== i) })} disabled={form.gradeBands.length <= 1}><X size={14} /></button>
                </div>
              ))}
              <button className="btn btn-ghost btn-sm" style={{ color: "var(--primary)" }} onClick={() => setForm({ ...form, gradeBands: [...form.gradeBands, { grade: "", min: 0 }] })}><Plus size={14} /> Add band</button>
              <div className="form-hint" style={{ marginTop: 6 }}>
                Below the lowest band, or any task below {form.minMarksPerTask} marks = <strong>Not yet met</strong>. Maximum total {form.taskCount * form.maxMarksPerTask}.
              </div>
            </div>
          </div>

          <div><LoadingButton loading={isBusy("save")} className="btn btn-primary" onClick={save}><Save size={16} /> Save Settings</LoadingButton></div>
        </div>
      )}

      {tab === "submissions" && <Submissions contentId={id} openUrl={openUrl} />}
    </>
  );
}

function Submissions({ contentId, openUrl }: { contentId: string; openUrl: (p: Promise<{ data: { data: { url: string } } }>) => void }) {
  const [rows, setRows] = useState<SubmissionRow[] | null>(null);
  const [extensions, setExtensions] = useState<Extension[]>([]);
  const [showNames, setShowNames] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [ext, setExt] = useState<{ userId: string; extraDays: number; reason: string } | null>(null);
  const [learners, setLearners] = useState<{ userId: string; learnerRef: string; name: string; email: string }[]>([]);
  const { run, isBusy } = useBusy();

  const load = useCallback(() => assignmentAPI.submissions(contentId).then((res) => {
    setRows(res.data.data.submissions);
    setExtensions(res.data.data.extensions);
  }).catch(() => setRows([])), [contentId]);
  useEffect(() => { load(); }, [load]);

  const openExtension = () => {
    setExt({ userId: "", extraDays: 7, reason: "" });
    if (!learners.length) assignmentAPI.learners(contentId).then((r) => setLearners(r.data.data)).catch(() => {});
  };
  const grant = () => ext && run("ext", async () => {
    if (!ext.userId) return void toast.error("Choose a learner.");
    try {
      await assignmentAPI.grantExtension(contentId, ext);
      toast.success("Extension granted.");
      setExt(null);
      await load();
    } catch (err) { toast.error(apiErrorMessage(err, "Failed to grant the extension.")); }
  });

  if (rows === null) return <div className="skeleton" style={{ height: 120, borderRadius: 12 }} />;
  const who = (r: { learnerRef: string; learner: { name: string; email: string } | null }) => (showNames && r.learner ? <><div style={{ fontWeight: 600 }}>{r.learner.name}</div><div style={{ fontSize: 12, color: "var(--gray-400)" }}>{r.learner.email} · {r.learnerRef}</div></> : <span style={{ fontWeight: 600, fontFamily: "monospace" }}>{r.learnerRef}</span>);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="card" style={{ padding: 14, display: "flex", gap: 10, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
        <button className="btn btn-secondary btn-sm" onClick={() => setShowNames((s) => !s)}>
          {showNames ? <><EyeOff size={14} /> Hide names</> : <><Eye size={14} /> Show names</>}
        </button>
        <button className="btn btn-secondary btn-sm" onClick={openExtension}><Plus size={14} /> Grant extension</button>
      </div>

      {ext && (
        <div className="card" style={{ padding: 16 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="form-group" style={{ margin: 0, minWidth: 240 }}>
              <label className="form-label">Learner</label>
              <select className="form-control" value={ext.userId} onChange={(e) => setExt({ ...ext, userId: e.target.value })}>
                <option value="">Select…</option>
                {learners.map((l) => <option key={l.userId} value={l.userId}>{showNames ? `${l.name} (${l.email})` : l.learnerRef}</option>)}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0, width: 120 }}>
              <label className="form-label">Extra days (max 7)</label>
              <input type="number" min={1} max={7} className="form-control" value={ext.extraDays} onChange={(e) => setExt({ ...ext, extraDays: Number(e.target.value) })} />
            </div>
            <div className="form-group" style={{ margin: 0, flex: 1, minWidth: 200 }}>
              <label className="form-label">Reason (optional)</label>
              <input className="form-control" value={ext.reason} onChange={(e) => setExt({ ...ext, reason: e.target.value })} />
            </div>
            <LoadingButton loading={isBusy("ext")} className="btn btn-primary btn-sm" onClick={grant}>Grant</LoadingButton>
            <button className="btn btn-secondary btn-sm" onClick={() => setExt(null)}>Cancel</button>
          </div>
          <div className="form-hint" style={{ marginTop: 8 }}>One-time per learner. It extends the deadline of their current attempt.</div>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="card"><div className="empty-state" style={{ padding: "48px 24px" }}><div className="empty-state-icon">📤</div><div className="empty-state-title">No submissions yet</div></div></div>
      ) : (
        <div className="table-container">
          <table>
            <thead><tr><th>Learner</th><th>Attempt</th><th>Version</th><th>Submitted</th><th>Late</th><th>Status</th><th>Total</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{who(r)}</td>
                  <td>{r.attemptNo}</td>
                  <td>V{r.versionNo}</td>
                  <td style={{ fontSize: 13 }}>{fmt(r.submittedAt)}</td>
                  <td>{r.isLate ? <span className="badge badge-danger">Late</span> : <span className="badge badge-gray">On time</span>}</td>
                  <td>{statusBadge(r)}</td>
                  <td>{r.totalMarks ?? "—"}</td>
                  <td><button className="btn btn-primary btn-sm" onClick={() => setOpen(r.id)}>{r.releasedAt ? "View" : "Mark"}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {extensions.length > 0 && (
        <div className="card">
          <div className="card-header"><span className="card-title">Extensions granted</span></div>
          <div className="table-container" style={{ border: "none" }}>
            <table>
              <thead><tr><th>Learner</th><th>Attempt</th><th>Extra days</th><th>Reason</th><th>Granted</th></tr></thead>
              <tbody>{extensions.map((e) => <tr key={e.id}><td>{who(e)}</td><td>{e.attemptNo}</td><td>{e.extraDays}</td><td>{e.reason || "—"}</td><td style={{ fontSize: 13 }}>{fmt(e.createdAt)}</td></tr>)}</tbody>
            </table>
          </div>
        </div>
      )}

      {open && <MarkModal id={open} showNames={showNames} openUrl={openUrl} onClose={() => setOpen(null)} onSaved={load} />}
    </div>
  );
}

function MarkModal({ id, showNames, openUrl, onClose, onSaved }: { id: string; showNames: boolean; openUrl: (p: Promise<{ data: { data: { url: string } } }>) => void; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<SubmissionDetail | null>(null);
  const [marks, setMarks] = useState<(number | null)[]>([]);
  const [feedback, setFeedback] = useState("");
  const { run, isBusy } = useBusy();

  useEffect(() => {
    assignmentAPI.submission(id).then((res) => {
      const d: SubmissionDetail = res.data.data;
      setS(d);
      setMarks(Array.isArray(d.marks) ? d.marks : Array(d.config.taskCount).fill(null));
      setFeedback(d.feedback || "");
    }).catch((err) => { toast.error(apiErrorMessage(err, "Failed to load the submission.")); onClose(); });
  }, [id, onClose]);

  if (!s) return null;
  const locked = Boolean(s.releasedAt);
  const result = gradeFor(marks, s.config);

  const save = (release: boolean) => run(release ? "release" : "draft", async () => {
    if (!result) return void toast.error("Enter marks for every task.");
    if (release && !confirm(`Release the result (${result.grade}, ${result.total} marks) to the learner? It cannot be changed afterwards.`)) return;
    try {
      await assignmentAPI.mark(id, { marks, feedback, release });
      toast.success(release ? "Result released and learner notified." : "Draft saved.");
      onSaved();
      onClose();
    } catch (err) { toast.error(apiErrorMessage(err, "Failed to save marks.")); }
  });

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">{showNames && s.learner ? s.learner.name : s.learnerRef} · attempt {s.attemptNo} · {s.brief}</h2>
          <button className="btn btn-ghost btn-icon" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="modal-body" style={{ maxHeight: "70vh", overflowY: "auto" }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12, fontSize: 13, color: "var(--gray-500)" }}>
            <button className="btn btn-secondary btn-sm" onClick={() => openUrl(assignmentAPI.submissionFile(s.id))}><Download size={13} /> {s.fileName}</button>
            Submitted {fmt(s.submittedAt)} {s.isLate && <span className="badge badge-danger">Late</span>} · IP {s.ipAddress || "—"} · declaration {fmt(s.declarationAcceptedAt)}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 8 }}>
            {marks.map((m, i) => (
              <div key={i}>
                <label className="form-label" style={{ fontSize: 12 }}>Task {i + 1}</label>
                <input type="number" min={0} max={s.config.maxMarksPerTask} disabled={locked} className="form-control"
                  style={m !== null && m < s.config.minMarksPerTask ? { borderColor: "var(--danger)" } : undefined}
                  value={m ?? ""} onChange={(e) => {
                    const v = e.target.value === "" ? null : Math.max(0, Math.min(s.config.maxMarksPerTask, Math.round(Number(e.target.value))));
                    setMarks(marks.map((x, j) => (j === i ? v : x)));
                  }} />
              </div>
            ))}
          </div>
          <div className="form-hint" style={{ marginTop: 6 }}>0–{s.config.maxMarksPerTask} per task. Any task below {s.config.minMarksPerTask} = Not yet met.</div>
          <div style={{ margin: "14px 0", padding: "10px 14px", background: "var(--gray-50)", borderRadius: "var(--radius-md)", display: "flex", gap: 16, alignItems: "center" }}>
            <span>Total: <strong>{result ? result.total : "—"}</strong> / {s.config.taskCount * s.config.maxMarksPerTask}</span>
            <span>Grade: {result ? <span className={`badge ${result.grade === NYM ? "badge-danger" : "badge-success"}`}>{result.grade}</span> : "—"}</span>
            {result && result.below.length > 0 && <span style={{ fontSize: 12, color: "var(--danger)" }}>Below minimum: task {result.below.join(", ")}</span>}
          </div>
          <div className="form-group">
            <label className="form-label">Overall feedback</label>
            <textarea className="form-control" rows={5} disabled={locked} value={feedback} onChange={(e) => setFeedback(e.target.value)} />
          </div>
          {s.history.length > 1 && (
            <div style={{ fontSize: 13 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Attempt history</div>
              {s.history.map((h) => <div key={h.id}>#{h.attemptNo} · V{h.versionNo} · {fmt(h.submittedAt)} · {h.releasedAt ? `${h.grade} (${h.totalMarks})` : "awaiting release"}</div>)}
            </div>
          )}
        </div>
        <div className="modal-footer">
          {locked ? <span style={{ fontSize: 13, color: "var(--gray-500)" }}>Released {fmt(s.releasedAt)}</span> : (
            <>
              <LoadingButton loading={isBusy("draft")} className="btn btn-secondary" onClick={() => save(false)}><Save size={15} /> Save draft</LoadingButton>
              <LoadingButton loading={isBusy("release")} className="btn btn-primary" onClick={() => save(true)}>Release result</LoadingButton>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AssignmentAdminPage() {
  return (
    <AppLayout requiredRole="ADMIN">
      <Suspense fallback={<div className="skeleton" style={{ height: 240, borderRadius: 16 }} />}>
        <AssignmentAdminInner />
      </Suspense>
    </AppLayout>
  );
}
