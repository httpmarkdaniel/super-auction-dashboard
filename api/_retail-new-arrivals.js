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

export const FROM = "🇵🇭 HMR Philippines <info@hmr.ph>"; // user, 2026-12-09; PH flag added 2026-12-10
export const SITE = "https://hmr.ph";
export const LOGO_URL = "https://hmr.ph/images/redesign/hmr-ph-logo.png";
// Top 10 by stock, then a "See More" button to browse the rest (user,
// 2026-12-10).
export const MAX_ITEMS = 10;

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
// hmr.ph stock (posting quantity), most first, then price.
// `fromDate` (default `date`) widens the window to several days: the email goes
// out Tue/Thu/Sat and covers everything barcoded since the previous send.
export async function getNewArrivals(client, date, fromDate = date) {
  const rows = await query(
    client,
    `WITH inv AS (
        SELECT barcode,
          any(category_name) AS category,
          any(store_name) AS store,
          min(created_time) AS barcoded_at
        FROM xv3.mart_level_of_inventory
        WHERE toDate(created_time) BETWEEN toDate({fromDate:String}) AND toDate({date:String})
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
          argMax(quantity, updated_at) AS stock,
          argMax(categories, updated_at) AS site_cats,
          argMax(published_date, updated_at) AS pub,
          argMax(unpublished_date, updated_at) AS unpub,
          argMax(deleted_at, updated_at) AS del,
          argMax(type, updated_at) AS type
        FROM cms.stg_cms_postings
        WHERE posting_id IN (SELECT posting_id FROM pi)
        GROUP BY posting_id)
    SELECT inv.barcode AS barcode, inv.category AS category, inv.store AS store,
      p.posting_id AS posting_id, p.name AS name, p.slug AS slug, p.banner AS banner, p.price AS price, p.stock AS stock, p.site_cats AS site_cats
    FROM inv
    JOIN pi ON pi.sku = inv.barcode
    JOIN p ON p.posting_id = pi.posting_id
    WHERE p.pub IS NOT NULL AND p.del IS NULL AND (p.unpub IS NULL OR p.unpub < p.pub)
      AND p.type = 'Public' AND p.slug IS NOT NULL AND p.slug != ''`,
    { date, fromDate }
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
      stock: Number(r.stock) || 0,
      // hmr.ph's own category id (cms categories, e.g. [945] = Power Tools):
      // the New Arrivals page filters on it (#/?sub_categories=945).
      siteCat: (String(r.site_cats || "").match(/\d+/) || [""])[0],
      store: r.store || "",
    };
    if (!byCat.has(r.category)) byCat.set(r.category, []);
    byCat.get(r.category).push(item);
  }
  // Most stock first (user, 2026-12-10: "top 10 with the most stock"), then price.
  for (const items of byCat.values()) items.sort((a, b) => b.stock - a.stock || b.price - a.price);
  return byCat;
}

// Customers whose Primary Category of Interest is one of `categories`.
// A customer = one POS customer_id (user, 2026-12-10: group by customer ID,
// not by name — names merge different people who share a name). Primary
// category = the category on the most invoice lines (rows) of that customer,
// ignoring quantity and amount (user, 2026-12-10). One row per email address
// (lowercased); the customer who bought most recently with it wins.
// Only purchases in the last `months` months count, both for "bought
// recently" and for working out the category (user, 2026-12-11: "last 24
// months instead of all history"). Set by env NA_RECENCY_MONTHS.
// The top category needs at least `minLines` invoice lines in that window
// (user, 2026-12-11: "at least 2-3 lines in that category before they
// count"). Set by env NA_MIN_LINES. Exact counts; a tie goes to the category
// bought most recently.
export async function getRecipients(
  client,
  categories,
  months = Number(process.env.NA_RECENCY_MONTHS) || 24,
  minLines = Math.max(1, Number(process.env.NA_MIN_LINES) || 2)
) {
  if (!categories.length) return [];
  return query(
    client,
    `WITH lines AS (
        SELECT customer_id, customer_name, customer_email, category_name, transaction_date
        FROM xv3.mart_invoice_items
        WHERE ${NAMED_WHERE}
          AND transaction_date >= subtractMonths(now(), {months:UInt32})),
      per_cat AS (
        SELECT customer_id, category_name, count() AS n, max(transaction_date) AS cat_last
        FROM lines
        WHERE category_name IS NOT NULL AND category_name != ''
        GROUP BY customer_id, category_name),
      top AS (
        SELECT customer_id,
          argMax(category_name, (n, cat_last)) AS c_cat,
          max(n) AS c_lines
        FROM per_cat
        GROUP BY customer_id),
      who AS (
        SELECT customer_id,
          argMax(customer_name, transaction_date) AS c_name,
          trim(argMax(customer_email, transaction_date)) AS c_email,
          max(transaction_date) AS last_at
        FROM lines
        GROUP BY customer_id)
     SELECT lower(c_email) AS email,
        argMax(c_name, last_at) AS name,
        argMax(c_cat, last_at) AS category,
        toString(argMax(who.customer_id, last_at)) AS customer_id
     FROM who
     JOIN top ON top.customer_id = who.customer_id
     WHERE match(c_email, {re:String}) AND c_cat IN {cats:Array(String)}
       AND c_lines >= {minLines:UInt32}
     GROUP BY lower(c_email)`,
    { cats: categories, re: EMAIL_RE, months, minLines }
  );
}

