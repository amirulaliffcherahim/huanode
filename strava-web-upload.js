/**
 * Strava web uploader (no API, no OAuth).
 *
 * Drives https://www.strava.com/upload/select with Playwright and drops a .fit
 * file on the page, exactly like a human would. Needs a logged-in Strava
 * session: either a persistent browser profile (STRAVA_PROFILE) that was signed
 * in once, or a session cookie supplied via STRAVA_SESSION_COOKIE.
 *
 * Usage:
 *   node strava-web-upload.js /tmp/dec8-run.fit
 *   STRAVA_WEB_DRY=1 node strava-web-upload.js /tmp/dec8-run.fit   # upload, don't save
 *
 * Env:
 *   STRAVA_PROFILE         profile dir (default ~/.hua-strava-profile)
 *   STRAVA_SESSION_COOKIE  value of the `_strava4_session` cookie
 *   STRAVA_COOKIE_FILE     file holding that value (default ~/.strava-cookie)
 *   STRAVA_WEB_DRY         "1" = stop after the preview parses
 *   PLAYWRIGHT_PATH        module path override
 *   STRAVA_WEB_SHOTS       screenshot dir (default /tmp/strava-web)
 *
 * Playwright is NOT a hua-node dependency; it is resolved from the kofi-mcp
 * install (or PLAYWRIGHT_PATH). The script exits 2 when no session is present,
 * so a caller can tell "needs login" apart from "upload failed".
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const UPLOAD_URL = 'https://www.strava.com/upload/select';

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    '/home/yuki/code/kofi-mcp/node_modules/playwright',
    'playwright',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      return require(c);
    } catch (_) {}
  }
  throw new Error(
    'playwright not found — set PLAYWRIGHT_PATH or install it beside hua-node'
  );
}

/**
 * Validates and stores a Strava session cookie (mode 0600).
 * Returns { ok, path } or { ok:false, reason }; never throws on bad input.
 */
