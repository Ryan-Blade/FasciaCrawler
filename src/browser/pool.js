import { chromium } from 'playwright';

export const CHROMIUM_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
export const DEFAULT_VIEWPORT = { width: 1280, height: 900 };
export const ACTIVE_PAGE_IDLE_MS = 3 * 60 * 1000;
const HEAVY_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

let sharedBrowser = null;
let launchingPromise = null;
let launchCount = 0;

// Zero-reload active page slot: keeps 1 { targetUrl, context, page, lastUsed } warm
// so /api/extract on the currently scanned live URL takes 0ms navigation time.
let activeEntry = null;
let activeIdleTimer = null;

export function normalizePoolUrl(targetUrl) {
  const raw = String(targetUrl || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.href;
    } catch {
      return raw;
    }
  }
  return raw.replace(/\\/g, '/');
}

function clearActiveIdleTimer() {
  if (activeIdleTimer) {
    clearTimeout(activeIdleTimer);
    activeIdleTimer = null;
  }
}

function scheduleActiveIdleClose() {
  clearActiveIdleTimer();
  activeIdleTimer = setTimeout(() => {
    closeActivePage('idle-timeout').catch(() => {});
  }, ACTIVE_PAGE_IDLE_MS);
  if (typeof activeIdleTimer.unref === 'function') activeIdleTimer.unref();
}

export async function closeActivePage(reason = 'manual') {
  clearActiveIdleTimer();
  const entry = activeEntry;
  activeEntry = null;
  if (!entry) return;
  await entry.context.close().catch(() => {});
  console.error(`[browser/pool] Closed active page (${reason}): ${entry.targetUrl}`);
}

export function getActivePageInfo() {
  if (!activeEntry || activeEntry.page.isClosed()) return null;
  return {
    targetUrl: activeEntry.targetUrl,
    lastUsed: activeEntry.lastUsed,
    idleMs: Date.now() - activeEntry.lastUsed
  };
}

/**
 * Returns the warm active page if `targetUrl` matches (0ms navigation!), otherwise
 * closes any previous active page, opens a fresh isolated context/page, navigates
 * with `waitUntil: 'domcontentloaded'`, and keeps it open for 3 minutes idle.
 */
export async function getOrOpenActivePage(targetUrl, options = {}) {
  const {
    viewport = DEFAULT_VIEWPORT,
    ignoreHTTPSErrors = true,
    blockHeavyResources = false,
    extraBlockedTypes = [],
    blockUrlRe = null,
    timeout = 25000,
    settleWaitMs = 0,
    onResponse = null,
    forceReload = false
  } = options;

  const normUrl = normalizePoolUrl(targetUrl);
  if (
    !forceReload &&
    activeEntry &&
    activeEntry.targetUrl === normUrl &&
    !activeEntry.page.isClosed() &&
    sharedBrowser?.isConnected()
  ) {
    activeEntry.lastUsed = Date.now();
    scheduleActiveIdleClose();
    return {
      page: activeEntry.page,
      context: activeEntry.context,
      reused: true,
      navMs: 0
    };
  }

  if (activeEntry) {
    await closeActivePage('url-switch');
  }

  const browser = await getBrowser();
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors });
  const page = await context.newPage();

  const blockedTypes = new Set(extraBlockedTypes);
  if (blockHeavyResources) {
    for (const t of HEAVY_RESOURCE_TYPES) blockedTypes.add(t);
  }
  if (blockedTypes.size > 0 || blockUrlRe) {
    await page.route('**/*', (route) => {
      const req = route.request();
      if (blockedTypes.has(req.resourceType())) {
        return route.abort('blockedbyclient');
      }
      if (blockUrlRe && blockUrlRe.test(req.url())) {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
  }

  if (typeof onResponse === 'function') {
    page.on('response', onResponse);
  }

  const navStart = performance.now();
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout });
    if (settleWaitMs > 0) {
      await page.waitForTimeout(settleWaitMs);
    }
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }
  const navMs = Math.round(performance.now() - navStart);

  if (typeof onResponse === 'function') {
    page.off('response', onResponse);
  }

  activeEntry = {
    targetUrl: normUrl,
    context,
    page,
    lastUsed: Date.now()
  };
  page.on('close', () => {
    if (activeEntry?.page === page) {
      clearActiveIdleTimer();
      activeEntry = null;
    }
  });
  scheduleActiveIdleClose();

  return { page, context, reused: false, navMs };
}

/**
 * Returns a single shared headless Chromium instance, launching it lazily on first
 * demand and automatically restarting if disconnected or closed.
 */
export async function getBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (launchingPromise) {
    return launchingPromise;
  }

  launchingPromise = (async () => {
    const t0 = performance.now();
    const browser = await chromium.launch({
      headless: true,
      args: CHROMIUM_ARGS
    });
    launchCount += 1;
    const ms = Math.round(performance.now() - t0);
    console.error(`[browser/pool] Launched shared Chromium (#${launchCount}) in ${ms}ms`);

    browser.on('disconnected', () => {
      if (sharedBrowser === browser) {
        console.error('[browser/pool] Shared Chromium disconnected; will restart on next request');
        sharedBrowser = null;
      }
    });

    sharedBrowser = browser;
    return browser;
  })();

  try {
    return await launchingPromise;
  } finally {
    launchingPromise = null;
  }
}

/**
 * Executes `fn(page, context)` inside a fresh isolated browser context on the shared
 * Chromium instance. Always closes the context in `finally` so RAM stays flat.
 */
export async function withPage(fn, options = {}) {
  const {
    viewport = DEFAULT_VIEWPORT,
    ignoreHTTPSErrors = true,
    blockHeavyResources = false,
    extraBlockedTypes = [],
    blockUrlRe = null
  } = options;

  const browser = await getBrowser();
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors });
  try {
    const page = await context.newPage();

    const blockedTypes = new Set(extraBlockedTypes);
    if (blockHeavyResources) {
      for (const t of HEAVY_RESOURCE_TYPES) blockedTypes.add(t);
    }

    if (blockedTypes.size > 0 || blockUrlRe) {
      await page.route('**/*', (route) => {
        const req = route.request();
        const rType = req.resourceType();
        if (blockedTypes.has(rType)) {
          return route.abort('blockedbyclient');
        }
        if (blockUrlRe && blockUrlRe.test(req.url())) {
          return route.abort('blockedbyclient');
        }
        return route.continue();
      });
    }

    return await fn(page, context);
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Closes the shared Chromium browser instance cleanly if active.
 */
export async function closeBrowser() {
  await closeActivePage('shutdown');
  if (launchingPromise) {
    try {
      await launchingPromise;
    } catch {
      // ignore failed launch during shutdown
    }
  }
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (browser) {
    await browser.close().catch(() => {});
    console.error('[browser/pool] Closed shared Chromium');
  }
}

export function getPoolStats() {
  return {
    connected: Boolean(sharedBrowser && sharedBrowser.isConnected()),
    launchCount,
    activePage: getActivePageInfo()
  };
}
