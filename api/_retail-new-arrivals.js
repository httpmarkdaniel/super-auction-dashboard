// HMR Retail "New Arrivals" email (user, 2026-12-09).
//
// Every evening (7 PM Manila) each customer gets the items barcoded that day
// in their Primary Category of Interest — the same figure as the Marketing
// customer table (api/_customer-analytics.js: topK(1)(category_name) over
// xv3.mart_invoice_items, all time).
//
// - New arrival = a barcode whose xv3.mart_level_of_inventory.created_time
//   falls on the day (xv3 times are Manila wall-clock).
// - Only items listed on hmr.ph: barcode = cms.stg_cms_posting_items.sku →
//   its posting (cms.stg_cms_postings), live = published, not deleted, not
//   unpublished since, type Public. Photo = posting banner, link =
//   https://hmr.ph/product/<slug>, price = the posting's unit_price.
// - Recipients = named customers with a usable email (one email per address,
//   the most recent name using it).
//
// Underscore-prefixed: the Hobby plan's 12-function cap is full, so this is
// dispatched from an existing api file.

export const FROM = "HMR Philippines <info@hmr.ph>"; // user, 2026-12-09
export const SITE = "https://hmr.ph";
export const LOGO_URL = "https://hmr.ph/images/redesign/hmr-ph-logo.png";
export const MAX_ITEMS = 12;

const EMAIL_RE = "^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$";

const NAMED_WHERE = `
  invoice_item_is_voided = 0 AND invoice_is_voided = 0
  AND store_name IS NOT NULL AND store_name != 'HMR DEV RETAIL TEST STORE'
  AND customer_name IS NOT NULL AND trim(customer_name) != ''
  AND match(customer_name, '[a-zA-Z]')
  AND NOT match(lower(customer_name), 'walk[ -]?in')
  AND lower(trim(customer_name)) NOT IN ('n/a', 'na', 'walk', 'none')
`;

async function query(client, sql, params) {
  const r = await client.query({ query: sql, query_params: params, format: "JSONEachRow" });
  return r.json();
}

// Items barcoded on `date` (YYYY-MM-DD, Manila) that are live on hmr.ph,
// grouped by category_name. Returns Map<category, item[]>, items sorted by
// price, highest first.
export async function getNewArrivals(client, date) {
  const rows = await query(
    client,
    `WITH inv AS (
        SELECT barcode,
          any(category_name) AS category,
          any(store_name) AS store,
          min(created_time) AS barcoded_at
        FROM xv3.mart_level_of_inventory
        WHERE toDate(created_time) = toDate({date:String})
          AND category_name IS NOT NULL AND category_name != ''
        GROUP BY barcode),
      pi AS (
        SELECT sku, argMax(posting_id, updated_at) AS posting_id
        FROM cms.stg_cms_posting_items
        WHERE deleted_at IS NULL AND sku IN (SELECT barcode FROM inv)
        GROUP BY sku),
      p AS (
        SELECT posting_id,
          argMax(name, updated_at) AS name,
          argMax(slug, updated_at) AS slug,
          argMax(banner, updated_at) AS banner,
          argMax(unit_price, updated_at) AS price,
          argMax(published_date, updated_at) AS pub,
          argMax(unpublished_date, updated_at) AS unpub,
          argMax(deleted_at, updated_at) AS del,
          argMax(type, updated_at) AS type
        FROM cms.stg_cms_postings
        WHERE posting_id IN (SELECT posting_id FROM pi)
        GROUP BY posting_id)
    SELECT inv.barcode AS barcode, inv.category AS category, inv.store AS store,
      p.posting_id AS posting_id, p.name AS name, p.slug AS slug, p.banner AS banner, p.price AS price
    FROM inv
    JOIN pi ON pi.sku = inv.barcode
    JOIN p ON p.posting_id = pi.posting_id
    WHERE p.pub IS NOT NULL AND p.del IS NULL AND (p.unpub IS NULL OR p.unpub < p.pub)
      AND p.type = 'Public' AND p.slug IS NOT NULL AND p.slug != ''`,
    { date }
  );

  const byCat = new Map();
  const seenPosting = new Set();
  for (const r of rows) {
    // Several barcodes can share one posting (multi-quantity listings).
    if (seenPosting.has(r.posting_id)) continue;
    seenPosting.add(r.posting_id);
    const item = {
      barcode: r.barcode,
      name: String(r.name || "").trim(),
      url: `${SITE}/product/${encodeURIComponent(r.slug)}`,
      image: r.banner ? (String(r.banner).startsWith("http") ? r.banner : SITE + r.banner) : "",
      price: Number(r.price) || 0,
      store: r.store || "",
    };
    if (!byCat.has(r.category)) byCat.set(r.category, []);
    byCat.get(r.category).push(item);
  }
  for (const items of byCat.values()) items.sort((a, b) => b.price - a.price);
  return byCat;
}

