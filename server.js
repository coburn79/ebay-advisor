const express = require('express');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execSync } = require('child_process');

const app = express();
const PORT = 3456;
const COOKIES_FILE = path.join(__dirname, '.ebay-cookies.json');
const STATE_FILE = path.join(__dirname, '.ebay-state.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CACHE_TTL_MS = 30 * 60 * 1000;
const CDP_URL = 'http://localhost:9222';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let browser = null;     // headless scraper (puppeteer-extra with stealth)
let mainPage = null;
let userChrome = null;  // connected to user's real Chrome via CDP
let loginPage = null;   // the tab we opened for eBay login

const itemCache = new Map();
const compsCache = new Map();

// ─── State ────────────────────────────────────────────────────────────────────

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { reviewed: {}, notes: {} }; }
}
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }

app.get('/api/state', (req, res) => res.json(loadState()));
app.post('/api/state', (req, res) => {
  saveState({ ...loadState(), ...req.body });
  res.json({ ok: true });
});

// ─── Cookie persistence ───────────────────────────────────────────────────────

function loadSavedCookies() {
  try { return JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8')); }
  catch { return []; }
}
function saveCookies(cookies) {
  fs.writeFileSync(COOKIES_FILE, JSON.stringify(cookies, null, 2));
}

// ─── CDP helpers ──────────────────────────────────────────────────────────────

function isCdpAvailable() {
  return new Promise(resolve => {
    http.get(`${CDP_URL}/json/version`, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve(res.statusCode === 200));
    }).on('error', () => resolve(false));
  });
}

async function connectUserChrome() {
  if (userChrome && userChrome.isConnected()) return userChrome;
  if (!(await isCdpAvailable()))
    throw new Error('Chrome not running with remote debugging. Click "Connect Chrome" first.');
  userChrome = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
  userChrome.on('disconnected', () => { userChrome = null; });
  return userChrome;
}

// ─── Headless scraper browser ─────────────────────────────────────────────────

const LAUNCH_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
];

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: LAUNCH_ARGS,
  });
  browser.on('disconnected', () => { browser = null; mainPage = null; });
  return browser;
}

async function getPage() {
  const b = await getBrowser();
  if (!mainPage || mainPage.isClosed()) {
    mainPage = await b.newPage();
    await mainPage.setViewport({ width: 1280, height: 900 });
    await mainPage.setExtraHTTPHeaders({ 'Accept-Language': 'en-GB,en;q=0.9' });
    const cookies = loadSavedCookies();
    if (cookies.length > 0) await mainPage.setCookie(...cookies);
  }
  return mainPage;
}

function isCacheValid(entry) {
  return entry && (Date.now() - entry.fetchedAt) < CACHE_TTL_MS;
}

// ─── Connect Chrome ───────────────────────────────────────────────────────────

app.post('/api/connect-chrome', async (req, res) => {
  // If CDP already up, just connect (Chrome already running with debugging)
  if (await isCdpAvailable()) {
    try {
      userChrome = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
      userChrome.on('disconnected', () => { userChrome = null; });
      return res.json({ ok: true, wasRunning: true });
    } catch {}
  }

  // Quit Chrome gracefully so it saves the session for restore
  try { execSync('osascript -e \'tell application "Google Chrome" to quit\'', { stdio: 'ignore' }); } catch {}
  await new Promise(r => setTimeout(r, 2500));

  // Relaunch with remote debugging + restore previous session
  spawn(CHROME_PATH, [
    '--remote-debugging-port=9222',
    '--restore-last-session',
    `http://localhost:${PORT}`,
  ], { detached: true, stdio: 'ignore' }).unref();

  // Wait up to 15s for CDP
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (await isCdpAvailable()) {
      try {
        userChrome = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
        userChrome.on('disconnected', () => { userChrome = null; });
        return res.json({ ok: true, wasRunning: false });
      } catch {}
    }
  }
  res.json({ ok: false, error: 'Chrome did not start in time — try again.' });
});

// ─── Debug ────────────────────────────────────────────────────────────────────

app.get('/api/debug', async (req, res) => {
  const cdpAvailable = await isCdpAvailable();
  const cookies = loadSavedCookies();
  let chromeProcs = '';
  try { chromeProcs = execSync('pgrep -la Chrome 2>/dev/null || true').toString().trim(); } catch {}
  res.json({
    cdpAvailable,
    chromeConnected: !!(userChrome && userChrome.isConnected()),
    browserConnected: !!(browser && browser.isConnected()),
    cookieCount: cookies.length,
    hasSCookie: cookies.some(c => c.name === 's'),
    chromeProcs,
  });
});

