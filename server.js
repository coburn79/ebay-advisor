const express = require('express');
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');

const app = express();
const PORT = 3456;
const SESSION_DIR = path.join(__dirname, '.ebay-session');
const STATE_FILE = path.join(__dirname, '.ebay-state.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 min

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let browser = null;
let mainPage = null;
const itemCache = new Map();   // id -> { data, fetchedAt }
const compsCache = new Map();  // id -> { data, fetchedAt }

// ─── State (reviewed flags + notes) ──────────────────────────────────────────

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { reviewed: {}, notes: {} }; }
}
function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

app.get('/api/state', (req, res) => res.json(loadState()));
app.post('/api/state', (req, res) => {
  const current = loadState();
  const updated = { ...current, ...req.body };
  saveState(updated);
  res.json({ ok: true });
});

// ─── Browser helpers ──────────────────────────────────────────────────────────

function clearSingletonLocks(dir) {
  ['SingletonLock', 'SingletonSocket', 'SingletonCookie'].forEach(f => {
    try { fs.unlinkSync(path.join(dir, f)); } catch {}
  });
}

// Patches applied to every new page to mask automation signals
async function applyStealthPatches(page) {
  await page.evaluateOnNewDocument(() => {
    // Hide webdriver flag
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

    // Realistic plugins list
    Object.defineProperty(navigator, 'plugins', {
      get: () => {
        const arr = [
          { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
          { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' },
        ];
        arr.__proto__ = PluginArray.prototype;
        return arr;
      }
    });

    // Realistic languages
    Object.defineProperty(navigator, 'languages', { get: () => ['en-GB', 'en'] });

    // Add window.chrome object expected by sites
    if (!window.chrome) {
      window.chrome = { runtime: {}, loadTimes: () => {}, csi: () => {}, app: {} };
    }

    // Permissions API — mask automation
    const originalQuery = window.navigator.permissions?.query?.bind(navigator.permissions);
    if (originalQuery) {
      navigator.permissions.query = (parameters) =>
        parameters.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : originalQuery(parameters);
    }

    // Realistic screen/hardware values
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory',        { get: () => 8 });
    Object.defineProperty(navigator, 'platform',            { get: () => 'MacIntel' });
  });

  await page.setUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
  );
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-GB,en;q=0.9' });
}

const LAUNCH_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process',
  '--flag-switches-begin', '--disable-site-isolation-trials', '--flag-switches-end',
  '--excludeSwitches=enable-automation',
  '--use-mock-keychain',  // Avoid macOS Keychain for cookie encryption so Puppeteer can read them
];

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
  clearSingletonLocks(SESSION_DIR);
  browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    userDataDir: SESSION_DIR,
    headless: false,  // Non-headless avoids eBay bot/CAPTCHA detection
    args: [...LAUNCH_ARGS, '--window-position=5000,5000'],  // Off-screen, not visible to user
  });
  browser.on('disconnected', () => { browser = null; mainPage = null; });
  return browser;
}

async function getPage() {
  const b = await getBrowser();
  if (!mainPage || mainPage.isClosed()) {
    mainPage = await b.newPage();
    await mainPage.setViewport({ width: 1280, height: 900 });
    await applyStealthPatches(mainPage);
  }
  return mainPage;
}

function isCacheValid(entry) {
  return entry && (Date.now() - entry.fetchedAt) < CACHE_TTL_MS;
}

// ─── Debug ───────────────────────────────────────────────────────────────────

app.get('/api/debug', async (req, res) => {
  const { execSync } = require('child_process');
  const sessionExists = fs.existsSync(SESSION_DIR);
  const sessionFiles = sessionExists ? fs.readdirSync(SESSION_DIR).slice(0, 20) : [];
  const cookieFile = path.join(SESSION_DIR, 'Default', 'Cookies');
  const cookieExists = fs.existsSync(cookieFile);
  let chromeProcs = '';
  try { chromeProcs = execSync('pgrep -la Chrome 2>/dev/null || true').toString().trim(); } catch {}
  let locks = '';
  try { locks = execSync(`find "${SESSION_DIR}" -name "SingletonLock" -o -name "SingletonSocket" 2>/dev/null || true`).toString().trim(); } catch {}
  res.json({ sessionExists, sessionFiles, cookieExists, chromeProcs, locks, browserConnected: !!(browser && browser.isConnected()) });
});