// Customers whose Primary Category of Interest is one of `categories`.
// One row per email address (lowercased); the most recent customer name
// using that address wins.
export async function getRecipients(client, categories) {
  if (!categories.length) return [];
  return query(
    client,
    `SELECT lower(c_email) AS email,
        argMax(customer_name, last_at) AS name,
        argMax(c_cat, last_at) AS category
     FROM (
       SELECT customer_name,
         trim(argMax(customer_email, transaction_date)) AS c_email,
         topK(1)(category_name)[1] AS c_cat,
         max(transaction_date) AS last_at
       FROM xv3.mart_invoice_items
       WHERE ${NAMED_WHERE}
       GROUP BY customer_name)
     WHERE match(c_email, {re:String}) AND c_cat IN {cats:Array(String)}
     GROUP BY lower(c_email)`,
    { cats: categories, re: EMAIL_RE }
  );
}

// ---------- rendering ----------

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const SMALL_WORDS = new Set(["and", "or", "of", "the", "for", "with", "in", "on", "a"]);
export function titleCase(s) {
  return String(s || "")
    .toLowerCase()
    .split(/(\s+|\/|-|&)/)
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join("");
}

function storeLabel(store) {
  const t = titleCase(store).replace(/^Hmr\b/, "HMR");
  return /^HMR\b/.test(t) ? t : `HMR ${t}`;
}