// Why each recipient got their category (user, 2026-12-11: the tracker should
// show "all related details why those ppl belong to that category").
// `people` = [{ customer_id, category }]; `months` = the purchase window the
// rule used (0 = all history, the rule before 2026-12-11). Per customer:
// total invoice lines, lines + last purchase in the sent category, its rank,
// the top 3 categories, and the 5 most recent items bought in it.
export async function getEvidence(client, people, months = 24) {
  const ids = people.map((p) => String(p.customer_id)).filter((s) => /^\d+$/.test(s));
  if (!ids.length) return new Map();
  const cats = people.filter((p) => /^\d+$/.test(String(p.customer_id))).map((p) => p.category);
  const window = months > 0 ? "AND transaction_date >= subtractMonths(now(), {months:UInt32})" : "";
  const where = `${NAMED_WHERE} AND customer_id IN {ids:Array(Int64)} ${window}
    AND category_name IS NOT NULL AND category_name != ''`;
  const params = { ids: ids.map(Number), cats, months };
  const [catRows, itemRows] = await Promise.all([
    query(
      client,
      `SELECT toString(customer_id) AS id, category_name AS c, count() AS n,
          toString(toDate(max(transaction_date))) AS last
       FROM xv3.mart_invoice_items WHERE ${where}
       GROUP BY customer_id, category_name`,
      params
    ),
    query(
      client,
      `SELECT toString(customer_id) AS id, ifNull(product_name, item_description) AS name,
          toString(toDate(transaction_date)) AS date, store_name AS store,
          toFloat64(ifNull(invoice_item_sold_amount, 0)) AS amount
       FROM xv3.mart_invoice_items
       WHERE ${where} AND category_name = {cats:Array(String)}[indexOf({ids:Array(Int64)}, customer_id)]
       ORDER BY transaction_date DESC
       LIMIT 5 BY customer_id`,
      params
    ),
  ]);
  const byId = new Map();
  for (const r of catRows) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push({ c: r.c, n: Number(r.n), last: r.last });
  }
  const itemsById = new Map();
  for (const r of itemRows) {
    if (!itemsById.has(r.id)) itemsById.set(r.id, []);
    itemsById.get(r.id).push({ name: String(r.name || "").trim(), date: r.date, store: r.store || "", amount: Number(r.amount) || 0 });
  }
  const out = new Map();
  for (const p of people) {
    const id = String(p.customer_id);
    // Equal counts: the sent category first (a same-day tie the send broke by
    // purchase time), then the most recent.
    const list = (byId.get(id) || []).sort(
      (a, b) => b.n - a.n || (b.c === p.category) - (a.c === p.category) || b.last.localeCompare(a.last)
    );
    const i = list.findIndex((x) => x.c === p.category);
    out.set(id, {
      months,
      totalLines: list.reduce((s, x) => s + x.n, 0),
      categoryLines: i >= 0 ? list[i].n : 0,
      categoryLast: i >= 0 ? list[i].last : null,
      rank: i >= 0 ? i + 1 : null,
      tiedWith: i >= 0 ? list.filter((x, k) => k !== i && x.n === list[i].n).map((x) => x.c) : [],
      categoriesBought: list.length,
      top: list.slice(0, 3).map((x) => ({ category: x.c, lines: x.n, last: x.last })),
      recentItems: itemsById.get(id) || [],
    });
  }
  return out;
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

