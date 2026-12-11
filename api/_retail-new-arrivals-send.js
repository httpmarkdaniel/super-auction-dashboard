// Daily sender + unsubscribe for the HMR Retail "New Arrivals" email
// (user, 2026-12-10: "build the sender and unsubscribe setup now").
//
// Dispatched from api/overview.js (?type=retail-new-arrivals) because the
// Hobby plan's 12-function cap is full.
//
//   action=run          Vercel cron, weekly, Thursday 6 PM Manila (vercel.json;
//                       user, 2026-12-10). Each send covers the 7 days
//                       before it (previous Thu-Wed), send day excluded. Needs
//                       Authorization: Bearer $CRON_SECRET (Vercel adds it).
//   action=unsubscribe  The link in every email (GET = page with a button,
//                       POST = one-click from the List-Unsubscribe header).
//   action=status       Last run summaries (needs the cron secret).
//
// Who gets mail is decided ONLY by env NA_MODE:
//   off   (default) nothing is sent
//   pilot each address in NA_PILOT_TO gets ONE email: the day's category
//         with the most customers (what a real customer would get)
//   live  every customer whose Primary Category of Interest got new items
//   test  manual only (action=run&mode=test): ONE email per category that
//         has customers, all to NA_TEST_TO, subject prefixed [TEST]
//         (user, 2026-12-10: "send a test email for me first to all
//         categories"). Never logged as pilot/live; can repeat.
// Going live is the user's call (rollout: sample → pilot → live).
//
// Unsubscribes are kept in Vercel Blob (na-unsub/<sha256(email)>), one file
// per address so concurrent clicks never overwrite each other, and checked
// before every send. Each run is recorded in na-runs/<date>-<mode>.json and a
// date never sends twice (force=1 overrides, pilot only).

import crypto from "node:crypto";
import zlib from "node:zlib";
import { get, put, list } from "@vercel/blob";
import { getNewArrivals, getRecipients, getEvidence, renderEmail, renderText, subjectFor, FROM, MAX_ITEMS } from "./_retail-new-arrivals.js";

const PUBLIC_URL = (process.env.NA_PUBLIC_URL || "https://hmr-analytics.vercel.app").replace(/\/$/, "");
const MIN_ITEMS = Math.max(1, Number(process.env.NA_MIN_ITEMS) || 1);
const BATCH = 100; // Resend batch API maximum

// Barcode days covered by a send on `date` (YYYY-MM-DD): the 7 days before
// the send, never the send day itself. Weekly, Thursday 6 PM (user,
// 2026-12-10: weekly "para maraming items"; was Tue/Thu/Sat), so a Thursday
// send covers the previous Thursday through Wednesday.
const shift = (date, days) => new Date(new Date(date + "T00:00:00Z").getTime() + days * 86400e3).toISOString().slice(0, 10);
export function windowStart(date) {
  return shift(date, -7);
}
export const windowEnd = (date) => shift(date, -1);

const manilaToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const secret = () => process.env.NA_SECRET || process.env.CRON_SECRET || "";
const sign = (email) => crypto.createHmac("sha256", secret()).update(email).digest("base64url").slice(0, 32);
const b64u = (s) => Buffer.from(s, "utf8").toString("base64url");
const unb64u = (s) => Buffer.from(String(s || ""), "base64url").toString("utf8");

export function unsubscribeUrl(email) {
  const e = email.trim().toLowerCase();
  return `${PUBLIC_URL}/api/overview?type=retail-new-arrivals&action=unsubscribe&e=${b64u(e)}&s=${sign(e)}`;
}

function authorized(req) {
  const s = process.env.CRON_SECRET;
  return Boolean(s) && req.headers.authorization === `Bearer ${s}`;
}

// Recipient lists and email previews carry customer names and addresses, so
// they need a secret: NA_TRACKER_SECRET (held by the Live Command Center's
// server, never the browser) or the cron secret.
function trackerAuthorized(req) {
  const s = process.env.NA_TRACKER_SECRET;
  return authorized(req) || (Boolean(s) && req.headers.authorization === `Bearer ${s}`);
}