// ─── Status ───────────────────────────────────────────────────────────────────

app.get('/api/status', async (req, res) => {
  const cdpAvailable = await isCdpAvailable();
  const cdpConnected = cdpAvailable && !!(userChrome && userChrome.isConnected());
  try {
    // Fresh page so latest cookies are injected
    if (browser) { try { await browser.close(); } catch {} browser = null; mainPage = null; }
    const p = await getPage();
    await p.goto('https://www.ebay.co.uk/sh/lst/active', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await new Promise(r => setTimeout(r, 2000));
    const url = p.url();
    const cookies = loadSavedCookies();
    res.json({
      loggedIn: !url.includes('signin') && !url.includes('login'),
      cdpConnected,
      cdpAvailable,
      url,
      cookieCount: cookies.length,
      hasSCookie: cookies.some(c => c.name === 's'),
    });
  } catch (e) {
    res.json({ loggedIn: false, cdpConnected, cdpAvailable, error: e.message });
  }
});

// ─── Login ────────────────────────────────────────────────────────────────────

app.post('/api/open-login', async (req, res) => {
  try {
    const chrome = await connectUserChrome();
    // Close any previous login tab
    if (loginPage && !loginPage.isClosed()) { try { await loginPage.close(); } catch {} }
    loginPage = await chrome.newPage();
    await loginPage.goto('https://signin.ebay.co.uk/signin/', { waitUntil: 'domcontentloaded', timeout: 15000 });
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/close-login', async (req, res) => {
  try {
    const chrome = await connectUserChrome();
    const pages = await chrome.pages();

    // Extract eBay cookies from every eBay tab (CDP returns decrypted values)
    const seen = new Set();
    const cookies = [];
    for (const page of pages) {
      try {
        const url = page.url();
        if (!url.includes('ebay.')) continue;
        const pageCookies = await page.cookies();
        for (const c of pageCookies) {
          if (!c.domain?.includes('ebay')) continue;
          const key = `${c.name}:${c.domain}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cookies.push(c);
        }
      } catch {}
    }

    if (cookies.length > 0) saveCookies(cookies);

    // Close login tab
    if (loginPage && !loginPage.isClosed()) {
      try { await loginPage.close(); } catch {}
      loginPage = null;
    }

    // Reset headless browser so it re-injects latest cookies on next getPage()
    if (browser) { try { await browser.close(); } catch {} browser = null; mainPage = null; }

    res.json({ ok: true, cookieCount: cookies.length });
  } catch (e) {
    // Even on error, close login tab if we can
    if (loginPage && !loginPage.isClosed()) { try { await loginPage.close(); } catch {} loginPage = null; }
    if (browser) { try { await browser.close(); } catch {} browser = null; mainPage = null; }
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/logout', async (req, res) => {
  try {
    if (browser) { await browser.close(); browser = null; mainPage = null; }
    try { fs.unlinkSync(COOKIES_FILE); } catch {}
  } catch {}
  res.json({ ok: true });
});

// ─── Listings ─────────────────────────────────────────────────────────────────

function scrapeListingRows() {
  if (location.href.includes('signin') || location.href.includes('login'))
    return { error: 'not_logged_in' };

  const items = [];
  const seen = new Set();

  const rows = document.querySelectorAll(
    '[data-testid="listing-row"], .str-item-cell, div[data-item-id], .item-wrapper'
  );

  rows.forEach(row => {
    const idAttr = row.getAttribute('data-item-id') || '';
    const titleEl = row.querySelector('a[href*="/itm/"]') ||
                    row.querySelector('[class*="item-title"] a') ||
                    row.querySelector('h3 a, h4 a');
    if (!titleEl) return;

    const href = titleEl.href || '';
    const id = idAttr || href.match(/\/itm\/(\d+)/)?.[1] || '';
    if (!id || seen.has(id)) return;
    seen.add(id);

    const priceEl = row.querySelector('[class*="price"], [data-testid*="price"]');
    const imgEl = row.querySelector('img');
    const viewsEl = row.querySelector('[class*="view"], [class*="visit"]');
    const watchEl = row.querySelector('[class*="watch"]');
    const qtyEl = row.querySelector('[class*="qty"], [class*="quantity"]');
    const dateEl = row.querySelector('[class*="date"], [class*="listed"]');

    items.push({
      id, title: titleEl.textContent.trim(), url: href,
      price: priceEl?.textContent?.trim() || '',
      imageUrl: imgEl?.src || '',
      views: viewsEl?.textContent?.trim() || '',
      watchers: watchEl?.textContent?.trim() || '',
      qty: qtyEl?.textContent?.trim() || '',
      listedDate: dateEl?.textContent?.trim() || ''
    });
  });

  if (items.length === 0) {
    document.querySelectorAll('a[href*="/itm/"]').forEach(a => {
      const m = a.href.match(/\/itm\/(\d+)/);
      if (!m || seen.has(m[1])) return;
      seen.add(m[1]);
      items.push({ id: m[1], title: a.textContent.trim() || `Item ${m[1]}`,
        url: a.href, price: '', imageUrl: '', views: '', watchers: '', qty: '', listedDate: '' });
    });
  }

  const nextBtn = document.querySelector(
    'a[aria-label="Next page"], button[aria-label="Next page"], [class*="pagination"] a[rel="next"], [data-testid="pagination-next"]'
  );
  const hasNext = !!(nextBtn && !nextBtn.disabled && nextBtn.href !== location.href);
  const nextUrl = nextBtn?.href || null;

  return { items, hasNext, nextUrl };
}

app.get('/api/listings', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.co.uk/sh/lst/active', { waitUntil: 'networkidle2', timeout: 20000 });
    await new Promise(r => setTimeout(r, 3000));

    const allItems = [];
    let pageNum = 1;

    while (pageNum <= 10) {
      const result = await p.evaluate(scrapeListingRows);
      if (result.error) return res.json(result);
      allItems.push(...result.items);
      if (!result.hasNext || !result.nextUrl) break;
      pageNum++;
      await p.goto(result.nextUrl, { waitUntil: 'networkidle2', timeout: 20000 });
      await new Promise(r => setTimeout(r, 2000));
    }

    res.json(allItems.length ? allItems : { error: 'no_items' });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Item details ─────────────────────────────────────────────────────────────

app.get('/api/item/:id', async (req, res) => {
  const { id } = req.params;
  if (isCacheValid(itemCache.get(id))) return res.json(itemCache.get(id).data);

  try {
    const p = await getPage();
    await p.goto(`https://www.ebay.co.uk/itm/${id}`, { waitUntil: 'networkidle2', timeout: 20000 });
    await new Promise(r => setTimeout(r, 2000));

    const data = await p.evaluate(() => {
      const get = sel => document.querySelector(sel)?.textContent?.trim() || '';

      const title = get('h1.x-item-title__mainTitle span') || get('h1[itemprop="name"]') || get('h1');
      const price = get('[class*="x-price-primary"] span') || get('[itemprop="price"]') || get('.notranslate');
      const condition = get('[class*="x-item-condition"] span') || get('.x-item-condition-value');

      let description = '';
      const descFrame = document.querySelector('#desc_ifr');
      if (descFrame) {
        try { description = descFrame.contentDocument?.body?.innerText?.trim().substring(0, 1500) || ''; } catch {}
      }
      if (!description) {
        description = get('.ux-layout-section-evo__item--padding [class*="desc"]') ||
                      get('[class*="description-section"]');
      }

      const specs = {};
      document.querySelectorAll('.ux-layout-section-evo__col').forEach(col => {
        const label = col.querySelector('.ux-labels-values__labels span')?.textContent?.trim();
        const value = col.querySelector('.ux-labels-values__values span')?.textContent?.trim();
        if (label && value) specs[label] = value;
      });
      if (Object.keys(specs).length === 0) {
        document.querySelectorAll('.itemAttr tr').forEach(row => {
          const tds = row.querySelectorAll('td');
          if (tds.length >= 2) specs[tds[0].textContent.trim()] = tds[1].textContent.trim();
        });
      }

      const photoSrcs = Array.from(new Set(
        Array.from(document.querySelectorAll('img[src*="ebayimg.com"]'))
          .map(i => i.src)
          .filter(s => s.includes('s-l') || s.includes('s-l1600') || s.includes('s-l500'))
      )).slice(0, 12);

      const photoCount = Math.max(
        photoSrcs.length,
        document.querySelectorAll('button[aria-label*="Photo"], [class*="filmstrip"] img, [class*="photo-tile"]').length,
        1
      );

      const shipping = get('.ux-labels-values--shipping .ux-textspans--BOLD') ||
                       get('[class*="ship-cost"]') || get('[data-testid*="shipping"]');

      const cats = Array.from(document.querySelectorAll('.seo-breadcrumb-text a, [class*="breadcrumb"] a'))
        .map(a => a.textContent.trim()).filter(Boolean);
      const category = cats.slice(-2).join(' > ');

      let listedDate = '';
      const allText = document.body.innerText;
      const listedMatch = allText.match(/Listed\s+on\s+([\w\s,]+\d{4})/i) ||
                          allText.match(/Start time:\s*([\w\s,]+\d{4})/i);
      if (listedMatch) listedDate = listedMatch[1].trim();

      const sold = get('[class*="d-quantity__sold"]') || get('.sold-quantity');
      const watchers = get('[class*="watch"] .ux-textspans--BOLD') || '';

      let daysListed = null;
      if (listedDate) {
        const d = new Date(listedDate);
        if (!isNaN(d)) daysListed = Math.floor((Date.now() - d.getTime()) / 86400000);
      }

      return { title, price, condition, description, specs, photos: photoSrcs,
               photoCount, shipping, category, sold, watchers, listedDate, daysListed };
    });

    itemCache.set(id, { data, fetchedAt: Date.now() });
    res.json(data);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Sold comps ───────────────────────────────────────────────────────────────

app.get('/api/item/:id/comps', async (req, res) => {
  const { id } = req.params;
  if (isCacheValid(compsCache.get(id))) return res.json(compsCache.get(id).data);

  const cached = itemCache.get(id);
  const title = cached?.data?.title || req.query.title || '';
  if (!title) return res.json({ error: 'no_title' });

  try {
    const b = await getBrowser();
    const p = await b.newPage();
    await p.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    const words = title.split(/\s+/).filter(w => w.length > 2);
    let data = [], usedKeywords = '';

    for (const count of [6, 4, 3]) {
      usedKeywords = words.slice(0, count).join(' ');
      await p.goto(
        `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(usedKeywords)}&LH_Sold=1&LH_Complete=1&_sop=13&_ipg=20`,
        { waitUntil: 'domcontentloaded', timeout: 15000 }
      );
      await new Promise(r => setTimeout(r, 2000));

      data = await p.evaluate(() => {
        const results = [];
        document.querySelectorAll('.s-item:not(.s-item--placeholder)').forEach(item => {
          const titleEl = item.querySelector('.s-item__title');
          const priceEl = item.querySelector('.s-item__price');
          const dateEl = item.querySelector('.s-item__ended-date, .s-item__listingDate');
          const priceText = priceEl?.textContent?.trim() || '';
          const price = parseFloat(priceText.replace(/[^0-9.]/g, ''));
          if (!isNaN(price) && price > 0)
            results.push({ title: titleEl?.textContent?.trim() || '', price, priceText,
                           date: dateEl?.textContent?.trim() || '' });
        });
        return results;
      });

      if (data.length >= 3) break;
    }

    await p.close();

    const prices = data.map(r => r.price).sort((a, b) => a - b);
    const stats = prices.length > 0 ? {
      count: prices.length,
      min: prices[0],
      max: prices[prices.length - 1],
      avg: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length * 100) / 100,
      median: prices[Math.floor(prices.length / 2)]
    } : null;

    const result = { items: data.slice(0, 8), stats, searchKeywords: usedKeywords,
                     broadened: words.length > usedKeywords.split(' ').length, noResults: data.length === 0 };
    compsCache.set(id, { data: result, fetchedAt: Date.now() });
    res.json(result);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Cache invalidation ───────────────────────────────────────────────────────

app.post('/api/cache/clear', (req, res) => {
  itemCache.clear();
  compsCache.clear();
  res.json({ ok: true });
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, async () => {
  console.log(`eBay Advisor v3.2.0 running at http://localhost:${PORT}`);
  // Try to silently connect to Chrome if it's already running with remote debugging
  try {
    if (await isCdpAvailable()) {
      userChrome = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
      userChrome.on('disconnected', () => { userChrome = null; });
      console.log('Auto-connected to Chrome via remote debugging');
    }
  } catch {}
});

async function gracefulShutdown() {
  try { if (userChrome) userChrome.disconnect(); } catch {}
  try { if (browser) await browser.close(); } catch {}
  process.exit(0);
}
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT',  gracefulShutdown);
