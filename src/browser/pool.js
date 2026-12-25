import { chromium } from 'playwright';

export const CHROMIUM_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
export const DEFAULT_VIEWPORT = { width: 1280, height: 900 };
const HEAVY_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

let sharedBrowser = null;
let launchingPromise = null;
let launchCount = 0;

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
    launchCount
  };
}
