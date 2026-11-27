const express = require('express');
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = 3456;
const SESSION_DIR = path.join(__dirname, '.ebay-session');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let browser = null;
let page = null;

// ─── Browser management ───────────────────────────────────────────────────────

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

  browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    userDataDir: SESSION_DIR,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  return browser;
}

async function getPage() {
  const b = await getBrowser();
  if (!page || page.isClosed()) {
    page = await b.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  }
  return page;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Check login status
app.get('/api/status', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.com/sh/lst/active', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await p.waitForTimeout(2000);

    const url = p.url();
    const isLoginPage = url.includes('signin') || url.includes('login');
    res.json({ loggedIn: !isLoginPage, url });
  } catch (e) {
    res.json({ loggedIn: false, error: e.message });
  }
});

// Open a visible login window
app.post('/api/open-login', async (req, res) => {
  try {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

    // Launch a visible Chrome for login
    const loginBrowser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      userDataDir: SESSION_DIR,
      headless: false,
      args: ['--no-sandbox', '--start-maximized']
    });

    const loginPage = await loginBrowser.newPage();
    await loginPage.goto('https://signin.ebay.com/signin/', { waitUntil: 'domcontentloaded' });

    res.json({ ok: true, message: 'Login window opened — sign in then click Check Login in the app' });

    // Reset our headless browser so it picks up new session
    setTimeout(async () => {
      try {
        await loginBrowser.close();
        if (browser) { await browser.close(); browser = null; page = null; }
      } catch {}
    }, 120000); // auto-close login window after 2 min
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Fetch active listings
app.get('/api/listings', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto('https://www.ebay.com/sh/lst/active', { waitUntil: 'networkidle2', timeout: 20000 });
    await p.waitForTimeout(3000);

    const result = await p.evaluate(() => {
      // Check for login redirect
      if (location.href.includes('signin') || location.href.includes('login')) {
        return { error: 'not_logged_in' };
      }

      const items = [];

      // Try multiple eBay Seller Hub selectors
      const rows = document.querySelectorAll(
        '[data-testid="listing-row"], ' +
        '.str-item-cell, ' +
        'div[data-item-id], ' +
        '.item-wrapper'
      );

      rows.forEach(row => {
        const idAttr = row.getAttribute('data-item-id') || row.getAttribute('data-testid') || '';
        const titleEl = row.querySelector('a[href*="/itm/"]') ||
                        row.querySelector('[class*="item-title"] a') ||
                        row.querySelector('h3 a, h4 a');
        if (!titleEl) return;

        const href = titleEl.href || '';
        const id = idAttr || (href.match(/\/itm\/(\d+)/)?.[1]) || '';
        const title = titleEl.textContent.trim();

        const priceEl = row.querySelector('[class*="price"], [data-testid*="price"]');
        const imgEl = row.querySelector('img');
        const viewsEl = row.querySelector('[class*="view"], [class*="visit"]');
        const watchEl = row.querySelector('[class*="watch"]');
        const qtyEl = row.querySelector('[class*="qty"], [class*="quantity"]');

        if (id && title) {
          items.push({
            id,
            title,
            price: priceEl?.textContent?.trim() || '',
            imageUrl: imgEl?.src || '',
            url: href,
            views: viewsEl?.textContent?.trim() || '',
            watchers: watchEl?.textContent?.trim() || '',
            qty: qtyEl?.textContent?.trim() || ''
          });
        }
      });

      // Fallback: try JSON in page scripts
      if (items.length === 0) {
        const allLinks = document.querySelectorAll('a[href*="/itm/"]');
        const seen = new Set();
        allLinks.forEach(a => {
          const m = a.href.match(/\/itm\/(\d+)/);
          if (!m || seen.has(m[1])) return;
          seen.add(m[1]);
          items.push({
            id: m[1],
            title: a.textContent.trim() || `Item ${m[1]}`,
            price: '',
            imageUrl: '',
            url: a.href,
            views: '',
            watchers: '',
            qty: ''
          });
        });
      }

      return items.length > 0 ? items : { error: 'no_items', title: document.title };
    });

    res.json(result);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Fetch item details
app.get('/api/item/:id', async (req, res) => {
  try {
    const p = await getPage();
    await p.goto(`https://www.ebay.com/itm/${req.params.id}`, { waitUntil: 'networkidle2', timeout: 20000 });
    await p.waitForTimeout(2000);

    const details = await p.evaluate(() => {
      const get = sel => document.querySelector(sel)?.textContent?.trim() || '';

      const title = get('h1.x-item-title__mainTitle span') || get('h1[itemprop="name"]') || get('h1');
      const price = get('[class*="x-price-primary"] span') || get('[itemprop="price"]') || get('.notranslate');
      const condition = get('[class*="x-item-condition"] span') || get('.x-item-condition-value');

      // Description
      let description = '';
      const descFrame = document.querySelector('#desc_ifr');
      if (descFrame) {
        try { description = descFrame.contentDocument?.body?.innerText?.substring(0, 1500) || ''; } catch {}
      }
      if (!description) description = get('.ux-layout-section-evo__item--padding [class*="desc"]');

      // Item specifics
      const specs = {};
      document.querySelectorAll('.ux-layout-section-evo__col').forEach(col => {
        const label = col.querySelector('.ux-labels-values__labels span')?.textContent?.trim();
        const value = col.querySelector('.ux-labels-values__values span')?.textContent?.trim();
        if (label && value) specs[label] = value;
      });
      // fallback specifics
      document.querySelectorAll('.itemAttr tr').forEach(row => {
        const tds = row.querySelectorAll('td');
        if (tds.length >= 2) specs[tds[0].textContent.trim()] = tds[1].textContent.trim();
      });

      // Photos
      const photoEls = document.querySelectorAll('img[src*="ebayimg.com"]');
      const photos = Array.from(new Set(Array.from(photoEls).map(i => i.src).filter(s => s.includes('s-l')))).slice(0, 12);

      // Shipping
      const shipping = get('.ux-labels-values--shipping .ux-textspans--BOLD') || get('[class*="shi-cost"]');

      // Breadcrumb category
      const cats = Array.from(document.querySelectorAll('.seo-breadcrumb-text a, [class*="breadcrumb"] a')).map(a => a.textContent.trim());
      const category = cats.slice(-2).join(' > ');

      // Stats
      const sold = get('[class*="d-quantity__sold"], .sold-quantity');
      const watchers = get('[class*="watch"] .ux-textspans--BOLD');

      return { title, price, condition, description, specs, photos, shipping, category, sold, watchers };
    });

    res.json(details);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`eBay Advisor running at http://localhost:${PORT}`);
});

process.on('SIGTERM', async () => {
  if (browser) await browser.close();
  process.exit(0);
});
