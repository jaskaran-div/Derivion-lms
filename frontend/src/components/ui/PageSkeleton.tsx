// Generic page placeholder (title, stat cards, content block) built on the existing .skeleton style
export default function PageSkeleton({ cards = 3 }: { cards?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading page" style={{ display: "grid", gap: 18 }}>
      <div className="skeleton" style={{ height: 28, width: "38%", minWidth: 180 }} />
      <div className="skeleton" style={{ height: 14, width: "58%", minWidth: 220 }} />
      {cards > 0 && (
        <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}>
          {Array.from({ length: cards }, (_, i) => (
            <div key={i} className="skeleton" style={{ height: 112, borderRadius: "var(--radius-lg)" }} />
          ))}
        </div>
      )}
      <div className="skeleton" style={{ height: 300, borderRadius: "var(--radius-lg)" }} />
    </div>
  );
}