// Any unsubscribe link in a stored email becomes "#", so a preview can never
// unsubscribe the person it was sent to.
const stripUnsub = (html) => String(html || "").replace(/https?:\/\/[^"'\s<>]*action=unsubscribe[^"'\s<>]*/g, "#");

// sha256(address) -> when they unsubscribed (the file's upload time).
async function unsubscribedSet() {
  const set = new Map();
  let cursor;
  do {
    const r = await list({ prefix: "na-unsub/", cursor, limit: 1000 });
    for (const b of r.blobs) set.set(b.pathname.slice("na-unsub/".length).replace(/\.json$/, ""), new Date(b.uploadedAt).toISOString());
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return set;
}

async function readRun(date, mode) {
  try {
    const blob = await get(`na-runs/${date}-${mode}.json`, { access: "private", useCache: false });
    return blob && blob.statusCode === 200 ? JSON.parse(await new Response(blob.stream).text()) : null;
  } catch {
    return null; // not written yet
  }
}

async function writeRun(date, mode, data) {
  await put(`na-runs/${date}-${mode}.json`, JSON.stringify(data, null, 2), {
    access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true,
  });
}

function buildMessage({ email, category, items, date, mode }) {
  const unsub = unsubscribeUrl(email);
  return {
    from: FROM,
    to: [email],
    subject: (mode === "test" ? "[TEST] " : "") + subjectFor(category, date, items),
    html: renderEmail({ category, items, date, unsubscribeUrl: unsub }),
    text: renderText({ category, items, date, unsubscribeUrl: unsub }),
    headers: {
      "List-Unsubscribe": `<${unsub}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      // Unique per email so Gmail never threads/collapses two New Arrivals
      // emails with the same subject (user saw tests stacked, 2026-12-10).
      "X-Entity-Ref-ID": crypto.randomUUID(),
    },
    tags: [
      { name: "campaign", value: "retail_new_arrivals" },
      { name: "mode", value: mode },
    ],
  };
}

async function sendBatch(messages, idempotencyKey) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(messages),
    });
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      return { ok: true, ids: (json.data || []).map((d) => d.id) };
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    return { ok: false, status: res.status, error: (await res.text()).slice(0, 500) };
  }
  return { ok: false, status: 429, error: "rate limited after retries" };
}

export async function runNewArrivals(client, { date = manilaToday(), mode = process.env.NA_MODE || "off", force = false } = {}) {
  const startedAt = new Date().toISOString();
  if (!["pilot", "live", "test"].includes(mode)) return { date, mode, skipped: "NA_MODE is off" };
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not set");

  const previous = await readRun(date, mode);
  if (previous?.finished && mode !== "test" && !(force && mode === "pilot")) return { date, mode, skipped: "already sent for this date", previous };

  const fromDate = windowStart(date);
  const toDate = windowEnd(date);
  const byCat = await getNewArrivals(client, toDate, fromDate);
  const categories = [...byCat.entries()].filter(([, items]) => items.length >= MIN_ITEMS).map(([c]) => c);
  const recipients = await getRecipients(client, categories);
  const perCat = {};
  for (const r of recipients) perCat[r.category] = (perCat[r.category] || 0) + 1;

  let jobs;
  if (mode === "test") {
    const to = String(process.env.NA_TEST_TO || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const cats = Object.entries(perCat).sort((a, b) => b[1] - a[1]).map(([c]) => c);
    jobs = to.flatMap((email) => cats.map((category) => ({ email, category })));
  } else if (mode === "pilot") {
    const pilot = String(process.env.NA_PILOT_TO || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const top = Object.entries(perCat).sort((a, b) => b[1] - a[1])[0]?.[0] || categories[0];
    jobs = top ? pilot.map((email) => ({ email, category: top })) : [];
  } else {
    jobs = recipients.map((r) => ({ email: r.email, category: r.category }));
  }

  const unsub = await unsubscribedSet();
  const before = jobs.length;
  jobs = jobs.filter((j) => !unsub.has(sha(j.email)));

  const summary = {
    date, fromDate, toDate, mode, startedAt,
    itemsOnline: [...byCat.values()].reduce((n, v) => n + v.length, 0),
    categories: categories.length,
    customersMatched: recipients.length,
    perCategory: perCat,
    skippedUnsubscribed: before - jobs.length,
    toSend: jobs.length,
    sent: 0,
    failed: [],
  };
  await writeRun(date, mode, summary);

  // Why each live recipient got their category, worked out before sending so
  // the tracker shows the reason as it was on the day (user, 2026-12-11). A
  // failure here never stops the send.
  const byEmail = new Map(recipients.map((r) => [r.email, r]));
  let evidence = new Map();
  if (mode === "live") {
    try {
      evidence = await getEvidence(client, recipients, Number(process.env.NA_RECENCY_MONTHS) || 24);
    } catch (err) {
      summary.evidenceError = String(err?.message || err);
    }
  }

  const log = []; // { id, c: category } per email sent, for the tracking report
  const people = []; // live only: who got which email and why
  for (let i = 0; i < jobs.length; i += BATCH) {
    const chunk = jobs.slice(i, i + BATCH);
    const messages = chunk.map((j) => buildMessage({ ...j, items: byCat.get(j.category).slice(0, MAX_ITEMS), date, mode }));
    const key = `retail-na-${mode}-${date}-${i / BATCH}${force || mode === "test" ? "-f" + Date.now() : ""}`;
    const r = await sendBatch(messages, key);
    if (r.ok) {
      summary.sent += chunk.length;
      chunk.forEach((j, k) => {
        if (!r.ids[k]) return;
        log.push({ id: r.ids[k], c: j.category });
        const who = byEmail.get(j.email) || {};
        people.push({ id: r.ids[k], email: j.email, name: who.name || "", customerId: who.customer_id || "", category: j.category, why: evidence.get(String(who.customer_id)) || null });
      });
    }
    else summary.failed.push({ batch: i / BATCH, count: chunk.length, status: r.status, error: r.error });
    await new Promise((res) => setTimeout(res, 600)); // stay under Resend's request rate
  }
  summary.finished = new Date().toISOString();
  await writeRun(date, mode, summary);
  // Only real customer sends are tracked (user, 2026-12-10: pilot/test
  // emails "dont need to track that").
  if (mode === "live") {
    await putJson(`na-runs/${date}-${mode}-emails.json`, log);
    await putJson(`na-runs/${date}-${mode}-people.json`, { rule: ruleNow(), people });
    // The email each category got, exactly as sent (unsubscribe link blanked).
    const content = {};
    for (const c of new Set(jobs.map((j) => j.category))) {
      const items = byCat.get(c).slice(0, MAX_ITEMS);
      content[c] = { subject: subjectFor(c, date, items), html: renderEmail({ category: c, items, date, unsubscribeUrl: "#" }) };
    }
    await putGz(`na-runs/${date}-${mode}-content.json.gz`, content);
  }
  return summary;
}

const ruleNow = () => ({
  months: Number(process.env.NA_RECENCY_MONTHS) || 24,
  minLines: Math.max(1, Number(process.env.NA_MIN_LINES) || 2),
  minItems: MIN_ITEMS,
});

async function putGz(path, data) {
  await put(path, zlib.gzipSync(JSON.stringify(data)), { access: "private", contentType: "application/gzip", addRandomSuffix: false, allowOverwrite: true });
}
async function getGz(path) {
  try {
    const blob = await get(path, { access: "private", useCache: false });
    if (!blob || blob.statusCode !== 200) return null;
    return JSON.parse(zlib.gunzipSync(Buffer.from(await new Response(blob.stream).arrayBuffer())).toString("utf8"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tracking report (user, 2026-12-10: "consolidate all per categories ... all
// 'laptops' sent for the whole december will appear as one entity only").
// Every send stores the Resend id + category of each email it sent
// (na-runs/<date>-<mode>-emails.json). The report adds up Resend's own
// per-email metrics (GET /emails/metrics, email_id filter, 100 ids a call)
// per category over any date range. Metrics per send are snapshotted to
// na-metrics/<date>-<mode>.json and refreshed while the send is under 30
// days old (opens/clicks keep coming in; Resend may also drop old data
// after its retention window, so the snapshot is what's kept).
// Opens only count if open tracking is on for hmr.ph in Resend (it was OFF
// on 2026-12-10; clicks are on).
const METRICS = ["sent", "delivered", "unique_opened", "unique_clicked", "bounced", "complained"];
const REFRESH_MS = 6 * 3600e3;

async function putJson(path, data) {
  await put(path, JSON.stringify(data), { access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true });
}
async function getJson(path) {
  try {
    const blob = await get(path, { access: "private", useCache: false });
    return blob && blob.statusCode === 200 ? JSON.parse(await new Response(blob.stream).text()) : null;
  } catch {
    return null;
  }
}

// Resend metrics for up to 100 email ids, one row per email.
async function resendMetrics(ids, startDate) {
  const qs = new URLSearchParams({ start_date: startDate, dimensions: "email", metrics: METRICS.join(","), email_id: ids.join(",") });
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`https://api.resend.com/emails/metrics?${qs}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 1200 * (attempt + 1))); continue; }
    throw new Error(`Resend metrics ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  throw new Error("Resend metrics rate limited");
}

const rowId = (row) => row.email_id || row.id || row.email?.id || row.email;

async function runMetrics(date, mode) {
  const snapPath = `na-metrics/${date}-${mode}.json`;
  const snap = await getJson(snapPath);
  const age = Date.now() - new Date(date + "T11:00:00Z").getTime();
  // Snapshots from before per-person status was kept (2026-12-11) refresh once.
  if (snap && (age > 30 * 86400e3 || (snap.perEmail && Date.now() - new Date(snap.fetchedAt).getTime() < REFRESH_MS))) return snap;
  const log = await getJson(`na-runs/${date}-${mode}-emails.json`);
  if (!log?.length) return snap || { fetchedAt: new Date().toISOString(), perCat: {} };
  const catOf = new Map(log.map((e) => [e.id, e.c]));
  const perCat = {};
  for (const e of log) perCat[e.c] ||= { emails: 0, ...Object.fromEntries(METRICS.map((m) => [m, 0])) };
  for (const e of log) perCat[e.c].emails++;
  const perEmail = {}; // Resend id -> its own metrics, for the tracker's recipient list
  try {
    for (let i = 0; i < log.length; i += 100) {
      const json = await resendMetrics(log.slice(i, i + 100).map((e) => e.id), date);
      for (const row of json.data || []) {
        const c = catOf.get(rowId(row));
        if (!c) continue;
        for (const m of METRICS) perCat[c][m] += Number(row[m]) || 0;
        perEmail[rowId(row)] = Object.fromEntries(METRICS.map((m) => [m, Number(row[m]) || 0]));
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (err) {
    if (snap) return { ...snap, stale: String(err.message || err) };
    throw err;
  }
  const out = { fetchedAt: new Date().toISOString(), perCat, perEmail };
  await putJson(snapPath, out);
  return out;
}

export async function newArrivalsReport({ from, to, mode = "live" }) {
  const runs = [];
  let cursor;
  do {
    const page = await list({ prefix: "na-runs/", cursor, limit: 1000 });
    for (const b of page.blobs) {
      const m = b.pathname.match(/^na-runs\/(\d{4}-\d{2}-\d{2})-(live|pilot|test)-emails\.json$/);
      if (m && m[2] === mode && m[1] >= from && m[1] <= to) runs.push(m[1]);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  runs.sort();

  const cats = {};
  const sends = [];
  const notes = [];
  // Unsubscribed = people who got a category's email in the period and have
  // since unsubscribed (user, 2026-12-11). Counted once per person.
  const unsub = await unsubscribedSet();
  const unsubByCat = {};
  const unsubAll = new Set();
  for (const date of runs) {
    const saved = await getJson(`na-runs/${date}-${mode}-people.json`);
    for (const p of saved?.people || []) {
      if (!unsub.has(sha(p.email))) continue;
      (unsubByCat[p.category] ||= new Set()).add(p.email);
      unsubAll.add(p.email);
    }
    const snap = await runMetrics(date, mode);
    if (snap.stale) notes.push(`${date}: showing saved numbers (${snap.stale})`);
    let emails = 0;
    for (const [c, v] of Object.entries(snap.perCat)) {
      const t = (cats[c] ||= { category: c, sends: 0, emails: 0, ...Object.fromEntries(METRICS.map((m) => [m, 0])) });
      t.sends++;
      t.emails += v.emails;
      emails += v.emails;
      for (const m of METRICS) t[m] += v[m];
    }
    sends.push({ date, emails, fetchedAt: snap.fetchedAt });
  }
  const rows = Object.values(cats).sort((a, b) => b.emails - a.emails);
  for (const r of rows) r.unsubscribed = unsubByCat[r.category]?.size || 0;
  const totals = rows.reduce((t, r) => {
    for (const k of ["emails", ...METRICS]) t[k] += r[k];
    return t;
  }, { emails: 0, ...Object.fromEntries(METRICS.map((m) => [m, 0])) });
  totals.unsubscribed = unsubAll.size;
  return { from, to, mode, sends, rows, totals, notes };
}

// ---------------------------------------------------------------------------
// Recipient drill-down (user, 2026-12-11: clicking a category in the tracker
// shows the recipients, why each belongs to that category, and the email
// content). Each live send keeps na-runs/<date>-live-people.json (who, why,
// Resend id) and na-runs/<date>-live-content.json.gz (each category's email).

async function liveRunDates(from, to) {
  const dates = [];
  let cursor;
  do {
    const page = await list({ prefix: "na-runs/", cursor, limit: 1000 });
    for (const b of page.blobs) {
      const m = b.pathname.match(/^na-runs\/(\d{4}-\d{2}-\d{2})-live-emails\.json$/);
      if (m && m[1] >= from && m[1] <= to) dates.push(m[1]);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return dates.sort();
}

const statusOf = (m) =>
  !m ? "sent" : m.complained ? "complained" : m.bounced ? "bounced" : m.unique_clicked ? "clicked" : m.unique_opened ? "opened" : m.delivered ? "delivered" : "sent";

export async function categoryRecipients({ from, to, category }) {
  const sends = [];
  const rows = [];
  const unsub = await unsubscribedSet();
  for (const date of await liveRunDates(from, to)) {
    const saved = await getJson(`na-runs/${date}-live-people.json`);
    const log = await getJson(`na-runs/${date}-live-emails.json`);
    const count = (log || []).filter((e) => e.c === category).length;
    if (!count) continue;
    const snap = await runMetrics(date, "live");
    const content = await getGz(`na-runs/${date}-live-content.json.gz`);
    sends.push({ date, emails: count, subject: content?.[category]?.subject || "", hasPreview: Boolean(content?.[category]), hasDetails: Boolean(saved), rule: saved?.rule || null });
    for (const p of saved?.people || []) {
      if (p.category !== category) continue;
      const m = snap.perEmail?.[p.id];
      rows.push({ date, email: p.email, name: p.name, customerId: p.customerId, status: statusOf(m), unsubscribedAt: unsub.get(sha(p.email)) || null, why: p.why });
    }
  }
  return { from, to, category, sends, rows };
}

export async function emailPreview(date, category) {
  const content = await getGz(`na-runs/${date}-live-content.json.gz`);
  const c = content?.[category];
  return c ? { date, category, subject: c.subject, html: stripUnsub(c.html) } : null;
}

async function resendGet(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://api.resend.com${path}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
    throw new Error(`Resend ${path.split("?")[0]} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  throw new Error("Resend rate limited");
}

// One-off for sends made before people/content were saved (the first live
// send, 2026-12-10): addresses come back from Resend by email id, the email
// content from one Resend email per category, and the reason is worked out
// with the rule that send used (`months` 0 = all purchase history).
export async function backfillPeople(client, date, { months = 0, minLines = 1 } = {}) {
  const log = await getJson(`na-runs/${date}-live-emails.json`);
  if (!log?.length) throw new Error(`no live send logged for ${date}`);
  const want = new Map(log.map((e) => [e.id, e.c]));
  const found = new Map(); // id -> address
  const startMs = new Date(date + "T00:00:00+08:00").getTime();
  let after = "";
  for (let page = 0; page < 300 && found.size < want.size; page++) {
    const json = await resendGet(`/emails?limit=100${after ? `&after=${after}` : ""}`);
    const data = json.data || [];
    for (const e of data) if (want.has(e.id)) found.set(e.id, String([].concat(e.to)[0] || "").toLowerCase());
    if (!json.has_more || !data.length) break;
    if (new Date(data[data.length - 1].created_at).getTime() < startMs) break;
    after = data[data.length - 1].id;
  }
  for (const id of want.keys()) {
    if (found.has(id)) continue;
    const e = await resendGet(`/emails/${id}`).catch(() => null);
    if (e) found.set(id, String([].concat(e.to)[0] || "").toLowerCase());
  }

  // Address -> customer, as that send picked them: the customer who bought
  // most recently with it.
  const emails = [...new Set(found.values())].filter(Boolean);
  const r = await client.query({
    query: `SELECT lower(trim(customer_email)) AS addr, toString(argMax(customer_id, transaction_date)) AS cid,
        argMax(customer_name, transaction_date) AS cname
      FROM xv3.mart_invoice_items
      WHERE invoice_item_is_voided = 0 AND invoice_is_voided = 0 AND customer_id IS NOT NULL
        AND lower(trim(customer_email)) IN {emails:Array(String)}
      GROUP BY addr`,
    query_params: { emails },
    format: "JSONEachRow",
  });
  const who = new Map((await r.json()).map((x) => [x.addr, { customer_id: x.cid, name: x.cname }]));
  const peopleIn = [...found.entries()].map(([id, email]) => ({ id, email, category: want.get(id), customer_id: who.get(email)?.customer_id || "" }));
  const evidence = await getEvidence(client, peopleIn.filter((p) => p.customer_id), months);
  const people = peopleIn.map((p) => ({
    id: p.id, email: p.email, name: who.get(p.email)?.name || "", customerId: p.customer_id, category: p.category,
    why: evidence.get(String(p.customer_id)) || null,
  }));
  await putJson(`na-runs/${date}-live-people.json`, { rule: { months, minLines, minItems: MIN_ITEMS, backfilled: new Date().toISOString() }, people });

  // A rerun keeps what it already has and fetches only missing categories.
  const content = (await getGz(`na-runs/${date}-live-content.json.gz`)) || {};
  for (const c of new Set(want.values())) {
    if (content[c]) continue;
    const id = log.find((e) => e.c === c).id;
    const e = await resendGet(`/emails/${id}`).catch(() => null);
    if (e?.html) content[c] = { subject: e.subject || "", html: stripUnsub(e.html) };
    await new Promise((res) => setTimeout(res, 600)); // Resend allows a few requests a second
  }
  await putGz(`na-runs/${date}-live-content.json.gz`, content);
  return { date, logged: want.size, addressesFound: found.size, withCustomer: people.filter((p) => p.customerId).length, withReason: people.filter((p) => p.why).length, categoriesWithContent: Object.keys(content).length };
}

async function recordUnsubscribe(email) {
  await put(`na-unsub/${sha(email)}.json`, JSON.stringify({ at: new Date().toISOString() }), {
    access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true,
  });
}

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif;color:#0a214a;">
<div style="max-width:480px;margin:48px auto;background:#fff;border-top:4px solid #f9781e;padding:32px 28px;text-align:center;">
<img src="https://hmr.ph/images/redesign/hmr-ph-logo.png" alt="HMR" height="34" style="height:34px;margin-bottom:20px;">
${body}</div></body></html>`;

export async function handleRetailNewArrivals(req, res, client) {
  const action = String(req.query.action || "");
  try {
    if (action === "unsubscribe") {
      const email = unb64u(req.query.e).trim().toLowerCase();
      const valid = email.includes("@") && secret() && req.query.s === sign(email);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (!valid) return res.status(400).send(page("Invalid link", `<p style="font-size:15px;line-height:22px;">This unsubscribe link is not valid. Please use the link in the email you received.</p>`));
      if (req.method === "POST") {
        await recordUnsubscribe(email);
        return res.status(200).send(page("Unsubscribed", `<p style="font-size:18px;font-weight:bold;margin:0 0 10px;">You have been unsubscribed.</p><p style="font-size:14px;line-height:21px;color:#42536e;margin:0;">${email.replace(/[<>&"]/g, "")} will no longer receive New Arrivals emails from HMR.</p>`));
      }
      const action_ = String(req.url || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      return res.status(200).send(page("Unsubscribe", `<p style="font-size:18px;font-weight:bold;margin:0 0 10px;">Unsubscribe from New Arrivals?</p><p style="font-size:14px;line-height:21px;color:#42536e;margin:0 0 22px;">${email.replace(/[<>&"]/g, "")} will stop receiving the daily New Arrivals email.</p><form method="post" action="${action_}"><button type="submit" style="background:#f9781e;color:#0a214a;border:0;border-radius:4px;padding:13px 28px;font-weight:bold;font-size:14px;cursor:pointer;">Unsubscribe</button></form>`));
    }

    if (action === "report") {
      // Aggregates only (no addresses), same openness as the other dashboard data.
      const d = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
      const mode = "live";
      const today = manilaToday();
      return res.status(200).json(await newArrivalsReport({ from: d(req.query.from) || today.slice(0, 8) + "01", to: d(req.query.to) || today, mode }));
    }

    if (["recipients", "email-preview", "backfill-people"].includes(action)) {
      if (!trackerAuthorized(req)) return res.status(401).json({ error: "unauthorized" });
      const d = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
      const category = String(req.query.category || "");
      if (action === "recipients") {
        const today = manilaToday();
        return res.status(200).json(await categoryRecipients({ from: d(req.query.from) || today.slice(0, 8) + "01", to: d(req.query.to) || today, category }));
      }
      if (!d(req.query.date)) return res.status(400).json({ error: "date required" });
      if (action === "email-preview") {
        const out = await emailPreview(d(req.query.date), category);
        return out ? res.status(200).json(out) : res.status(404).json({ error: "no saved email for that send and category" });
      }
      return res.status(200).json(await backfillPeople(client, d(req.query.date)));
    }

    if (!authorized(req)) return res.status(401).json({ error: "unauthorized" });

    if (action === "run") {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? req.query.date : undefined;
      // Manual runs may pick pilot or test; live only with confirm=live
      // (user ordered the first live send by hand at 5 PM, 2026-12-10).
      // A date already sent live is still refused (no force for live).
      const mode = ["pilot", "test"].includes(req.query.mode) ? req.query.mode
        : req.query.mode === "live" && req.query.confirm === "live" ? "live" : undefined;
      return res.status(200).json(await runNewArrivals(client, { date, mode, force: req.query.force === "1" }));
    }
    if (action === "metrics-probe") {
      // Diagnostic: raw Resend metrics for given email ids (comma list).
      const ids = String(req.query.ids || "").split(",").filter(Boolean).slice(0, 100);
      return res.status(200).json(await resendMetrics(ids, String(req.query.start || manilaToday())));
    }
    if (action === "status") {
      const date = String(req.query.date || manilaToday());
      return res.status(200).json({ mode: process.env.NA_MODE || "off", pilot: await readRun(date, "pilot"), live: await readRun(date, "live") });
    }
    return res.status(400).json({ error: "unknown action" });
  } catch (err) {
    console.error("retail-new-arrivals", err);
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
