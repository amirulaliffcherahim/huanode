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
    await page.waitForTimeout(6000);
    out.screenshots.push(await shot(page, '2-preview'));

    // Strava renames the confirm button between builds; accept any Save*.
    const save = page
      .locator(
        'button:has-text("Save"), a:has-text("Save"), [role="button"]:has-text("Save")'
      )
      .first();
    let hasSave = false;
    try {
      await save.waitFor({ state: 'visible', timeout: 45000 });
      hasSave = true;
    } catch (_) {}

    const bodyText = (await page.locator('body').innerText().catch(() => '')) || '';
    out.preview = bodyText.replace(/\s+/g, ' ').slice(0, 500);
    if (!hasSave) {
      out.reason = /duplicate/i.test(bodyText) ? 'duplicate' : 'no_save_button';
      out.screenshots.push(await shot(page, '3-no-save'));
      console.log(JSON.stringify(out, null, 2));
      process.exit(3);
    }

    if (process.env.STRAVA_WEB_DRY === '1') {
      out.reason = 'dry_run';
      out.screenshots.push(await shot(page, '3-dry'));
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    await save.click();
    await page.waitForTimeout(9000);
    out.url = page.url();
    out.saved = !/\/upload/.test(page.url());
    out.reason = out.saved ? null : 'stayed_on_upload';
    out.screenshots.push(await shot(page, '4-after-save'));
    const after = (await page.locator('body').innerText().catch(() => '')) || '';
    out.after = after.replace(/\s+/g, ' ').slice(0, 400);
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

main();
