#!/usr/bin/env node
/**
 * Verify the pilot kitchen login through the REAL partner console.
 *
 * Why this exists
 * ---------------
 * fix-kitchen-login-role.mjs proved the account can sign in and that the
 * security rules let it read its own branch's orders (HTTP 200) and not another
 * branch's (HTTP 403). That is a REST proof. It does not prove the console
 * itself accepts the account, lands it on the Kitchen screen, and can run the
 * live order query the screen depends on. This script does that, headless, in a
 * throwaway browser profile, so nothing touches anyone's real browser.
 *
 * Secret handling: the password is read from the credentials file and typed
 * into the page. It is never printed; every line this script logs is scrubbed
 * of it first. The browser context is ephemeral, so no session survives the run.
 *
 * Usage
 *   node scripts/pilot-20261128/verify-kitchen-ui.mjs --creds <PILOT-KITCHEN-LOGIN.md> --out <dir>
 *
 * Exit: 0 = every check passed, 1 = a check failed, 2 = usage/credential error.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const CONSOLE = 'https://burgonomics-partner.web.app';
const PROBLEM_RE = /permission|insufficient|requires an index|FAILED_PRECONDITION|unauthenticated|access denied/i;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--creds' || t === '--out') {
      opts[t.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${t}`);
    }
  }
  if (!opts.creds || !opts.out) throw new Error('--creds and --out are required');
  return opts;
}

function readCreds(file) {
  const text = readFileSync(file, 'utf8');
  const email = (text.match(/\|\s*Email\s*\|\s*([^|\s]+)\s*\|/) || [])[1];
  const password = (text.match(/\|\s*Password\s*\|\s*([^|\s]+)\s*\|/) || [])[1];
  if (!email || !password) throw new Error('Could not read email/password from the credentials file.');
  return { email, password };
}

async function firstVisible(page, selectors) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.count()) return loc;
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { email, password } = readCreds(opts.creds);
  const scrub = (s) => String(s).split(password).join('[REDACTED]');
  const lines = [];
  const say = (s) => {
    const clean = scrub(s);
    lines.push(clean);
    console.log(clean);
  };

  say(`ran_at   : ${new Date().toISOString()}`);
  say(`console  : ${CONSOLE}`);
  say(`account  : ${email}`);
  say('password : read from the credentials file, never printed');
  say('browser  : headless system Edge, fresh ephemeral profile');

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (m) => {
    const text = scrub(m.text());
    if ((m.type() === 'error' || m.type() === 'warning') && PROBLEM_RE.test(text)) {
      problems.push(`${m.type()}: ${text.slice(0, 240)}`);
    }
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${scrub(e.message).slice(0, 240)}`));

  const results = {};
  try {
    await page.goto(`${CONSOLE}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // The console is a client-rendered app: the form exists only after its JS
    // runs, so wait for the password field rather than reading the bare HTML.
    await page.waitForSelector('input[type="password"]', { timeout: 45000 });
    const labelled = page.getByLabel('Operator Email');
    const emailBox = (await labelled.count())
      ? labelled.first()
      : await firstVisible(page, ['input[type="email"]', 'input[autocomplete="username"]', 'input[name="email"]', 'input[type="text"]']);
    const passBox = await firstVisible(page, ['input[type="password"]']);
    if (!emailBox || !passBox) throw new Error('Login form fields not found.');
    await emailBox.fill(email);
    await passBox.fill(password);
    await page.getByRole('button', { name: /sign in/i }).first().click();

    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(4000);
    const landed = new URL(page.url()).pathname;
    const bodyAfterLogin = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    results.login = !landed.startsWith('/login') && !/access denied/i.test(bodyAfterLogin);
    say(`LOGIN        : ${results.login ? 'PASS' : 'FAIL'} (landed on ${landed})`);

    if (!landed.startsWith('/kds')) {
      await page.goto(`${CONSOLE}/kds`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
    // Give the live order listener time to attach and report any rule/index error.
    await page.waitForTimeout(10000);
    const kdsPath = new URL(page.url()).pathname;
    const kdsText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: join(opts.out, '44-kds.png') });
    // The first screen is a one-time "enable the order alarm" prompt (browsers
    // block sound until a tap). A real kitchen must press "Enable Audio Alarm".
    // Headless has no speakers, so dismiss it here only to photograph the board.
    const notNow = page.getByRole('button', { name: /not now/i }).first();
    if (await notNow.count()) {
      await notNow.click().catch(() => {});
      await page.waitForTimeout(1500);
      await page.screenshot({ path: join(opts.out, '44-kds-board.png') });
      say('ALARM PROMPT : shown on first load (kitchen must tap "Enable Audio Alarm"); dismissed here for the board photo');
    }
    results.kdsRoute = kdsPath.startsWith('/kds');
    say(`KDS ROUTE    : ${results.kdsRoute ? 'PASS' : 'FAIL'} (${kdsPath})`);
    say(`KDS TEXT     : ${scrub(kdsText).slice(0, 400)}`);

    const stored = await page.evaluate(() => localStorage.getItem('burgonomics-partner-app-storage'));
    let selected = null;
    try {
      selected = JSON.parse(stored || 'null')?.state?.selectedBranchId ?? null;
    } catch {
      selected = 'unreadable';
    }
    say(`OUTLET PICK  : selectedBranchId=${JSON.stringify(selected)} (null or mansi-circle is safe; any other value blanks the board)`);

    await page.goto(`${CONSOLE}/admin`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);
    const adminPath = new URL(page.url()).pathname;
    await page.screenshot({ path: join(opts.out, '44-admin-bounce.png') });
    results.adminBlocked = !adminPath.startsWith('/admin');
    say(`ADMIN BLOCKED: ${results.adminBlocked ? 'PASS' : 'FAIL'} (/admin -> ${adminPath})`);

    results.noRuleErrors = problems.length === 0;
    say(`RULE/INDEX   : ${results.noRuleErrors ? 'PASS (no permission or index errors in the console)' : `FAIL (${problems.length})`}`);
    for (const p of problems.slice(0, 10)) say(`  ${p}`);
  } catch (err) {
    say(`ERROR        : ${scrub(err?.message || err)}`);
    results.error = true;
  } finally {
    await context.close();
    await browser.close();
  }

  const ok = !results.error && results.login && results.kdsRoute && results.adminBlocked && results.noRuleErrors;
  say(`VERDICT      : ${ok ? 'PASS' : 'FAIL'}`);
  writeFileSync(join(opts.out, '44-kitchen-ui-verify.txt'), `${lines.join('\n')}\n`, 'utf8');
  return ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(2);
  });
