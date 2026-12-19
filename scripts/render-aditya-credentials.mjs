#!/usr/bin/env node
/**
 * Render the owner-facing credentials checklist into a document that can be sent
 * to the business partner.
 *
 * Why a generator: CREDENTIALS-NEEDED.md is the single source of truth for the 36
 * items. Hand-copying them into a second file guarantees drift. This reads the
 * markdown and emits a self-contained HTML page (no external CSS, images or
 * scripts) with the internal-only parts removed:
 *   - "Source:" lines point at internal repo paths and are dropped.
 *   - "Safe handover:" is dropped; one handover rule is stated once at the top.
 *   - The "Tomorrow?" framing and the owner-only "not possible" section are not
 *     reproduced at all.
 *
 * Usage: node scripts/render-aditya-credentials.mjs [--date YYYY-MM-DD]
 *   in : <BURGONOMICS_COMMS_DIR>/CREDENTIALS-NEEDED.md
 *   out: <BURGONOMICS_COMMS_DIR>/ADITYA-CREDENTIALS-LIST.html
 * BURGONOMICS_COMMS_DIR defaults to the sibling ../Burgonomics-comms checkout.
 *
 * The "prepared" date is data, never a constant: --date wins, otherwise the
 * first labelled (or first plain) date in the source checklist is used. With
 * neither, the date is omitted rather than invented.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const COMMS_DIR = process.env.BURGONOMICS_COMMS_DIR || path.resolve(process.cwd(), '..', 'Burgonomics-comms');
const IN = path.join(COMMS_DIR, 'CREDENTIALS-NEEDED.md');
const OUT = path.join(COMMS_DIR, 'ADITYA-CREDENTIALS-LIST.html');

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const escape = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function argvValue(name) {
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === `--${name}`) return argv[index + 1] ?? '';
    if (argv[index].startsWith(`--${name}=`)) return argv[index].slice(name.length + 3);
  }
  return null;
}

/** Normalise YYYY-MM-DD or "D Month YYYY" to { year, month, day }, else null. */
function parseDate(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) {
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { year: Number(iso[1]), month, day };
    return null;
  }
  const words = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(text);
  if (!words) return null;
  const month = MONTHS.findIndex((name) => name.toLowerCase() === words[2].toLowerCase()) + 1;
  if (!month) return null;
  return { year: Number(words[3]), month, day: Number(words[1]) };
}

const displayDate = (date) => `${date.day} ${MONTHS[date.month - 1]} ${date.year}`;

/** First labelled date in the checklist, else its first ISO/worded date. */
function dateFromChecklist(text) {
  const labelled =
    /(?:prepared|updated|last updated|as of|date)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/i.exec(text);
  if (labelled) return parseDate(labelled[1]);
  const iso = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(text);
  if (iso) return parseDate(iso[1]);
  const words = /\b(\d{1,2}\s+[A-Za-z]+\s+20\d{2})\b/.exec(text);
  return words ? parseDate(words[1]) : null;
}

const sourceText = readFileSync(IN, 'utf8').replace(/^\uFEFF/, '');
const requestedDate = argvValue('date');
const preparedDate = requestedDate !== null ? parseDate(requestedDate) : dateFromChecklist(sourceText);
if (requestedDate !== null && !preparedDate) {
  console.error(`--date is not a recognised date: ${requestedDate || '(empty)'} (use YYYY-MM-DD or "D Month YYYY")`);
  process.exit(1);
}
const preparedLabel = preparedDate ? `prepared ${displayDate(preparedDate)} · ` : '';

const lines = sourceText.split(/\r?\n/);

const sections = [];
let section = null;
let item = null;
let field = null;

const FIELD_RE = /^- \*\*(What it is|Why we need it|Who provides it|Safe handover|Status):\*\*\s*(.*)$/;
const SKIP_SECTIONS = new Set(['Top 5 to do first']);

function closeItem() {
  if (item) section.items.push(item);
  item = null;
  field = null;
}

for (const raw of lines) {
  const line = raw.trimEnd();
  const h2 = /^##\s+(.+)$/.exec(line);
  if (h2) {
    closeItem();
    const title = h2[1].trim();
    if (SKIP_SECTIONS.has(title)) {
      section = null;
      continue;
    }
    section = { title, items: [] };
    sections.push(section);
    continue;
  }
  const h3 = /^###\s+(\d+)\.\s+(.+)$/.exec(line);
  if (h3 && section) {
    closeItem();
    item = { number: Number(h3[1]), title: h3[2].trim(), fields: {} };
    continue;
  }
  if (!item) continue;
  const f = FIELD_RE.exec(line);
  if (f) {
    field = f[1];
    item.fields[field] = f[2].trim();
    continue;
  }
  if (/^#{1,3}\s/.test(line)) {
    closeItem();
    continue;
  }
  // Continuation of a bullet that wrapped onto the next line.
  if (field && line.trim() && !line.trim().startsWith('-')) {
    item.fields[field] = `${item.fields[field]} ${line.trim()}`.replace(/\s+/g, ' ');
  }
}
closeItem();