// Layout follows HMR's own Resend campaign email (user, 2026-12-10: "something
// like this", the Expressi "NEW ARRIVAL" mail): navy nav bar with an orange
// rule, navy hero with an orange kicker pill, Arial Black headings, grey
// product tiles with an orange VIEW ITEM button, navy "shop all" button,
// navy closing block and navy footer with the white HMR.PH logo.
const NAVY = "#0a214a";
const NAVY_DEEP = "#071a3c";
const ORANGE = "#f9781e";
const TILE = "#f4f6f9";
const HEAVY = "'Arial Black',Arial,Helvetica,sans-serif";
const SANS = "Arial,Helvetica,sans-serif";
const FOOTER_LOGO = "https://hmr.ph/images/hmr-ph-header-logo.png";
const NUMBER_WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"];

// UTM-tagged link, like the campaign emails (utm_campaign=RETAIL_NEW_ARRIVALS).
function track(url, content) {
  const [base, hash] = String(url).split("#");
  const q = `utm_source=email&utm_medium=email&utm_campaign=RETAIL_NEW_ARRIVALS&utm_content=${encodeURIComponent(content)}`;
  return `${base}${base.includes("?") ? "&" : "?"}${q}${hash ? "#" + hash : ""}`;
}

function catalogCell(item, n) {
  if (!item) return "";
  const { name, condition } = cleanName(item.name);
  const kicker = [condition, storeLabel(item.store)].filter(Boolean).join(" &middot; ");
  const img = esc(track(item.url, `item_${n}_image`));
  const btn = esc(track(item.url, `item_${n}_button`));
  // Fluid tile: 265px max, so two sit side by side in the 530px content area and
  // phones get one full-width tile per row even when the app drops <style>.
  return `<!--[if mso]><td width="265" valign="top"><![endif]--><div class="tile" style="display:inline-block;vertical-align:top;width:100%;max-width:265px;text-align:left;"><div style="padding:0 7px 20px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${TILE};border-radius:6px;">
      <tr><td class="pimg" height="188" background="${esc(item.image)}" bgcolor="${TILE}" style="height:188px;background-color:${TILE};background-image:url('${esc(item.image)}');background-size:cover;background-position:center center;background-repeat:no-repeat;border-radius:6px 6px 0 0;">
        <!--[if mso]><img src="${esc(item.image)}" alt="${esc(name)}" width="250" height="188" style="display:block;width:250px;height:188px;"><![endif]-->
        <a href="${img}" title="${esc(name)}" style="display:block;height:188px;line-height:188px;font-size:0;text-decoration:none;">&nbsp;</a>
      </td></tr>
      <tr><td class="tilebody" style="padding:14px 16px 16px;">
        <!-- Branch line gets two lines so long branch names are never cut on phones. -->
        <p class="kick" style="margin:0;height:28px;max-height:28px;overflow:hidden;font:bold 10px/14px ${SANS};color:${ORANGE};letter-spacing:1px;text-transform:uppercase;">${kicker}</p>
        <!-- Two lines reserved for the name so tiles in a row end level. -->
        <p class="pname" style="margin:6px 0 0;height:38px;max-height:38px;overflow:hidden;font:bold 14px/19px ${SANS};color:${NAVY};">${esc(name)}</p>
        <p style="margin:6px 0 0;font:900 20px/24px ${HEAVY};color:${NAVY};">${pesoShort(item.price)}</p>
        <p style="margin:12px 0 0;"><a href="${btn}" style="display:inline-block;background-color:${ORANGE};border:1px solid ${ORANGE};color:${NAVY};font:900 12px/14px ${HEAVY};letter-spacing:1px;text-transform:uppercase;text-decoration:none;padding:11px 20px;border-radius:3px;">View Item</a></p>
      </td></tr>
    </table>
  </div></div><!--[if mso]></td><![endif]-->`;
}

// "See More" = hmr.ph New Arrivals filtered to the customer's category
// (user, 2026-12-10). The category id is the one most of the items carry;
// with none, the unfiltered page.
export function seeMoreUrl(items) {
  const n = {};
  for (const it of items) if (it.siteCat) n[it.siteCat] = (n[it.siteCat] || 0) + 1;
  const id = Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0];
  return `${SITE}/search/offers/new-arrivals` + (id ? `#/?page=1&sub_categories=${id}` : "");
}

