const { app, BrowserWindow, ipcMain, session, shell, Menu } = require('electron');
const path = require('path');

app.disableHardwareAcceleration();

let store;
let mainWindow;

function getStore() {
  if (!store) {
    const Store = require('electron-store');
    store = new Store();
  }
  return store;
}

// ─── Window ──────────────────────────────────────────────────────────────────

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1300,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: '#1a1a2e',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    mainWindow.focus();
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.on('did-fail-load', (event, code, desc) => {
    console.error('Page load failed:', code, desc);
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ]));
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ─── Settings ────────────────────────────────────────────────────────────────

ipcMain.handle('get-settings', () => getStore().store);

ipcMain.handle('save-settings', (_, settings) => {
  Object.entries(settings).forEach(([k, v]) => getStore().set(k, v));
  return true;
});

// ─── eBay session helpers ─────────────────────────────────────────────────────

function ebaySession() {
  return session.fromPartition('persist:ebay');
}

ipcMain.handle('check-ebay-login', async () => {
  const cookies = await ebaySession().cookies.get({ domain: 'ebay.com', name: 'nonsession' });
  const signed = await ebaySession().cookies.get({ domain: 'ebay.com', name: 'ebay' });
  return signed.length > 0 || cookies.length > 0;
});

ipcMain.handle('open-ebay-login', () => {
  const loginWin = new BrowserWindow({
    width: 1000,
    height: 720,
    title: 'Sign in to eBay',
    webPreferences: { session: ebaySession() }
  });
  loginWin.loadURL('https://signin.ebay.com/signin/');
  loginWin.on('close', () => mainWindow.webContents.send('ebay-login-closed'));
});

ipcMain.handle('logout-ebay', async () => {
  await ebaySession().clearStorageData({ storages: ['cookies', 'localstorage'] });
  return true;
});

// ─── eBay scraping ───────────────────────────────────────────────────────────

function loadInHiddenWindow(url, waitMs = 4000) {
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      width: 1280,
      height: 900,
      show: false,
      webPreferences: {
        session: ebaySession(),
        nodeIntegration: false,
        contextIsolation: false,
        javascript: true
      }
    });

    const timeout = setTimeout(() => {
      win.destroy();
      reject(new Error('Timeout loading: ' + url));
    }, 30000);

    win.webContents.on('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, waitMs));
      clearTimeout(timeout);
      resolve(win);
    });

    win.webContents.on('did-fail-load', (_, code, desc) => {
      clearTimeout(timeout);
      win.destroy();
      reject(new Error(`Load failed: ${desc}`));
    });

    win.loadURL(url);
  });
}

ipcMain.handle('fetch-listings', async () => {
  let win;
  try {
    win = await loadInHiddenWindow('https://www.ebay.com/sh/lst/active', 5000);

    const result = await win.webContents.executeJavaScript(`
      (() => {
        // Check if logged out
        if (document.querySelector('input[name="userid"]') || document.title.toLowerCase().includes('sign in')) {
          return { error: 'not_logged_in' };
        }

        const items = [];

        // Seller Hub table rows
        const rows = document.querySelectorAll('div[data-item-id], tr[data-item-id], [class*="str-item-row"], [class*="item-cell"]');

        rows.forEach(row => {
          const id = row.getAttribute('data-item-id') || row.getAttribute('data-testid') || '';
          const titleEl = row.querySelector('a[href*="/itm/"], a[href*="ebay.com/itm"]') ||
                          row.querySelector('[class*="item-title"] a') ||
                          row.querySelector('h3 a, h4 a');
          const priceEl = row.querySelector('[class*="price"], [data-testid*="price"]');
          const imgEl = row.querySelector('img[src*="ebayimg"]');
          const viewsEl = row.querySelector('[class*="views"], [class*="visit"]');
          const watchEl = row.querySelector('[class*="watch"]');

          if (titleEl) {
            const href = titleEl.href;
            const idFromUrl = (href || '').match(/\\/itm\\/(\\d+)/)?.[1] || id;
            items.push({
              id: idFromUrl,
              title: titleEl.textContent.trim(),
              price: priceEl?.textContent?.trim() || '',
              imageUrl: imgEl?.src || imgEl?.getAttribute('data-src') || '',
              url: href || '',
              views: viewsEl?.textContent?.trim() || '',
              watchers: watchEl?.textContent?.trim() || ''
            });
          }
        });

        // Fallback: try JSON in page scripts
        if (items.length === 0) {
          const scripts = Array.from(document.querySelectorAll('script[type="application/json"], script[id*="item"]'));
          for (const s of scripts) {
            try {
              const d = JSON.parse(s.textContent);
              if (d && (d.items || d.listings)) {
                const list = d.items || d.listings;
                list.forEach(item => items.push({
                  id: item.itemId || item.id || '',
                  title: item.title || item.itemTitle || '',
                  price: item.price?.value || item.currentPrice || '',
                  imageUrl: item.image?.imageUrl || '',
                  url: item.itemWebUrl || '',
                  views: '',
                  watchers: ''
                }));
              }
            } catch {}
          }
        }

        return items.length > 0 ? items : { error: 'no_items', title: document.title, url: location.href };
      })()
    `);

    win.destroy();
    return result;
  } catch (err) {
    if (win) try { win.destroy(); } catch {}
    return { error: err.message };
  }
});