// ─── Status ───────────────────────────────────────────────────────────────────

app.get('/api/status', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.co.uk/sh/lst/active', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await new Promise(r => setTimeout(r, 2000));
    const url = p.url();
    res.json({ loggedIn: !url.includes('signin') && !url.includes('login'), url });
  } catch (e) {
    res.json({ loggedIn: false, error: e.message });
  }
});

// ─── Login ────────────────────────────────────────────────────────────────────

// loginProcess is a child_process.ChildProcess (plain Chrome, no Puppeteer)
let loginProcess = null;

app.post('/api/open-login', async (req, res) => {
  try {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
    // Close headless scraper browser — it holds a lock on SESSION_DIR
    if (browser) { try { await browser.close(); } catch {} browser = null; mainPage = null; }
    // Kill any previous login Chrome window (and all its helpers)
    killLoginChrome();
    clearSingletonLocks(SESSION_DIR);
    // Spawn real Chrome (not Puppeteer) — eBay cannot detect this as automation
    loginProcess = spawn(CHROME_PATH, [
      `--user-data-dir=${SESSION_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--use-mock-keychain',  // Must match Puppeteer so cookies are readable after login
      'https://signin.ebay.co.uk/signin/',
    ], { detached: true, stdio: 'ignore' });
    loginProcess.unref();
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

function killLoginChrome() {
  if (loginProcess) {
    // Kill the entire process group (negative PID) — Chrome spawns helpers that inherit the PGID.
    // detached:true makes the spawned process a process group leader, so -pid kills all helpers too.
    try { process.kill(-loginProcess.pid, 'SIGTERM'); } catch {}
    loginProcess = null;
  }
  // Fallback: pkill by arg in case process group kill missed anything
  try { execSync(`pkill -f "user-data-dir=${SESSION_DIR}"`, { stdio: 'ignore' }); } catch {}
}

app.post('/api/close-login', async (req, res) => {
  try {
    killLoginChrome();
    // Wait for Chrome helpers to fully release the profile lock
    await new Promise(r => setTimeout(r, 2500));
    clearSingletonLocks(SESSION_DIR);
  } catch {}
  res.json({ ok: true });
});

app.post('/api/logout', async (req, res) => {
  try {
    killLoginChrome();
    if (browser) { await browser.close(); browser = null; mainPage = null; }
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  } catch {}
  res.json({ ok: true });
});

// ─── Listings (with pagination) ───────────────────────────────────────────────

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

  // Check for next page button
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

    while (pageNum <= 10) { // cap at 10 pages (250 items)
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

      // Photos — unique ebayimg URLs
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

      // Listed date
      let listedDate = '';
      const allText = document.body.innerText;
      const listedMatch = allText.match(/Listed\s+on\s+([\w\s,]+\d{4})/i) ||
                          allText.match(/Start time:\s*([\w\s,]+\d{4})/i);
      if (listedMatch) listedDate = listedMatch[1].trim();

      const sold = get('[class*="d-quantity__sold"]') || get('.sold-quantity');
      const watchers = get('[class*="watch"] .ux-textspans--BOLD') || '';

      // Calculate days listed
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

  // Need item title to search comps
  const cached = itemCache.get(id);
  const title = cached?.data?.title || req.query.title || '';
  if (!title) return res.json({ error: 'no_title' });

  try {
    const b = await getBrowser();
    const p = await b.newPage();
    await p.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    const words = title.split(/\s+/).filter(w => w.length > 2);
    let data = [], usedKeywords = '', attempts = [6, 4, 3];

    for (const count of attempts) {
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

      if (data.length >= 3) break; // enough results, stop narrowing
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

    const broadened = words.length > usedKeywords.split(' ').length;
    const result = { items: data.slice(0, 8), stats, searchKeywords: usedKeywords,
                     broadened, noResults: data.length === 0 };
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

app.listen(PORT, () => console.log(`eBay Advisor running at http://localhost:${PORT}`));

async function gracefulShutdown() {
  try { killLoginChrome(); } catch {}
  try { if (browser) await browser.close(); } catch {}
  process.exit(0);
}
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT',  gracefulShutdown);