// Price-first subject (user, 2026-12-10): "Power Tools from ₱1,299: 10 new
// arrivals at HMR" / "Accessories from ₱499: new arrival at HMR". `items` =
// the items shown in the email; "from" = the lowest price among them.
export function subjectFor(category, date, items) {
  const cat = titleCase(category);
  const list = Array.isArray(items) ? items : [];
  const prices = list.map((it) => Number(it.price)).filter((n) => n > 0);
  const from = prices.length ? ` from ₱${Math.min(...prices).toLocaleString("en-PH", { maximumFractionDigits: 0 })}` : "";
  const n = list.length;
  if (!n) return `New ${cat} at HMR - ${prettyDate(date)}`;
  return `${cat}${from}: ${n === 1 ? "new arrival" : `${n} new arrivals`} at HMR`;
}

// One email for one category. `unsubscribeUrl` goes in the footer.
export function renderEmail({ category, items, date, unsubscribeUrl }) {
  const shown = items.slice(0, MAX_ITEMS);
  const cat = titleCase(category);
  const rows = [];
  for (let i = 0; i < shown.length; i += 2) {
    rows.push(`<!--[if mso]><tr><![endif]-->${catalogCell(shown[i], i + 1)}${catalogCell(shown[i + 1], i + 2)}<!--[if mso]></tr><![endif]-->`);
  }
  const finds = shown.length <= 12 ? `${NUMBER_WORDS[shown.length]} find${shown.length === 1 ? "" : "s"}` : `${shown.length} finds`;
  const nav = [
    ["New Arrivals", `${SITE}/search/offers/new-arrivals`, "nav_new_arrivals"],
    ["Sale Items", `${SITE}/search/offers/on-sale-items`, "nav_sale_items"],
    ["Our Branches", `${SITE}/store-list`, "nav_branches"],
    ["Contact Us", `${SITE}/contact-us`, "nav_contact"],
  ].map(([label, url, c]) => `<td class="nav" align="center" width="25%" style="padding:15px 4px;font:900 14px/18px ${HEAVY};letter-spacing:0.4px;"><a href="${esc(track(url, c))}" style="color:#ffffff;text-decoration:none;text-transform:uppercase;">${label}</a></td>`).join("");
  const footLink = (label, url, c) => `<a href="${esc(track(url, c))}" style="color:#c9d6ea;text-decoration:none;">${label}</a>`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subjectFor(category, date, items.slice(0, MAX_ITEMS)))}</title>
