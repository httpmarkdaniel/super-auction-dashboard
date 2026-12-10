// Daily sender + unsubscribe for the HMR Retail "New Arrivals" email
// (user, 2026-12-10: "build the sender and unsubscribe setup now").
//
// Dispatched from api/overview.js (?type=retail-new-arrivals) because the
// Hobby plan's 12-function cap is full.
//
//   action=run          Vercel cron, 7 PM Manila Tue/Thu/Sat (vercel.json;
//                       user, 2026-12-10). Each send covers every item
//                       barcoded since the previous send: Tue = Sun-Tue,
//                       Thu = Wed-Thu, Sat = Fri-Sat. Needs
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
import { get, put, list } from "@vercel/blob";
import { getNewArrivals, getRecipients, renderEmail, renderText, subjectFor, FROM, MAX_ITEMS } from "./_retail-new-arrivals.js";

const PUBLIC_URL = (process.env.NA_PUBLIC_URL || "https://hmr-analytics.vercel.app").replace(/\/$/, "");
const MIN_ITEMS = Math.max(1, Number(process.env.NA_MIN_ITEMS) || 1);
const BATCH = 100; // Resend batch API maximum

// First barcode day covered by a send on `date` (YYYY-MM-DD).
export function windowStart(date) {
  const d = new Date(date + "T00:00:00Z");
  const back = { 2: 2, 4: 1, 6: 1 }[d.getUTCDay()] ?? 0; // Tue, Thu, Sat
  return new Date(d.getTime() - back * 86400e3).toISOString().slice(0, 10);
}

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

async function unsubscribedSet() {
  const set = new Set();
  let cursor;
  do {
    const r = await list({ prefix: "na-unsub/", cursor, limit: 1000 });
    for (const b of r.blobs) set.add(b.pathname.slice("na-unsub/".length).replace(/\.json$/, ""));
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
    subject: (mode === "test" ? "[TEST] " : "") + subjectFor(category, date, items.length),
    html: renderEmail({ category, items, date, unsubscribeUrl: unsub }),
    text: renderText({ category, items, date, unsubscribeUrl: unsub }),
    headers: {
      "List-Unsubscribe": `<${unsub}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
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
    if (res.ok) return { ok: true };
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
  const byCat = await getNewArrivals(client, date, fromDate);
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
    date, fromDate, mode, startedAt,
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

  for (let i = 0; i < jobs.length; i += BATCH) {
    const chunk = jobs.slice(i, i + BATCH);
    const messages = chunk.map((j) => buildMessage({ ...j, items: byCat.get(j.category).slice(0, MAX_ITEMS), date, mode }));
    const key = `retail-na-${mode}-${date}-${i / BATCH}${force || mode === "test" ? "-f" + Date.now() : ""}`;
    const r = await sendBatch(messages, key);
    if (r.ok) summary.sent += chunk.length;
    else summary.failed.push({ batch: i / BATCH, count: chunk.length, status: r.status, error: r.error });
    await new Promise((res) => setTimeout(res, 600)); // stay under Resend's request rate
  }
  summary.finished = new Date().toISOString();
  await writeRun(date, mode, summary);
  return summary;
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

    if (!authorized(req)) return res.status(401).json({ error: "unauthorized" });

    if (action === "run") {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? req.query.date : undefined;
      // Manual runs may pick pilot or test, never live.
      const mode = ["pilot", "test"].includes(req.query.mode) ? req.query.mode : undefined;
      return res.status(200).json(await runNewArrivals(client, { date, mode, force: req.query.force === "1" }));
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
