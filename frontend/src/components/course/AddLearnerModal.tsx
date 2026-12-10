"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Search, UserPlus, X } from "lucide-react";
import { apiErrorMessage, courseEnrollmentsAPI, usersAPI } from "@/lib/api";

interface FoundUser { id: string; firstName: string; lastName: string; email: string; role: string; isActive: boolean }

// Admin: find a student by email (or name) and enroll them in this course
export default function AddLearnerModal({ courseId, onClose, onEnrolled }: {
  courseId: string; onClose: () => void; onEnrolled: () => void;
}) {
  const [enrolledUserIds, setEnrolledUserIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    courseEnrollmentsAPI.list(courseId)
      .then((res) => setEnrolledUserIds(new Set(res.data.data.filter((r) => r.status !== "REFUNDED").map((r) => r.userId))))
      .catch(() => {});
  }, [courseId]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FoundUser[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [enrolling, setEnrolling] = useState<string | null>(null);

  // Search a moment after typing stops
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return; // the list is hidden below 2 characters
    let cancelled = false;
    const t = setTimeout(() => {
      setSearching(true);
      usersAPI.getAll({ search: q, limit: 10, role: "STUDENT" })
        .then((res) => { if (!cancelled) setResults(res.data.data.users); })
        .catch((err) => { if (!cancelled) { setResults([]); toast.error(apiErrorMessage(err, "Search failed.")); } })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query]);

  const enroll = async (u: FoundUser) => {
    setEnrolling(u.id);
    try {
      await usersAPI.enrollUser(u.id, courseId);
      toast.success(`${u.firstName} ${u.lastName} enrolled.`);
      onEnrolled();
      onClose();
    } catch (err) {
      toast.error(apiErrorMessage(err, "Failed to enroll."));
    } finally {
      setEnrolling(null);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">Add student to this course</h2>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <div className="modal-body">
          <div style={{ position: "relative" }}>
            <Search size={15} style={{ position: "absolute", left: 12, top: 12, color: "var(--gray-400)" }} />
            <input className="form-control" style={{ paddingLeft: 34 }} autoFocus placeholder="Search by email or name…"
              value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div style={{ marginTop: 12, maxHeight: 320, overflowY: "auto" }}>
            {query.trim().length < 2 ? (
              <div className="form-hint">Type at least 2 characters of the email.</div>
            ) : searching && results === null ? (
              <div className="form-hint">Searching…</div>
            ) : results && results.length === 0 ? (
              <div className="form-hint">No student found with that email.</div>
            ) : (results || []).map((u) => {
              const already = enrolledUserIds.has(u.id);
              return (
                <div key={u.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 4px", borderBottom: "1px solid var(--gray-100)" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{u.firstName} {u.lastName}
                      {!u.isActive && <span className="badge badge-danger" style={{ marginLeft: 6, fontSize: 10 }}>Inactive</span>}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--gray-500)", overflow: "hidden", textOverflow: "ellipsis" }}>{u.email}</div>
                  </div>
                  {already ? <span className="badge badge-success">Enrolled</span> : (
                    <button className="btn btn-primary btn-sm" disabled={enrolling !== null} onClick={() => enroll(u)}>
                      <UserPlus size={14} /> {enrolling === u.id ? "Enrolling…" : "Enroll"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
