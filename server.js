const express = require('express');
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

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

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
  browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    userDataDir: SESSION_DIR,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled']
  });
  browser.on('disconnected', () => { browser = null; mainPage = null; });
  return browser;
}

async function getPage() {
  const b = await getBrowser();
  if (!mainPage || mainPage.isClosed()) {
    mainPage = await b.newPage();
    await mainPage.setViewport({ width: 1280, height: 900 });
    await mainPage.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    await mainPage.setExtraHTTPHeaders({ 'Accept-Language': 'en-GB,en;q=0.9' });
  }
  return mainPage;
}

function isCacheValid(entry) {
  return entry && (Date.now() - entry.fetchedAt) < CACHE_TTL_MS;
}

// ─── Status ───────────────────────────────────────────────────────────────────

app.get('/api/status', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.com/sh/lst/active', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await p.waitForTimeout(2000);
    const url = p.url();
    res.json({ loggedIn: !url.includes('signin') && !url.includes('login'), url });
  } catch (e) {
    res.json({ loggedIn: false, error: e.message });
  }
});

// ─── Login ────────────────────────────────────────────────────────────────────

let loginBrowser = null;

app.post('/api/open-login', async (req, res) => {
  try {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
    if (loginBrowser) { try { await loginBrowser.close(); } catch {} }
    loginBrowser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      userDataDir: SESSION_DIR,
      headless: false,
      args: ['--no-sandbox', '--start-maximized', '--disable-blink-features=AutomationControlled']
    });
    const lp = await loginBrowser.newPage();
    await lp.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    await lp.goto('https://signin.ebay.com/signin/', { waitUntil: 'domcontentloaded' });
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/close-login', async (req, res) => {
  try {
    if (loginBrowser) { await loginBrowser.close(); loginBrowser = null; }
    if (browser) { await browser.close(); browser = null; mainPage = null; }
  } catch {}
  res.json({ ok: true });
});

app.post('/api/logout', async (req, res) => {
  try {
    if (browser) { await browser.close(); browser = null; mainPage = null; }
    if (loginBrowser) { await loginBrowser.close(); loginBrowser = null; }
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  } catch {}
  res.json({ ok: true });
});

// ─── Listings ─────────────────────────────────────────────────────────────────

app.get('/api/listings', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.com/sh/lst/active', { waitUntil: 'networkidle2', timeout: 20000 });
    await p.waitForTimeout(3000);

    const result = await p.evaluate(() => {
      if (location.href.includes('signin') || location.href.includes('login'))
        return { error: 'not_logged_in' };

      const items = [];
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
        const title = titleEl.textContent.trim();

        const priceEl = row.querySelector('[class*="price"], [data-testid*="price"]');
        const imgEl = row.querySelector('img');
        const viewsEl = row.querySelector('[class*="view"], [class*="visit"]');
        const watchEl = row.querySelector('[class*="watch"]');
        const qtyEl = row.querySelector('[class*="qty"], [class*="quantity"]');
        const dateEl = row.querySelector('[class*="date"], [class*="listed"]');

        if (id && title) items.push({
          id, title, url: href,
          price: priceEl?.textContent?.trim() || '',
          imageUrl: imgEl?.src || '',
          views: viewsEl?.textContent?.trim() || '',
          watchers: watchEl?.textContent?.trim() || '',
          qty: qtyEl?.textContent?.trim() || '',
          listedDate: dateEl?.textContent?.trim() || ''
        });
      });

      // Fallback: collect all /itm/ links
      if (items.length === 0) {
        const seen = new Set();
        document.querySelectorAll('a[href*="/itm/"]').forEach(a => {
          const m = a.href.match(/\/itm\/(\d+)/);
          if (!m || seen.has(m[1])) return;
          seen.add(m[1]);
          items.push({ id: m[1], title: a.textContent.trim() || `Item ${m[1]}`,
            url: a.href, price: '', imageUrl: '', views: '', watchers: '', qty: '', listedDate: '' });
        });
      }

      return items.length ? items : { error: 'no_items', title: document.title };
    });

    res.json(result);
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
    await p.goto(`https://www.ebay.com/itm/${id}`, { waitUntil: 'networkidle2', timeout: 20000 });
    await p.waitForTimeout(2000);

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

    // Search for sold/completed items using first 5 keywords
    const keywords = title.split(/\s+/).slice(0, 6).join('+');
    await p.goto(
      `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(keywords)}&LH_Sold=1&LH_Complete=1&_sop=13&_ipg=20`,
      { waitUntil: 'domcontentloaded', timeout: 15000 }
    );
    await p.waitForTimeout(2000);

    const data = await p.evaluate(() => {
      const results = [];
      document.querySelectorAll('.s-item:not(.s-item--placeholder)').forEach(item => {
        const titleEl = item.querySelector('.s-item__title');
        const priceEl = item.querySelector('.s-item__price');
        const dateEl = item.querySelector('.s-item__ended-date, .s-item__listingDate');
        const imgEl = item.querySelector('img');

        const priceText = priceEl?.textContent?.trim() || '';
        const price = parseFloat(priceText.replace(/[^0-9.]/g, ''));

        if (priceEl && !isNaN(price) && price > 0) {
          results.push({
            title: titleEl?.textContent?.trim() || '',
            price,
            priceText,
            date: dateEl?.textContent?.trim() || '',
            imageUrl: imgEl?.src || ''
          });
        }
      });
      return results;
    });

    await p.close();

    // Calculate stats
    const prices = data.map(r => r.price).filter(p => p > 0).sort((a, b) => a - b);
    const stats = prices.length > 0 ? {
      count: prices.length,
      min: prices[0],
      max: prices[prices.length - 1],
      avg: Math.round(prices.reduce((a, b) => a + b, 0) / prices.length * 100) / 100,
      median: prices[Math.floor(prices.length / 2)]
    } : null;

    const result = { items: data.slice(0, 8), stats, searchKeywords: keywords };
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

process.on('SIGTERM', async () => {
  if (browser) await browser.close();
  process.exit(0);
});