const peso = (n) => "&#8369;" + Number(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function prettyDate(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-PH", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}


function tile(item) {
  if (!item) return `<td width="50%" style="padding:8px;"></td>`;
  return `<td width="50%" valign="top" style="padding:8px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;background:#ffffff;">
      <tr><td style="padding:0;">
        <a href="${esc(item.url)}" style="text-decoration:none;">
          <img src="${esc(item.image)}" alt="${esc(item.name)}" width="256" style="display:block;width:100%;max-width:256px;height:auto;border-radius:8px 8px 0 0;border:0;">
        </a>
      </td></tr>
      <tr><td style="padding:12px 12px 4px;font:600 14px/1.35 Arial,Helvetica,sans-serif;color:#111827;">
        <a href="${esc(item.url)}" style="color:#111827;text-decoration:none;">${esc(item.name)}</a>
      </td></tr>
      <tr><td style="padding:0 12px 4px;font:700 16px/1.3 Arial,Helvetica,sans-serif;color:#0b2a5b;">${peso(item.price)}</td></tr>
      <tr><td style="padding:0 12px 12px;font:400 12px/1.3 Arial,Helvetica,sans-serif;color:#6b7280;">${esc(storeLabel(item.store))}</td></tr>
      <tr><td style="padding:0 12px 14px;">
        <a href="${esc(item.url)}" style="display:inline-block;background:#f97316;color:#ffffff;font:600 13px/1 Arial,Helvetica,sans-serif;text-decoration:none;padding:10px 16px;border-radius:6px;">View item</a>
      </td></tr>
    </table>
  </td>`;
}

// For the Resend automation "HMR Retail - Daily New Arrivals" (template
// alias hmr-retail-new-arrivals): the event payload carries the item grid
// and the "N more" line as ready-made HTML; Resend fills in the rest of the
// email and the unsubscribe link (NEW ARRIVALS topic).
export const EVENT_NAME = "retail.new_arrivals";
export function eventPayload({ category, items, date }) {
  const shown = items.slice(0, MAX_ITEMS);
  const cat = titleCase(category);
  const rows = [];
  for (let i = 0; i < shown.length; i += 2) rows.push(`<tr>${tile(shown[i])}${tile(shown[i + 1])}</tr>`);
  const extra = items.length - shown.length;
  return {
    CATEGORY: cat,
    DATE_LABEL: prettyDate(date),
    ITEM_COUNT: items.length,
    ITEMS_HTML: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join("")}</table>`,
    // Plain-text part (the template's text version reads this, so the
    // text part never shows raw HTML — a spam signal).
    ITEMS_TEXT:
      shown.map((it) => `- ${it.name} | PHP ${it.price.toLocaleString("en-PH", { minimumFractionDigits: 2 })} | ${storeLabel(it.store)}
  ${it.url}`).join("\n\n") +
      (extra > 0 ? `

${extra} more ${cat} item${extra === 1 ? " was" : "s were"} added that day: ${SITE}` : ""),
    MORE_HTML: extra > 0
      ? `${extra} more ${esc(cat)} item${extra === 1 ? " was" : "s were"} added that day. <a href="${SITE}" style="color:#0b2a5b;font-weight:600;">Browse hmr.ph</a>`
      : "",
  };
}

// ---------- catalog layout (user, 2026-12-10: "make it look like it isn't
// AI generated") ----------
// Reads like a store's own catalog mail: left-aligned, no card boxes, no
// button on every tile, one orange accent, real product names tidied
// (ALL-CAPS words and dimension tokens normalised, the "Used" tag pulled out
// as a condition line).

const pesoShort = (n) => {
  const v = Number(n) || 0;
  return "&#8369;" + v.toLocaleString("en-PH", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
};

export function cleanName(raw) {
  let name = String(raw || "").replace(/\s+/g, " ").trim();
  const used = /\bused\b/i.test(name);
  name = name
    .replace(/\s*\bused\b\s*/gi, " ")
    .replace(/([A-Za-z]{3,})(\d)/g, "$1 $2") // Desk140x60 -> Desk 140x60
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => {
      if (/\d/.test(w)) return w.toLowerCase(); // 150X60X75CM -> 150x60x75cm
      if (w.length > 3 && w === w.toUpperCase() && /[A-Z]/.test(w)) return w.charAt(0) + w.slice(1).toLowerCase();
      return w;
    })
    .join(" ");
  return { name: name.charAt(0).toUpperCase() + name.slice(1), condition: used ? "Used" : "" };
}

// Brand palette (HMR logo): navy, orange, white.
const NAVY = "#0b2a5b";
const ORANGE = "#f97316";
const ORANGE_TEXT = "#e0590b"; // orange dark enough for small text on white

function catalogCell(item) {
  if (!item) return `<td width="33%" style="padding:5px;"></td>`;
  const { name, condition } = cleanName(item.name);
  const meta = [condition, storeLabel(item.store)].filter(Boolean).join(" &middot; ");
  return `<td width="33%" valign="top" style="padding:5px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #e3e8ef;border-radius:5px;">
      <tr><td style="padding:0;">
        <!-- Every photo fills the same 170x128 box (cover crop, centred). The photo is a
             background so clients crop it instead of shrinking it; Outlook for Windows
             ignores backgrounds, so it gets the plain image at the same size instead. -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          <td height="128" background="${esc(item.image)}" bgcolor="#eef1f6" style="height:128px;background-color:#eef1f6;background-image:url('${esc(item.image)}');background-size:cover;background-position:center center;background-repeat:no-repeat;border-radius:5px 5px 0 0;">
            <!--[if mso]><img src="${esc(item.image)}" alt="${esc(name)}" width="170" height="128" style="display:block;width:170px;height:128px;"><![endif]-->
            <a href="${esc(item.url)}" title="${esc(name)}" style="display:block;height:128px;line-height:128px;font-size:0;text-decoration:none;">&nbsp;</a>
          </td>
        </tr></table>
      </td></tr>
      <tr><td valign="top" style="padding:9px 10px 11px;border-top:2px solid ${ORANGE};">
        <!-- Two lines reserved for the name so cards in a row end level. -->
        <p style="margin:0;height:34px;max-height:34px;overflow:hidden;font:400 12px/17px Arial,Helvetica,sans-serif;color:#1f2933;"><a href="${esc(item.url)}" style="color:#1f2933;text-decoration:none;">${esc(name)}</a></p>
        <p style="margin:6px 0 0;font:700 15px/19px Arial,Helvetica,sans-serif;color:${NAVY};">${pesoShort(item.price)}</p>
        <p style="margin:1px 0 0;height:15px;max-height:15px;overflow:hidden;font:400 11px/15px Arial,Helvetica,sans-serif;color:#7b8794;">${meta}</p>
        <p style="margin:6px 0 0;font:700 12px/16px Arial,Helvetica,sans-serif;"><a href="${esc(item.url)}" style="color:${ORANGE_TEXT};text-decoration:none;">See details &rarr;</a></p>
      </td></tr>
    </table>
  </td>`;
}

export function subjectFor(category, date, count) {
  const cat = titleCase(category);
  return count ? `${count} new in ${cat} at HMR` : `New in ${cat} at HMR - ${prettyDate(date)}`;
}

// One email for one category. `unsubscribeUrl` goes in the footer.
export function renderEmail({ category, items, date, unsubscribeUrl }) {
  const shown = items.slice(0, MAX_ITEMS);
  const cat = titleCase(category);
  const rows = [];
  for (let i = 0; i < shown.length; i += 3) rows.push(`<tr>${catalogCell(shown[i])}${catalogCell(shown[i + 1])}${catalogCell(shown[i + 2])}</tr>`);
  const sans = "Arial,Helvetica,sans-serif";

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subjectFor(category, date, items.length))}</title></head>
<body style="margin:0;padding:0;background:#eef1f6;">
<div style="display:none;max-height:0;overflow:hidden;">${items.length} ${esc(cat)} item${items.length === 1 ? "" : "s"} barcoded on ${esc(prettyDate(date))}, listed on hmr.ph.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f6;">
<tr><td align="center" style="padding:24px 10px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-top:4px solid ${ORANGE};">
    <tr><td style="padding:20px 28px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td valign="middle"><a href="${SITE}"><img src="${LOGO_URL}" alt="HMR" height="34" style="display:block;height:34px;border:0;"></a></td>
        <td valign="middle" align="right" style="font:700 12px/16px ${sans};">
          <a href="${SITE}" style="color:${NAVY};text-decoration:none;">Shop online</a>&nbsp;&nbsp;<span style="color:#c3cad5;">|</span>&nbsp;&nbsp;<a href="${SITE}/store-list" style="color:${NAVY};text-decoration:none;">Stores</a>
        </td>
      </tr></table>
    </td></tr>
    <tr><td style="background:${NAVY};padding:30px 28px 32px;">
      <p style="margin:0;font:700 12px/16px ${sans};color:${ORANGE};letter-spacing:2px;text-transform:uppercase;">${esc(prettyDate(date))}</p>
      <p style="margin:8px 0 0;font:400 32px/38px Georgia,'Times New Roman',serif;color:#ffffff;">New Arrivals</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:14px;"><tr><td width="44" height="3" style="width:44px;height:3px;background:${ORANGE};font-size:0;line-height:0;">&nbsp;</td></tr></table>
    </td></tr>
    <tr><td style="padding:16px 18px 6px;background:#f6f8fb;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join("")}</table>
    </td></tr>
    <tr><td align="center" style="padding:12px 28px 26px;background:#f6f8fb;">
      <a href="${SITE}" style="display:inline-block;background:${ORANGE};color:#ffffff;font:700 15px/1 ${sans};text-decoration:none;padding:15px 34px;border-radius:4px;">Browse hmr.ph</a>
    </td></tr>
    <tr><td style="background:${NAVY};padding:24px 28px 28px;font:400 12px/20px ${sans};color:#c6d0e0;">
      <span style="color:#ffffff;font-weight:700;">HMR Philippines</span> &middot; <a href="${SITE}" style="color:#ffffff;text-decoration:none;">hmr.ph</a><br>
      Prices are as listed on hmr.ph on the day this email was sent and may change.<br>
      You are receiving this because you have bought ${esc(cat)} items from HMR. <a href="${esc(unsubscribeUrl)}" style="color:${ORANGE};text-decoration:underline;">Unsubscribe</a>
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>`;
}

// Plain-text part for renderEmail.
export function renderText({ category, items, date, unsubscribeUrl }) {
  const shown = items.slice(0, MAX_ITEMS);
  const cat = titleCase(category);
  const lines = shown.map((it) => {
    const { name, condition } = cleanName(it.name);
    const price = "PHP " + Number(it.price).toLocaleString("en-PH", { maximumFractionDigits: 2 });
    return `${name}\n${price}${condition ? " - " + condition : ""} - ${storeLabel(it.store)}\n${it.url}`;
  });
  return [
    `New Arrivals - ${prettyDate(date)}`,
    lines.join("\n\n"),
    `Browse hmr.ph: ${SITE}`,
    `HMR Philippines - hmr.ph\nPrices are as listed on hmr.ph on the day this email was sent and may change.\nYou are receiving this because you have bought ${cat} items from HMR. Unsubscribe: ${unsubscribeUrl}`,
  ].filter(Boolean).join("\n\n");
}