<style>
@media only screen and (max-width:620px){
  .wrap{width:100% !important;}
  .px{padding-left:20px !important;padding-right:20px !important;}
  .stack{display:block !important;width:100% !important;}
  .tile{max-width:100% !important;}
  .nav{font-size:11px !important;padding:12px 2px !important;}
  .h1{font-size:34px !important;line-height:36px !important;}
  .kick,.pname{height:auto !important;max-height:none !important;}
  .tilebody{padding:14px 16px 18px !important;}
  .pimg{height:220px !important;}
  .pimg a{height:220px !important;line-height:220px !important;}
  .fine{font-size:12px !important;line-height:19px !important;}
}
</style></head>
<body style="margin:0;padding:0;background:${TILE};">
<div style="display:none;max-height:0;overflow:hidden;">${items.length} new ${esc(cat)} item${items.length === 1 ? "" : "s"} now on hmr.ph.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${TILE};">
<tr><td align="center" style="padding:0;">
  <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
  <table class="wrap" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;">
    <tr><td align="center" style="background-color:${NAVY_DEEP};padding:18px 20px 14px;"><a href="${esc(track(SITE + "/", "header_logo"))}"><img src="${FOOTER_LOGO}" alt="HMR.PH" width="130" style="display:block;width:130px;height:auto;border:0;margin:0 auto;"></a></td></tr>
    <tr><td style="background-color:${NAVY};border-bottom:4px solid ${ORANGE};"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${nav}</tr></table></td></tr>
    <tr><td class="px" align="center" style="background-color:${NAVY};padding:34px 40px 36px;">
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto 16px;"><tr><td style="background-color:${ORANGE};border-radius:3px;padding:8px 16px;font:bold 12px/14px ${SANS};color:${NAVY};letter-spacing:2.5px;text-transform:uppercase;white-space:nowrap;">${esc(prettyDate(date))}</td></tr></table>
      <p class="h1" style="margin:0;font:900 44px/46px ${HEAVY};color:#ffffff;letter-spacing:-1.5px;text-transform:uppercase;">New</p>
      <p class="h1" style="margin:0;font:900 44px/46px ${HEAVY};color:${ORANGE};letter-spacing:-1.5px;text-transform:uppercase;">Arrivals.</p>
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:18px auto 0;"><tr><td width="64" height="4" style="width:64px;height:4px;background-color:${ORANGE};font-size:0;line-height:0;">&nbsp;</td></tr></table>
    </td></tr>
    <tr><td class="px" style="padding:30px 35px 6px;">
      <p style="margin:0 0 8px;text-align:center;font:bold 12px/16px ${SANS};color:${ORANGE};letter-spacing:3px;text-transform:uppercase;">${finds}</p>
      <p style="margin:0 0 22px;text-align:center;font:900 26px/31px ${HEAVY};color:${NAVY};letter-spacing:-0.5px;text-transform:uppercase;">${esc(cat)}</p>
      <div style="font-size:0;line-height:0;text-align:center;"><!--[if mso]><table role="presentation" width="530" cellpadding="0" cellspacing="0"><![endif]-->${rows.join("")}<!--[if mso]></table><![endif]--></div>
    </td></tr>
    <tr><td class="px" align="center" style="padding:6px 40px 34px;">
      <a href="${esc(track(seeMoreUrl(items), "cta_primary"))}" style="display:inline-block;background-color:${NAVY};border:1px solid ${NAVY};color:#ffffff;font:900 17px/20px ${HEAVY};letter-spacing:1px;text-transform:uppercase;text-decoration:none;padding:17px 40px;border-radius:4px;">See More</a>
    </td></tr>
    <tr><td class="px" align="center" style="background-color:${NAVY};padding:36px 40px;">
      <p style="margin:0 0 12px;font:900 28px/34px ${HEAVY};color:#ffffff;letter-spacing:-0.6px;text-transform:uppercase;">Real brands.<br><span style="color:${ORANGE};">Surplus prices.</span></p>
      <p style="margin:0 0 24px;font:15px/25px ${SANS};color:#c9d6ea;">Stock moves fast and rarely comes back in the same model. New items land at HMR.PH and in our branches every day.</p>
      <a href="${esc(track(SITE + "/search/offers/hot-finds", "cta_closing"))}" style="display:inline-block;background-color:${ORANGE};border:1px solid ${ORANGE};color:${NAVY};font:900 17px/20px ${HEAVY};letter-spacing:1px;text-transform:uppercase;text-decoration:none;padding:17px 44px;border-radius:4px;">Shop hot finds</a>
    </td></tr>
    <tr><td class="px" align="center" style="background-color:${NAVY_DEEP};padding:28px 40px 34px;">
      <a href="${esc(track(SITE + "/", "footer_logo"))}"><img src="${FOOTER_LOGO}" alt="HMR.PH" width="150" style="display:block;width:150px;height:auto;border:0;margin:0 auto 16px;"></a>
      <p style="margin:0 0 16px;font:12px/20px ${SANS};color:#7f92b3;">${footLink("Shop", SITE + "/", "footer_shop")} <span style="color:#3c5480;">|</span> ${footLink("Auctions", SITE + "/auctions", "footer_auctions")} <span style="color:#3c5480;">|</span> ${footLink("Our Branches", SITE + "/store-list", "footer_branches")} <span style="color:#3c5480;">|</span> ${footLink("Contact", SITE + "/contact-us", "footer_contact")}</p>
      <p class="fine" style="margin:0;font:11px/18px ${SANS};color:#6b7f9f;">HMR Philippines &middot; <a href="${SITE}" style="color:#8ea3c4;text-decoration:none;">hmr.ph</a><br>Prices are as listed on hmr.ph on the day this email was sent and may change.<br>You are receiving this because you have bought ${esc(cat)} items from HMR. <a href="${esc(unsubscribeUrl)}" style="color:#8ea3c4;text-decoration:underline;">Unsubscribe</a></p>
    </td></tr>
  </table>
  <!--[if mso]></td></tr></table><![endif]-->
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
    `See More: ${seeMoreUrl(items)}`,
    `HMR Philippines - hmr.ph\nPrices are as listed on hmr.ph on the day this email was sent and may change.\nYou are receiving this because you have bought ${cat} items from HMR. Unsubscribe: ${unsubscribeUrl}`,
  ].filter(Boolean).join("\n\n");
}