const items = sections.flatMap((s) => s.items);
if (items.length === 0) {
  console.error('No items parsed from the checklist; refusing to write an empty document.');
  process.exit(1);
}

const statusClass = (status = '') => {
  const s = status.toLowerCase();
  if (s.startsWith('needed')) return 'needed';
  if (s.startsWith('received')) return 'received';
  if (s.startsWith('not needed')) return 'later';
  return 'needed';
};

const sectionsHtml = sections
  .filter((s) => s.items.length)
  .map(
    (s) => `
    <section>
      <h2>${escape(s.title)}</h2>
      ${s.items
        .map(
          (i) => `
        <article class="item">
          <div class="head">
            <span class="num">${i.number}</span>
            <h3>${escape(i.title)}</h3>
            <span class="tag ${statusClass(i.fields.Status)}">${escape((i.fields.Status || 'Needed').split('(')[0].trim())}</span>
          </div>
          ${i.fields['What it is'] ? `<p><span class="k">What it is:</span> ${escape(i.fields['What it is'])}</p>` : ''}
          ${i.fields['Why we need it'] ? `<p><span class="k">Why it matters:</span> ${escape(i.fields['Why we need it'])}</p>` : ''}
          ${i.fields['Who provides it'] ? `<p><span class="k">Who provides it:</span> ${escape(i.fields['Who provides it'])}</p>` : ''}
        </article>`,
        )
        .join('')}
    </section>`,
  )
  .join('');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Burgonomics — what we need from you for the Play Store and App Store launch</title>
<style>
  :root { color-scheme: light dark; --ink:#111; --muted:#5b5b5b; --line:#ddd; --bg:#fff; --card:#fafafa; --accent:#c2410c; }
  @media (prefers-color-scheme: dark) { :root { --ink:#eee; --muted:#a8a8a8; --line:#333; --bg:#121212; --card:#1b1b1b; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px 20px 60px; background:var(--bg); color:var(--ink);
         font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  main { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 28px; line-height:1.25; margin: 0 0 6px; }
  .sub { color:var(--muted); margin: 0 0 22px; }
  h2 { font-size: 19px; margin: 34px 0 10px; padding-bottom:6px; border-bottom:1px solid var(--line); }
  .item { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin: 10px 0; }
  .head { display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; }
  .num { font-weight:700; color:var(--accent); min-width: 22px; }
  .item h3 { font-size: 16px; margin: 0; flex: 1 1 320px; }
  .tag { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; padding: 2px 8px; border-radius: 999px; border:1px solid var(--line); color:var(--muted); }
  .tag.needed { color:#b91c1c; border-color:#b91c1c66; }
  .tag.received { color:#15803d; border-color:#15803d66; }
  .item p { margin: 8px 0 0; }
  .k { color: var(--muted); font-weight: 600; }
  .rule { border-left: 3px solid var(--accent); padding: 10px 14px; background: var(--card); border-radius: 6px; margin: 18px 0; }
  footer { margin-top: 40px; color: var(--muted); font-size: 14px; border-top:1px solid var(--line); padding-top:14px; }
</style>
</head>
<body>
<main>
  <h1>What we need from you for the Play Store and App Store launch</h1>
  <p class="sub">Burgonomics · ${preparedLabel}${items.length} items</p>

  <div class="rule">
    <strong>How to send a secret.</strong> Keys, tokens and passwords should never go through
    WhatsApp or email. Use a password-manager share, or enter them directly in the provider's own
    console. The items below are <em>names</em> — this document contains no secret value.
  </div>

  <div class="rule">
    <strong>The long pole is the D-U-N-S number, then Apple.</strong> It is free, but Dun &amp;
    Bradstreet says issuing it can take up to <strong>30 days</strong>, and Apple's organisation
    enrolment then runs its own business check. Until that exists the iPhone app cannot be
    submitted at all.
    <br><br>
    On Android, please open an <strong>organisation</strong> Play Console account, not a personal
    one: a personal account created after 13 November 2023 must first run a closed test with
    <strong>12 testers opted in for 14 unbroken days</strong> before it can publish. Google's
    testing page is scoped to personal accounts. Either way the organisation account needs the
    D-U-N-S number, so the two tracks share the same first step.
  </div>

  ${sectionsHtml}

  <footer>
    Items marked <strong>Needed</strong> are not yet usable for launch. Items marked
    <strong>Received</strong> already exist and only need reconfirming before launch. Anything that
    is already in place on our side — the Android signing keys, the app icons, the iOS privacy
    manifests, the listing drafts — is not asked for here.
  </footer>
</main>
</body>
</html>
`;

writeFileSync(OUT, html, 'utf8');
console.log(`parsed ${items.length} items across ${sections.filter((s) => s.items.length).length} sections`);
console.log(`wrote ${OUT} (${Buffer.byteLength(html, 'utf8')} bytes)`);
