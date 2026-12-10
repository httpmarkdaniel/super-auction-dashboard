import { useEffect, useMemo, useState } from "react";
import Panel from "../components/Panel";
import DataTable from "../components/DataTable";
import { KpiCard, KpiRow } from "../components/Kpi";
import { LoadingState, ErrorState } from "../components/States";
import { retail } from "../theme";
import { formatNum, formatPct } from "../format";
import { resolveDateRange } from "../dateRange";

// Tracking for the Tue/Thu/Sat New Arrivals email (user, 2026-12-10): one row
// per category for the whole selected period ("all 'laptops' sent for the
// whole december will appear as one entity only"). Numbers are Resend's own
// per-email metrics, added up per category — see newArrivalsReport() in
// api/_retail-new-arrivals-send.js. Uses the Date Range filter above;
// Segment/Store don't apply (the email isn't per store).
const MODES = [
  { key: "live", label: "Live" },
  { key: "pilot", label: "Pilot" },
  { key: "test", label: "Test" },
];

const rate = (n, d) => (d > 0 ? (100 * n) / d : null);

const columns = [
  { key: "category", label: "Category", maxWidth: 240 },
  { key: "sends", label: "Sends", render: (r) => formatNum(r.sends) },
  { key: "emails", label: "Emails Sent", render: (r) => formatNum(r.emails) },
  { key: "delivered", label: "Delivered", render: (r) => formatNum(r.delivered) },
  { key: "unique_clicked", label: "Clicked", render: (r) => formatNum(r.unique_clicked) },
  { key: "clickRate", label: "Click Rate", render: (r) => formatPct(rate(r.unique_clicked, r.delivered)) },
  { key: "unique_opened", label: "Opened", render: (r) => formatNum(r.unique_opened) },
  { key: "bounced", label: "Bounced", render: (r) => formatNum(r.bounced) },
];

export default function NewArrivalsEmail({ filters }) {
  const range = useMemo(() => resolveDateRange(filters.dateRange), [filters.dateRange]);
  const [mode, setMode] = useState("live");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const qs = new URLSearchParams({ type: "retail-new-arrivals", action: "report", from: range.from, to: range.to, mode });
    fetch(`/api/overview?${qs}`, { signal: controller.signal })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.error) throw new Error(json.error || `Request failed (${res.status})`);
        setData(json);
      })
      .catch((err) => err.name !== "AbortError" && setError(err.message || String(err)))
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [range.from, range.to, mode]);

  const t = data?.totals;
  return (
    <div>
      <div className="flex gap-2 mb-4">
        {MODES.map((m) => (
          <button
            key={m.key}
            type="button"
            onClick={() => setMode(m.key)}
            className="uf-control"
            style={mode === m.key ? { background: retail.ink, color: "#fff" } : undefined}
          >
            {m.label}
          </button>
        ))}
      </div>

      {loading && <LoadingState label="Loading email tracking… (first load of a send can take a minute)" />}
      {error && <ErrorState label={`Couldn't load email tracking: ${error}`} />}

      {data && !loading && !error && (
        <>
          <Panel title="New Arrivals Email" subtitle={`${range.label} · ${data.sends.length} send${data.sends.length === 1 ? "" : "s"} · Tue/Thu/Sat 7 PM`} className="mb-4">
            <KpiRow>
              <KpiCard label="Emails Sent" value={formatNum(t.emails)} />
              <KpiCard label="Delivered" value={formatNum(t.delivered)} sub={formatPct(rate(t.delivered, t.emails)) + " of sent"} />
              <KpiCard label="Clicked" value={formatNum(t.unique_clicked)} sub={formatPct(rate(t.unique_clicked, t.delivered)) + " click rate"} />
              <KpiCard label="Bounced" value={formatNum(t.bounced)} />
            </KpiRow>
            <div className="mt-4">
              <DataTable columns={columns} rows={data.rows} paginate pageSize={15} emptyLabel="No New Arrivals emails were sent in this period." />
            </div>
          </Panel>

          <Panel title="Notes">
            <ul className="list-disc pl-5 space-y-1.5 text-[12px]" style={{ color: retail.ink2 }}>
              <li>One row per category for the whole period: every send that category got is added together.</li>
              <li>Clicked = people who clicked any link (item, See More, menu) at least once. Click rate = clicked ÷ delivered.</li>
              <li>Opened only counts if open tracking is switched on for hmr.ph in Resend.</li>
              <li>Numbers refresh every 6 hours for sends under 30 days old.</li>
              {data.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </Panel>
        </>
      )}
    </div>
  );
}