function writeSessionCookie(value, file) {
  const target = file || process.env.STRAVA_COOKIE_FILE || path.join(os.homedir(), ".strava-cookie");
  const v = String(value || "").trim().replace(/^"|"$/g, "").replace(/^'|'$/g, "");
  if (!/^[A-Za-z0-9_-]{16,120}$/.test(v)) {
    return { ok: false, reason: "cookie must be 16-120 url-safe characters" };
  }
  try {
    fs.writeFileSync(target, v, { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    return { ok: true, path: target, bytes: v.length };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
async function main() {
  const fitPath = process.argv[2];
  if (!fitPath || !fs.existsSync(fitPath)) {
    console.error(`usage: node strava-web-upload.js <file.fit>  (missing: ${fitPath})`);
    process.exit(64);
  }
  const shotsDir = process.env.STRAVA_WEB_SHOTS || '/tmp/strava-web';
  fs.mkdirSync(shotsDir, { recursive: true });
  const shot = async (page, name) => {
    const p = path.join(shotsDir, `${name}.png`);
    try {
      await page.screenshot({ path: p, fullPage: false });
    } catch (_) {}
    return p;
  };

  const { chromium } = loadPlaywright();
  const profile = process.env.STRAVA_PROFILE || path.join(os.homedir(), '.hua-strava-profile');
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1440, height: 1000 },
    locale: 'en-US',
  });

  const out = { ok: false, reason: null, url: null, saved: false, screenshots: [] };
  try {
    const cookieFile = process.env.STRAVA_COOKIE_FILE || path.join(os.homedir(), '.strava-cookie');
    const cookieValue =
      process.env.STRAVA_SESSION_COOKIE ||
      (fs.existsSync(cookieFile) ? fs.readFileSync(cookieFile, 'utf8').trim() : '');
    if (cookieValue) {
      await context.addCookies([
        {
          name: '_strava4_session',
          value: cookieValue,
          domain: '.strava.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'None',
        },
      ]);
    }

    const page = context.pages()[0] || (await context.newPage());
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(2500);
    out.url = page.url();
    out.screenshots.push(await shot(page, '1-landing'));

    const fileInputs = page.locator('input[type=file]');
    const inputCount = await fileInputs.count();
    if (inputCount === 0 || /\/login|\/session/i.test(page.url())) {
      out.reason = 'login_required';
      out.title = await page.title().catch(() => '');
      console.log(JSON.stringify(out, null, 2));
      process.exit(2);
    }

    await fileInputs.first().setInputFiles(fitPath);

    // Observed behaviours on /upload/select: the page may navigate straight to
    // the new activity, keep "Save & View" disabled while it parses, or answer
    // with a duplicate notice. Poll for whichever happens instead of assuming
    // one flow (the old code assumed a visible Save and mislabelled both real
    // outcomes).
    const bodyText = async () =>
      ((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ');
    // Two Save & View buttons exist; the first is display:none. Pick the one
    // that is actually rendered, and ignore a stale CSS 'disabled' class while
    // the DOM button itself is enabled.
    let saveBtn = null;
    // Resolve the visible Save button on every poll: at upload time the preview
    // (and therefore the button) does not exist yet, which is why a one-shot
    // lookup always ended as no_save_button.
    const visibleSave = async () => {
      const btns = page.locator('button.save-and-view, button:has-text("Save & View")');
      const n = await btns.count();
      for (let i = 0; i < n; i++) {
        const cand = btns.nth(i);
        if (await cand.isVisible().catch(() => false)) return cand;
      }
      return null;
    };

    let state = 'polling';
    for (let i = 0; i < 45; i++) {
      await page.waitForTimeout(2000);
      const m = page.url().match(/\/activities\/(\d+)/);
      if (m) {
        out.activityId = m[1];
        state = 'saved';
        break;
      }
      if (/\bduplicate of\b/i.test(await bodyText())) {
        state = 'duplicate';
        break;
      }
      const cand = await visibleSave();
      if (cand) {
        const disabled = await cand.isDisabled().catch(() => true);
        if (!disabled) {
          saveBtn = cand;
          state = 'ready';
          break;
        }
      }
    }

    out.state = state;
    out.preview = (await bodyText()).slice(0, 500);
    out.screenshots.push(await shot(page, '2-preview'));

    // Strava also auto-creates the activity the moment the file parses, so a
    // still-disabled Save button is not a failure. Confirm against the training
    // log by the date Strava echoed back in the preview.
    if (state === 'polling') {
      const m = String(out.preview).match(
        new RegExp('([0-9]{1,2})/([0-9]{1,2})/([0-9]{2,4})[ ]+[0-9.]+[ ]*km')
      );
      if (m) {
        const stamp = `${m[1]}/${m[2]}/${m[3]}`;
        try {
          const logPage = await context.newPage();
          await logPage.goto('https://www.strava.com/athlete/training', {
            waitUntil: 'domcontentloaded',
            timeout: 45000,
          });
          for (let i = 0; i < 12; i++) {
            await logPage.waitForTimeout(2500);
            const hit = await logPage.evaluate((needle) => {
              for (const a of document.querySelectorAll('a[href*="/activities/"]')) {
                const tr = a.closest('tr');
                const text = ((tr ? tr.innerText : a.innerText) || '').replace(/[ \t]+/g, ' ');
                if (text.includes(needle)) {
                  const id = (a.getAttribute('href') || '').match(/activities[/]([0-9]+)/);
                  if (id) return { id: id[1], text: text.slice(0, 90) };
                }
              }
              return null;
            }, stamp);
            if (hit) {
              out.activityId = hit.id;
              out.state = 'saved';
              out.row = hit.text;
              state = 'saved';
              break;
            }
          }
          await logPage.close();
        } catch (_) {}
      }
    }

    if (state === 'saved') {
      out.ok = true;
      out.saved = true;
      out.url = page.url();
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (state === 'duplicate' || state === 'polling') {
      out.reason = state === 'duplicate' ? 'duplicate' : 'no_save_button';
      out.screenshots.push(await shot(page, `3-${out.reason}`));
      console.log(JSON.stringify(out, null, 2));
      process.exit(3);
    }

    if (process.env.STRAVA_WEB_DRY === '1') {
      out.reason = 'dry_run';
      out.screenshots.push(await shot(page, '3-dry'));
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    await saveBtn.click({ timeout: 20000 }).catch(() => {});
    for (let i = 0; i < 20 && !out.activityId; i++) {
      await page.waitForTimeout(1500);
      const m = page.url().match(/\/activities\/(\d+)/);
      if (m) out.activityId = m[1];
      if (!out.activityId && /\bduplicate of\b/i.test(await bodyText())) {
        out.reason = 'duplicate';
        break;
      }
    }
    out.url = page.url();
    out.saved = Boolean(out.activityId);
    if (!out.reason) out.reason = out.saved ? null : 'stayed_on_upload';
    out.screenshots.push(await shot(page, '4-after-save'));
    out.after = (await bodyText()).slice(0, 400);
    out.ok = out.saved;
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 4);
  } catch (e) {
    out.reason = `error: ${e.message}`;
    console.log(JSON.stringify(out, null, 2));
    process.exit(5);
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = { writeSessionCookie };

if (require.main === module) main();
