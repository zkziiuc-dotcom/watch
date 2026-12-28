require('dotenv').config();
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
chromium.use(StealthPlugin());
const fs    = require('fs');
const path  = require('path');
const axios = require('axios');

const USERNAME           = process.env.TARGET || process.env.TIKTOK_USERNAME || process.argv[2];
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID   = process.env.TELEGRAM_CHAT_ID;
const DRY_RUN            = process.argv.includes('--dry-run');
const STATE_FILE         = path.join(__dirname, 'state.json');
const AUTH_STATE_FILE    = path.join(__dirname, 'auth-state.json');
const ERROR_COOLDOWN_MS  = 12 * 60 * 60 * 1000;

if (!USERNAME) { console.error('Set TARGET env var or pass username as argument.'); process.exit(1); }

function loadState()  { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { lastId: null }; } }
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

async function notify(msg) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    chat_id: TELEGRAM_CHAT_ID, text: msg, parse_mode: 'HTML',
  });
}

async function scrape(username) {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    storageState: AUTH_STATE_FILE,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  let apiItems = [];
  let apiStatusCode = null;
  page.on('response', async (res) => {
    if (!/\/api\/repost\/item_list/i.test(res.url())) return;
    try {
      const json = await res.json();
      if (typeof json.statusCode !== 'undefined') apiStatusCode = json.statusCode;
      if (Array.isArray(json.itemList) && json.itemList.length > 0 && apiItems.length === 0) {
        apiItems = json.itemList;
      }
    } catch {}
  });

  try {
    await page.goto(`https://www.tiktok.com/@${username}`, { waitUntil: 'domcontentloaded', timeout: 30000 });

    if (/\/login/i.test(page.url())) {
      throw new Error('redirected to login page (cookies expired)');
    }

    const tabLocator = page.locator('[data-e2e="repost-tab"], [class*="PRepost"]').first();
    try {
      await tabLocator.waitFor({ state: 'visible', timeout: 20000 });
    } catch {
      await page.waitForTimeout(2000);
    }

    const isLoggedOut = (await page.locator('[data-e2e="top-login-button"]').count()) > 0;

    let clicked = false;
    for (const sel of [
      page.locator('[data-e2e="repost-tab"]').first(),
      page.locator('[class*="PRepost"]').first(),
      page.locator('p, [role="tab"]').filter({ hasText: /^reposts?$/i }).first(),
      page.locator('[class*="DivVideoFeedTab"]').getByText(/^reposts?$/i).first(),
    ]) {
      if ((await sel.count()) > 0) {
        const respPromise = page.waitForResponse(
          r => /\/api\/repost\/item_list/i.test(r.url()),
          { timeout: 15000 }
        ).catch(() => null);
        await sel.click();
        await respPromise;
        await page.waitForTimeout(1500);
        clicked = true;
        break;
      }
    }

    if (!clicked) {
      throw new Error(isLoggedOut
        ? 'session/cookies expired (logged out and repost tab missing)'
        : 'repost tab not found (page layout changed or blocked)');
    }

    const seen = new Set();
    const items = [];

    // Primary: structured JSON directly from /api/repost/item_list/ (includes videos + photo slideshows)
    if (apiItems.length > 0) {
      for (const v of apiItems) {
        const id = v && v.id ? String(v.id) : null;
        const creator = v && v.author && v.author.uniqueId ? String(v.author.uniqueId) : null;
        if (!id || !creator || seen.has(id)) continue;
        seen.add(id);
        const kind = v.imagePost ? 'photo' : 'video';
        items.push({ id, creator, kind, url: `https://www.tiktok.com/@${creator}/${kind}/${id}` });
      }
      if (items.length > 0) return items;
    }

    // Fallback: DOM links (both /video/ and /photo/)
    await page.waitForSelector('a[href*="/video/"], a[href*="/photo/"]', { timeout: 15000 }).catch(() => null);
    for (const el of await page.locator('a[href*="/video/"], a[href*="/photo/"]').all()) {
      const href = await el.getAttribute('href');
      const m = href && href.match(/@([^/?]+)\/(video|photo)\/(\d+)/);
      if (!m || seen.has(m[3])) continue;
      seen.add(m[3]);
      items.push({ id: m[3], creator: m[1], kind: m[2], url: `https://www.tiktok.com/@${m[1]}/${m[2]}/${m[3]}` });
    }

    if (items.length === 0) {
      const detail = isLoggedOut
        ? 'session/cookies expired (logged out)'
        : (apiStatusCode !== null && apiStatusCode !== 0 ? `API statusCode ${apiStatusCode}` : 'no repost items returned');
      throw new Error(`scrape returned 0 items (${detail})`);
    }
    return items;
  } finally {
    await browser.close();
  }
}

async function handleFailure(ts, reason) {
  console.error(`[${ts}] ERROR:`, reason);
  if (DRY_RUN) return;
  const state = loadState();
  const lastAt = state.errorNotifiedAt ? Date.parse(state.errorNotifiedAt) : 0;
  const shouldAlert = state.lastError !== reason || !lastAt || (Date.now() - lastAt >= ERROR_COOLDOWN_MS);
  if (shouldAlert) {
    try {
      await notify([
        `⚠️ <b>Watcher error</b> (@${escapeHtml(USERNAME)})`,
        `<code>${escapeHtml(reason)}</code>`,
        '',
        'Check if cookies expired or the page changed.',
      ].join('\n'));
      state.lastError = reason;
      state.errorNotifiedAt = ts;
      saveState(state);
    } catch (ne) {
      console.error(`[${ts}] failed to send Telegram error alert:`, ne.message);
    }
  }
}

async function main() {
  const ts = new Date().toISOString();
  try {
    const items = await scrape(USERNAME);

    if (DRY_RUN) {
      console.log(`[${ts}] dry-run: ${items.length} item(s):`);
      items.forEach((r, i) => console.log(`  ${i + 1}. [${r.kind}] @${r.creator}  ${r.url}`));
      return;
    }

    const state = loadState();
    const hadError = Boolean(state.lastError);
    if (hadError) {
      delete state.lastError;
      delete state.errorNotifiedAt;
    }

    if (state.lastId === null) {
      state.lastId = items[0].id;
      saveState(state);
      console.log(`[${ts}] initialized`);
      return;
    }

    const knownIdx = items.findIndex(r => r.id === state.lastId);
    const fresh    = knownIdx === -1 ? [items[0]] : items.slice(0, knownIdx);
    if (fresh.length === 0) {
      if (hadError) saveState(state);
      console.log(`[${ts}] no change (${items.length} checked)`);
      return;
    }

    console.log(`[${ts}] ${fresh.length} new repost(s)`);
    const n = fresh.length;
    const lines = [`🔁 <b>@${escapeHtml(USERNAME)}</b> reposted ${n} post${n > 1 ? 's' : ''}!`, ''];
    fresh.forEach((r, i) => {
      const icon = r.kind === 'photo' ? '🖼️' : '🎬';
      if (n > 1) lines.push(`<b>${i + 1}.</b>`);
      lines.push(`${icon} 👤 <b>@${escapeHtml(r.creator)}</b>`);
      lines.push(`🔗 ${r.url}`);
      if (i < fresh.length - 1) lines.push('');
    });

    await notify(lines.join('\n'));
    state.lastId = fresh[0].id;
    saveState(state);
  } catch (e) {
    await handleFailure(ts, e && e.message ? e.message : String(e));
    process.exit(1);
  }
}

main();