ipcMain.handle('fetch-item-details', async (_, itemId) => {
  if (!itemId) return { error: 'no_item_id' };
  let win;
  try {
    win = await loadInHiddenWindow(`https://www.ebay.com/itm/${itemId}`, 4000);

    const details = await win.webContents.executeJavaScript(`
      (() => {
        const getText = sel => document.querySelector(sel)?.textContent?.trim() || '';
        const getAttr = (sel, attr) => document.querySelector(sel)?.getAttribute(attr) || '';

        const title = getText('h1.x-item-title__mainTitle span, h1[itemprop="name"]') ||
                      getText('h1');

        const priceEl = document.querySelector('[class*="x-price-primary"] span, .x-price-primary, [itemprop="price"]');
        const price = priceEl?.textContent?.trim() || priceEl?.getAttribute('content') || '';

        const condition = getText('[class*="x-item-condition"] span, .x-item-condition-value, [itemprop="itemCondition"]');

        const descFrame = document.querySelector('#desc_ifr, iframe[name*="desc"]');
        let description = '';
        if (descFrame) {
          try {
            description = descFrame.contentDocument?.body?.innerText?.substring(0, 1500) || '';
          } catch {}
        }
        if (!description) {
          description = getText('.ux-layout-section-evo__item--padding [class*="desc"], #vi-desc-maincntr') ||
                        getText('.item-description-text');
        }

        // Item specifics
        const specs = {};
        document.querySelectorAll('.ux-layout-section-evo__col, .itemAttr tr, dl[class*="item-specifics"] dt').forEach(el => {
          const label = el.querySelector('dt, .ux-labels-values__labels span')?.textContent?.trim();
          const value = el.querySelector('dd, .ux-labels-values__values span')?.textContent?.trim();
          if (label && value) specs[label] = value;
        });

        // Photos
        const photoEls = document.querySelectorAll('img[src*="ebayimg.com"][src*="s-l"], button[aria-label*="photo"], .filmstrip img');
        const photoCount = Math.max(photoEls.length, 1);

        // Shipping
        const shipping = getText('[class*="x-additional-info"] .ux-textspans--BOLD, .shi-cost .Bold');

        // Category breadcrumb
        const catEls = document.querySelectorAll('.seo-breadcrumb-text a, [class*="breadcrumb"] a');
        const category = Array.from(catEls).map(a => a.textContent.trim()).slice(-2).join(' > ');

        // Page stats
        const sold = getText('[class*="d-quantity__sold-and-available"], .sold-info');
        const available = getText('[class*="d-quantity"] .ux-textspans--BOLD');

        return { title, price, condition, description, specs, photoCount, shipping, category, sold, available };
      })()
    `);

    win.destroy();
    return details;
  } catch (err) {
    if (win) try { win.destroy(); } catch {}
    return { error: err.message };
  }
});

// ─── Claude AI ───────────────────────────────────────────────────────────────

ipcMain.handle('analyze-item', async (_, { item, details, messages, userMessage }) => {
  const apiKey = getStore().get('claudeApiKey');
  if (!apiKey) return { error: 'no_api_key' };

  let Anthropic;
  try {
    Anthropic = require('@anthropic-ai/sdk');
  } catch {
    const mod = await import('@anthropic-ai/sdk');
    Anthropic = mod.default;
  }

  const client = new Anthropic({ apiKey });

  const systemPrompt = `You are an expert eBay seller consultant with 15+ years of experience optimizing listings for maximum sales. You are reviewing a seller's active listing and providing honest, specific, actionable advice to get it to sell faster and for a better price.

Be direct, friendly, and specific. When you identify issues, explain WHY they matter and EXACTLY what to change. Prioritize the most impactful improvements. Keep your analysis conversational — this is a discussion, not a report.

Focus on:
- Title keywords (eBay search algorithm, character limits, what buyers actually search for)
- Pricing vs. market (whether to adjust, bundle, offer Best Offer)
- Photos (number, lighting, angles, background, zoom shots)
- Description (completeness, readability, keyword density, missing specs)
- Item specifics / attributes (completeness — these affect search ranking significantly)
- Category fit
- Shipping options and pricing
- Condition description accuracy`;

  const itemContext = `
Listing Under Review:
━━━━━━━━━━━━━━━━━━━━━━
Title: ${item.title}
Price: ${item.price || 'Unknown'}
Views: ${item.views || 'Unknown'} | Watchers: ${item.watchers || 'Unknown'}
URL: ${item.url}

Scraped Details:
- Condition: ${details?.condition || 'Not found'}
- Category: ${details?.category || 'Unknown'}
- Photos found: ${details?.photoCount || 'Unknown'}
- Shipping: ${details?.shipping || 'Unknown'}
- Description (excerpt): ${details?.description ? details.description.substring(0, 800) : 'Could not load'}
- Item Specifics: ${details?.specs ? Object.entries(details.specs).slice(0, 15).map(([k,v]) => `${k}: ${v}`).join(', ') : 'None found'}
━━━━━━━━━━━━━━━━━━━━━━`;

  // Build message history for the conversation
  const apiMessages = [];

  if (messages && messages.length > 0) {
    messages.forEach(m => {
      apiMessages.push({ role: m.role, content: m.content });
    });
  } else {
    // First message: auto-start the analysis
    apiMessages.push({
      role: 'user',
      content: `${itemContext}\n\nPlease analyze this listing and give me your honest assessment. What are the most important things I should change to get this item to sell?`
    });
  }

  if (userMessage) {
    apiMessages.push({ role: 'user', content: userMessage });
  }

  try {
    const response = await client.messages.create({
      model: 'claude-opus-4-5',
      max_tokens: 1200,
      system: systemPrompt,
      messages: apiMessages
    });

    return {
      content: response.content[0].text,
      role: 'assistant'
    };
  } catch (err) {
    return { error: err.message };
  }
});

ipcMain.handle('open-url', (_, url) => {
  shell.openExternal(url);
});
