import fs from 'fs';
import path from 'path';
import { chromium, Browser, BrowserContext, Page } from 'playwright';

// =============================================================================
// CONFIGURATION
// =============================================================================

/**
 * A crawl target — can be a bare URL string, or an object with an optional
 * `beforeCapture` hook that runs after networkidle for per-URL customisation.
 *
 * @example
 * // Simple string target
 * 'https://example.com'
 *
 * // Object target with custom hook
 * { url: 'https://example.com', beforeCapture: async (page) => { ... } }
 */
type TargetInput = string | TargetConfig;

interface TargetConfig {
  url: string;
  /**
   * Optional async hook executed after networkidle and universal issue handlers,
   * but before the HTML snapshot is taken.  Use to perform site-specific actions
   * (e.g. clicking "Accept all", filling forms, dismissing a unique modal).
   */
  beforeCapture?: (page: Page) => Promise<void>;
}

/** Normalise a TargetInput to a TargetConfig. */
function normaliseTarget(t: TargetInput): TargetConfig {
  return typeof t === 'string' ? { url: t } : t;
}

/**
 * CrawlerConfig defines all runtime behaviour of the WebCrawler.
 * All fields have sensible defaults via DEFAULT_CONFIG below.
 */
interface CrawlerConfig {
  /** List of URLs (or TargetConfig objects) to crawl. */
  targets: TargetInput[];

  /** Directory where crawled .html files are saved. */
  outputDir: string;

  // ── TOGGLE ────────────────────────────────────────────────────────────────
  // Set `includeAssets` to `true`  → all resources (images, fonts, media) load.
  // Set `includeAssets` to `false` → images, fonts, and media are blocked via
  //   page.route() to reduce bandwidth and speed up crawling.
  // ─────────────────────────────────────────────────────────────────────────
  includeAssets: boolean;

  /** Maximum number of pages to crawl simultaneously. */
  concurrency: number;

  /** How many times to retry a failed URL before giving up. */
  maxRetries: number;

  /** Page load timeout in milliseconds (applies to networkidle wait). */
  timeout: number;

  /**
   * User-Agent string sent with every request.
   * Using a real browser UA avoids bot-detection and ensures sites
   * return the same HTML a real user would receive.
   */
  userAgent: string;
}

const DEFAULT_CONFIG: CrawlerConfig = {
  targets: [
    'https://cmlabs.co',
    'https://sequence.day',
    'https://github.com',
  ],
  outputDir: path.resolve(__dirname, 'results'),

  // ── TOGGLE: flip this to `true` to allow all assets (images, fonts, media) ──
  includeAssets: false,

  concurrency: 3,
  maxRetries: 2,
  timeout: 60_000,
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/124.0.0.0 Safari/537.36',
};

// =============================================================================
// LOGGER
// =============================================================================

/**
 * Static logger with timestamped, levelled output.
 * Keeps all console output uniform and easy to parse at a glance.
 */
class Logger {
  private static timestamp(): string {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
  }

  static info(message: string): void {
    console.log(`[${Logger.timestamp()}] ℹ  ${message}`);
  }

  static success(message: string): void {
    console.log(`[${Logger.timestamp()}] ✓  ${message}`);
  }

  static error(message: string): void {
    console.error(`[${Logger.timestamp()}] ✗  ${message}`);
  }

  static warn(message: string): void {
    console.warn(`[${Logger.timestamp()}] ⚠  ${message}`);
  }
}

// =============================================================================
// ISSUE HANDLER TYPES
// =============================================================================

/**
 * Result of a single issue handler run against one page.
 */
interface IssueResult {
  /** Human-readable handler name. */
  handler: string;
  /** Whether the issue was detected on this page. */
  detected: boolean;
  /** Whether the dismissal attempt succeeded (always false for detect-only handlers). */
  dismissed: boolean;
  /** Optional detail message (e.g. which selector matched, or an error reason). */
  detail?: string;
}

/**
 * Plugin interface for issue handlers.
 *
 * Each handler is responsible for one class of page problem (banners, widgets,
 * overlays, etc.).  Both `detect` and `dismiss` must never throw — wrap
 * risky operations in try/catch internally.
 */
interface IssueHandler {
  /** Unique identifier shown in logs and the report. */
  readonly name: string;
  /** Returns true if this handler's issue is currently present on the page. */
  detect(page: Page): Promise<boolean>;
  /**
   * Best-effort dismissal.  Must not throw.
   * Detect-only handlers (e.g. PaywallDetector) should implement this as a no-op.
   */
  dismiss(page: Page): Promise<void>;
}

// =============================================================================
// SHADOW DOM HELPER
// =============================================================================

/**
 * Recursively queries shadow DOM trees for a CSS selector.
 * Returns the first matching element, or null.
 * Executed inside the browser via page.evaluate().
 */
const DEEP_QUERY_SHADOW_FN = `
  function deepQueryShadow(root, selector) {
    const direct = root.querySelector(selector);
    if (direct) return direct;
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot) {
        const found = deepQueryShadow(el.shadowRoot, selector);
        if (found) return found;
      }
    }
    return null;
  }
`;

/**
 * Attempts to click a selector that may be inside a shadow DOM tree.
 * Falls back to Playwright's pierce locator if the evaluate approach fails.
 */
async function clickInShadowOrDom(page: Page, selector: string): Promise<boolean> {
  try {
    // First attempt: pierce through shadow roots via page.evaluate.
    const clicked = await page.evaluate(
      ({ fn, sel }) => {
        // eslint-disable-next-line no-new-func
        const deepQuery = new Function('root', 'selector', fn.replace('function deepQueryShadow', 'return').replace('deepQueryShadow', '') + '\nreturn deepQueryShadow(root, selector)') as (root: Element | Document | ShadowRoot, sel: string) => Element | null;
        const el = deepQuery(document, sel) as HTMLElement | null;
        if (el) { el.click(); return true; }
        return false;
      },
      { fn: DEEP_QUERY_SHADOW_FN, sel: selector },
    );
    if (clicked) return true;
  } catch {
    // ignore
  }

  // Second attempt: Playwright's built-in shadow-piercing locator.
  try {
    const loc = page.locator(selector);
    if (await loc.count() > 0) {
      await loc.first().click({ timeout: 2_000 });
      return true;
    }
  } catch {
    // ignore
  }

  return false;
}

// =============================================================================
// BUILT-IN ISSUE HANDLERS (9)
// =============================================================================

/**
 * Handler 1 — SweetAlert2 / SweetAlert (swal2-popup, swal2-container).
 * cmlabs.co uses SweetAlert2 for its cookie/promo banner.
 */
class SweetAlert2Handler implements IssueHandler {
  readonly name = 'SweetAlert2Handler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      if (w.Swal || w.swal) return true;
      const container = document.querySelector('.swal2-container, .swal2-popup');
      if (!container) return false;
      const style = window.getComputedStyle(container);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      // Invoke the SweetAlert2 JS API directly — most reliable approach.
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = window as any;
        w.Swal?.close();
        w.swal?.clickConfirm?.();
      });
      await page.waitForTimeout(200);

      // Fallback: click the close button in DOM / shadow DOM.
      for (const sel of ['button.swal2-close', '.swal2-confirm', '.swal2-cancel']) {
        if (await clickInShadowOrDom(page, sel)) break;
      }
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 2 — Cookie / GDPR consent banners.
 * Covers OneTrust, Cookiebot, and common generic patterns.
 */
class CookieConsentHandler implements IssueHandler {
  readonly name = 'CookieConsentHandler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      const selectors = [
        '#onetrust-banner-sdk',
        '#CybotCookiebanner',
        '#cookie-banner',
        '[class*="cookie"][class*="banner"]',
        '[id*="cookie-consent"]',
        '[class*="consent-banner"]',
        '[class*="gdpr"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      // Suppress OneTrust's initialisation callback to prevent re-show.
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).OptanonWrapper = (): void => {};
      });

      // Click the accept-all / dismiss button (ordered by specificity).
      const acceptSelectors = [
        '#onetrust-accept-btn-handler',
        '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
        '[class*="cookie"] button[class*="accept"]',
        '[class*="cookie"] button[class*="agree"]',
        '[class*="consent"] button[class*="accept"]',
        'button[aria-label*="Accept" i]',
        'button[aria-label*="Allow all" i]',
      ];

      for (const sel of acceptSelectors) {
        if (await clickInShadowOrDom(page, sel)) break;
      }

      // Persist consent in storage so the banner doesn't re-appear.
      await page.evaluate(() => {
        const keys = ['cookieConsent', 'cookie_accepted', 'gdpr_accepted', 'cookies_accepted'];
        keys.forEach((k) => {
          try { localStorage.setItem(k, 'true'); } catch { /* ignore */ }
          try { sessionStorage.setItem(k, 'true'); } catch { /* ignore */ }
        });
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 3 — Chat widgets (Intercom, Crisp, Zendesk, Drift).
 * These often render inside shadow DOMs or cross-origin iframes.
 */
class ChatWidgetHandler implements IssueHandler {
  readonly name = 'ChatWidgetHandler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any;
      if (w.Intercom || w.$crisp || w.zE || w.drift) return true;
      const selectors = ['#intercom-container', '.crisp-client', '#launcher', '[data-id="drift-widget"]', '#hubspot-messages-iframe-container'];
      return selectors.some((sel) => !!document.querySelector(sel));
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      // Invoke JS APIs exposed on the parent window — works even if the widget
      // renders inside a cross-origin iframe.
      await page.evaluate(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = window as any;
        try { w.Intercom?.('hide'); } catch { /* ignore */ }
        try { w.Intercom?.('shutdown'); } catch { /* ignore */ }
        try { w.$crisp?.push(['do', 'chat:hide']); } catch { /* ignore */ }
        try { w.zE?.('messenger', 'hide'); } catch { /* ignore */ }
        try { w.drift?.api?.widget?.hide(); } catch { /* ignore */ }
      });

      // Hide the container element directly for cases where the API isn't exposed.
      await page.evaluate(() => {
        const selectors = ['#intercom-container', '.crisp-client', '#launcher', '[data-id="drift-widget"]', '#hubspot-messages-iframe-container'];
        selectors.forEach((sel) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (el) el.style.display = 'none';
        });
      });

      // Shadow DOM fallback: attempt to click close buttons inside widget shadow roots.
      const closeSels = ['[aria-label*="close" i]', 'button[class*="close"]'];
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          for (const sel of closeSels) {
            const btn = frame.locator(sel).first();
            if (await btn.count() > 0) {
              await btn.click({ timeout: 1_500 });
              break;
            }
          }
        } catch {
          // cross-origin iframe — skip
        }
      }
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 4 — Region / language selector modals (e.g. GitHub's country picker,
 * locale-detection modals shown on first visit).
 */
class RegionSelectorHandler implements IssueHandler {
  readonly name = 'RegionSelectorHandler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      const text = document.body?.innerText ?? '';
      const hasKeywords = /select\s+(?:a\s+)?region|choose\s+(?:your\s+)?(?:language|country)|country\s+selector/i.test(text);
      if (!hasKeywords) return false;
      // Confirm it's inside a visible modal/dialog.
      const dialogs = document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="dialog"]');
      return Array.from(dialogs).some((el) => {
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      const dismissSelectors = [
        'button[aria-label*="close" i]',
        'button[aria-label*="dismiss" i]',
        '[class*="modal"] button[class*="close"]',
        '[role="dialog"] button[class*="close"]',
        'button:has-text("Continue")',
        'button:has-text("Dismiss")',
      ];

      for (const sel of dismissSelectors) {
        try {
          const loc = page.locator(sel).first();
          if (await loc.count() > 0) {
            await loc.click({ timeout: 2_000 });
            break;
          }
        } catch { /* try next */ }
      }

      // Persist locale preference to prevent re-showing.
      await page.evaluate(() => {
        try { localStorage.setItem('locale', 'en'); } catch { /* ignore */ }
        try { localStorage.setItem('preferred_language', 'en'); } catch { /* ignore */ }
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 5 — Newsletter / promo popups (timer or scroll triggered).
 */
class NewsletterPopupHandler implements IssueHandler {
  readonly name = 'NewsletterPopupHandler';

  async detect(page: Page): Promise<boolean> {
    // Wait briefly so timer-triggered popups have a chance to appear.
    await page.waitForTimeout(500);
    return page.evaluate(() => {
      const selectors = [
        '[class*="popup"][class*="newsletter"]',
        '[class*="modal"][class*="newsletter"]',
        '[class*="popup"][class*="promo"]',
        '[id*="newsletter-popup"]',
        '[id*="email-capture"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
      });
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      const closeSelectors = [
        '[class*="popup"] button[class*="close"]',
        '[class*="modal"] button[class*="close"]',
        '[id*="newsletter"] button[class*="close"]',
        'button[aria-label*="close" i]',
        'button[aria-label*="no thanks" i]',
      ];

      for (const sel of closeSelectors) {
        if (await clickInShadowOrDom(page, sel)) break;
      }

      // Prevent re-triggering via session/local storage flags.
      await page.evaluate(() => {
        const keys = ['nl_dismissed', 'newsletter_dismissed', 'popup_shown', 'promo_dismissed'];
        keys.forEach((k) => {
          try { sessionStorage.setItem(k, '1'); } catch { /* ignore */ }
          try { localStorage.setItem(k, '1'); } catch { /* ignore */ }
        });
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 6 — Push notification DOM overlays (not browser-native prompts,
 * but custom DOM elements that mimic them).
 */
class PushNotificationHandler implements IssueHandler {
  readonly name = 'PushNotificationHandler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      const selectors = [
        '[class*="push-notification"][class*="prompt"]',
        '[id*="push-overlay"]',
        '[class*="push-prompt"]',
        '[class*="notification-prompt"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      const denySelectors = [
        '[class*="push"] button[class*="deny"]',
        '[class*="push"] button[class*="no"]',
        '[class*="push"] button[class*="close"]',
        '[id*="push"] button[class*="deny"]',
      ];

      for (const sel of denySelectors) {
        if (await clickInShadowOrDom(page, sel)) break;
      }

      // Hide remaining containers.
      await page.evaluate(() => {
        document.querySelectorAll('[class*="push-prompt"], [id*="push-overlay"]').forEach((el) => {
          (el as HTMLElement).style.display = 'none';
        });
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 7 — Paywall / login-wall detector.
 * DETECT ONLY — never attempts to bypass. Sets `degraded: true` in the report.
 */
class PaywallDetector implements IssueHandler {
  readonly name = 'PaywallDetector';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      const selectors = [
        '[class*="paywall"]',
        '[id*="paywall"]',
        '[class*="subscription-wall"]',
        '[class*="login-required"]',
        '[class*="subscriber-only"]',
        '[class*="metered-content"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });
    });
  }

  /**
   * No-op: paywalls cannot be programmatically bypassed.
   * The crawler will save whatever HTML is visible and mark the result degraded.
   */
  async dismiss(_page: Page): Promise<void> {
    // Intentional no-op — detect only.
  }
}

/**
 * Handler 8 — Infinite loading spinners / loading overlays that persist
 * after networkidle (broken JS, race conditions, etc.).
 */
class LoadingSpinnerHandler implements IssueHandler {
  readonly name = 'LoadingSpinnerHandler';

  async detect(page: Page): Promise<boolean> {
    return page.evaluate(() => {
      const selectors = [
        '[class*="spinner"]',
        '[class*="loading-overlay"]',
        '[class*="page-loader"]',
        '[id*="loading"]',
        '[class*="sk-"] [class*="sk-"]',
      ];
      return selectors.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return false;
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
      });
    });
  }

  async dismiss(page: Page): Promise<void> {
    try {
      // Force-hide all detected spinner / overlay elements.
      await page.evaluate(() => {
        const selectors = ['[class*="spinner"]', '[class*="loading-overlay"]', '[class*="page-loader"]', '[id*="loading"]'];
        selectors.forEach((sel) => {
          document.querySelectorAll(sel).forEach((el) => {
            (el as HTMLElement).style.display = 'none';
          });
        });
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * Handler 9 — Shadow DOM & iFrame encapsulation.
 * Catches close/dismiss buttons that are buried inside shadow roots or
 * same-origin iframes and were missed by the handlers above.
 */
class ShadowDomIframeHandler implements IssueHandler {
  readonly name = 'ShadowDomIframeHandler';

  async detect(page: Page): Promise<boolean> {
    // Check for elements with shadow roots that contain dismiss-style buttons.
    const hasShadowCloseBtn = await page.evaluate((fn: string) => {
      // eslint-disable-next-line no-new-func
      const deepQuery = new Function(
        'root',
        'selector',
        fn + '\nreturn deepQueryShadow(root, selector);',
      ) as (root: Document | ShadowRoot, sel: string) => Element | null;
      return !!(
        deepQuery(document, 'button[class*="close"]') ||
        deepQuery(document, '[aria-label*="close" i]') ||
        deepQuery(document, 'button[class*="dismiss"]')
      );
    }, DEEP_QUERY_SHADOW_FN);

    if (hasShadowCloseBtn) return true;

    // Check for non-main frames that might contain widgets.
    return page.frames().length > 1;
  }

  async dismiss(page: Page): Promise<void> {
    try {
      // Attempt shadow DOM close buttons.
      await page.evaluate((fn: string) => {
        // eslint-disable-next-line no-new-func
        const deepQuery = new Function(
          'root',
          'selector',
          fn + '\nreturn deepQueryShadow(root, selector);',
        ) as (root: Document | ShadowRoot, sel: string) => HTMLElement | null;

        const selectors = ['button[class*="close"]', '[aria-label*="close" i]', 'button[class*="dismiss"]'];
        for (const sel of selectors) {
          const el = deepQuery(document, sel);
          if (el) { el.click(); break; }
        }
      }, DEEP_QUERY_SHADOW_FN);

      // Attempt close buttons inside same-origin child frames.
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          for (const sel of ['button[class*="close"]', '[aria-label*="close" i]']) {
            const btn = frame.locator(sel).first();
            if (await btn.count() > 0) {
              await btn.click({ timeout: 1_500 });
              break;
            }
          }
        } catch {
          // cross-origin frame — skip silently
        }
      }
    } catch {
      // best-effort
    }
  }
}

// =============================================================================
// ISSUE HANDLER REGISTRY
// =============================================================================

/**
 * Registry that holds an ordered list of IssueHandlers.
 * Call `runAll(page)` to run every handler sequentially.
 * Errors from any individual handler are caught and recorded — they never
 * propagate or abort the crawl.
 */
class IssueHandlerRegistry {
  private readonly handlers: IssueHandler[] = [];

  register(...handlers: IssueHandler[]): this {
    this.handlers.push(...handlers);
    return this;
  }

  async runAll(page: Page): Promise<IssueResult[]> {
    const results: IssueResult[] = [];

    for (const handler of this.handlers) {
      let detected = false;
      let dismissed = false;
      let detail: string | undefined;

      try {
        detected = await handler.detect(page);
      } catch (err) {
        detail = `detect() threw: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (detected) {
        try {
          await handler.dismiss(page);
          dismissed = handler.name !== 'PaywallDetector'; // paywall is detect-only
        } catch (err) {
          detail = `dismiss() threw: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      results.push({ handler: handler.name, detected, dismissed, detail });
    }

    return results;
  }
}

/**
 * Singleton registry pre-loaded with all 9 built-in handlers.
 * The order matters: consent banners → widgets → modals → technical issues.
 */
const defaultRegistry = new IssueHandlerRegistry().register(
  new SweetAlert2Handler(),
  new CookieConsentHandler(),
  new ChatWidgetHandler(),
  new RegionSelectorHandler(),
  new NewsletterPopupHandler(),
  new PushNotificationHandler(),
  new PaywallDetector(),
  new LoadingSpinnerHandler(),
  new ShadowDomIframeHandler(),
);

// =============================================================================
// VERIFICATION TYPES
// =============================================================================

interface StaticChecks {
  hasBaseTag: boolean;
  hasHtmlStructure: boolean;
  hasTitle: boolean;
  fileSizeOk: boolean;
  isComplete: boolean;
}

interface DynamicChecks {
  opens: boolean;
  hasVisibleText: boolean;
  hasHeading: boolean;
  hasBlockingOverlay: boolean;
  consoleErrors: string[];
}

interface VerificationResult {
  url: string;
  file: string;
  fileSizeBytes: number;
  static: StaticChecks;
  dynamic: DynamicChecks;
  /** Issue handler results from crawl-time (injected after crawl). */
  issues: IssueResult[];
  /**
   * True if a paywall or login-wall was detected during crawling.
   * The file was saved, but content may be incomplete.
   */
  degraded: boolean;
  /** True only if all static + dynamic checks pass and degraded is false. */
  passed: boolean;
}

// =============================================================================
// RESULT VERIFIER
// =============================================================================

/**
 * Runs static (file-parse) and dynamic (file:// in Playwright) checks
 * against each saved HTML file.
 */
class ResultVerifier {
  /** Minimum acceptable file size (10 KB). */
  private static readonly MIN_SIZE_BYTES = 10 * 1024;

  /**
   * Error patterns that are expected when a page is opened offline.
   * These come from third-party analytics/tracking SDKs whose internal
   * module wiring fails without a live network — they do NOT indicate
   * that the crawled content itself is broken.
   */
  private static readonly EXPECTED_OFFLINE_ERRORS: RegExp[] = [
    /fbeventsModules/i,         // Facebook Pixel internal module registry
    /fbq\s+is\s+not/i,          // Facebook Pixel global
    /Can't find variable:\s+fbq/i,
    /googletagmanager/i,        // Google Tag Manager
    /google-analytics/i,
    /analytics\.js/i,
    /hotjar/i,
    /clarity\.ms/i,             // Microsoft Clarity
    /cdn\.segment\.com/i,
    /static\.ads-twitter\.com/i,
  ];

  private static isExpectedOfflineError(msg: string): boolean {
    return ResultVerifier.EXPECTED_OFFLINE_ERRORS.some((re) => re.test(msg));
  }

  // ---------------------------------------------------------------------------
  // Static checks — parse the saved HTML, no browser needed.
  // ---------------------------------------------------------------------------

  private static runStaticChecks(html: string): StaticChecks {
    return {
      hasBaseTag: /<base\s+href=/i.test(html),
      hasHtmlStructure: /<html[\s>]/i.test(html) && /<head[\s>]/i.test(html) && /<body[\s>]/i.test(html),
      hasTitle: /<title>[^<]+<\/title>/i.test(html),
      fileSizeOk: Buffer.byteLength(html, 'utf-8') >= ResultVerifier.MIN_SIZE_BYTES,
      isComplete: html.slice(-200).toLowerCase().includes('</html>'),
    };
  }

  // ---------------------------------------------------------------------------
  // Dynamic checks — open the file in a headless browser and inspect the DOM.
  // ---------------------------------------------------------------------------

  private static async runDynamicChecks(
    browser: Browser,
    filePath: string,
  ): Promise<DynamicChecks> {
    const checks: DynamicChecks = {
      opens: false,
      hasVisibleText: false,
      hasHeading: false,
      hasBlockingOverlay: false,
      consoleErrors: [],
    };

    let context: BrowserContext | null = null;
    let page: Page | null = null;

    try {
      context = await browser.newContext();
      page = await context.newPage();

      // Collect JavaScript errors fired during page load.
      // Known third-party analytics/tracking SDK failures (expected offline)
      // are silently filtered to avoid false positives.
      page.on('pageerror', (err) => {
        const msg = err.message.slice(0, 200);
        if (!ResultVerifier.isExpectedOfflineError(msg)) {
          checks.consoleErrors.push(msg);
        }
      });

      const fileUrl = `file://${filePath}`;
      await page.goto(fileUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      checks.opens = true;

      // Check for visible body text.
      checks.hasVisibleText = await page.evaluate(
        () => (document.body?.innerText?.trim().length ?? 0) > 100,
      );

      // Check for at least one h1 or h2 in the DOM.
      checks.hasHeading = await page.evaluate(
        () => document.querySelectorAll('h1, h2').length > 0,
      );

      // Check for blocking overlays that would obscure content.
      // Selectors are intentionally specific to avoid false positives on
      // legitimate page elements that share class-name fragments.
      checks.hasBlockingOverlay = await page.evaluate(() => {
        const overlaySelectors = [
          // SweetAlert2
          '.swal2-container',
          '.swal2-popup',
          // Cookie / GDPR banners (specific IDs to avoid false positives)
          '#onetrust-banner-sdk',
          '#CybotCookiebanner',
          // Paywalls
          '[class*="paywall"]',
          '[class*="subscription-wall"]',
          '[class*="subscriber-only"]',
          // Explicit full-screen overlays (position:fixed covering the viewport)
          '[class*="cookie-banner"]',
          '[class*="consent-banner"]',
          '[id*="cookie-consent"]',
        ];
        return overlaySelectors.some((sel) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return false;
          const s = window.getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
        });
      });
    } catch (err) {
      if (!checks.opens) {
        // page.goto itself failed
        checks.consoleErrors.push(err instanceof Error ? err.message : String(err));
      }
    } finally {
      await page?.close();
      await context?.close();
    }

    return checks;
  }

  // ---------------------------------------------------------------------------
  // Public API.
  // ---------------------------------------------------------------------------

  static async verifyFile(
    browser: Browser,
    url: string,
    filePath: string,
    issues: IssueResult[] = [],
  ): Promise<VerificationResult> {
    const html = await fs.promises.readFile(filePath, 'utf-8');
    const fileSizeBytes = Buffer.byteLength(html, 'utf-8');
    const staticChecks = ResultVerifier.runStaticChecks(html);
    const dynamicChecks = await ResultVerifier.runDynamicChecks(browser, filePath);

    const degraded = issues.some((r) => r.handler === 'PaywallDetector' && r.detected);

    const passed =
      !degraded &&
      Object.values(staticChecks).every(Boolean) &&
      dynamicChecks.opens &&
      dynamicChecks.hasVisibleText &&
      dynamicChecks.hasHeading &&
      !dynamicChecks.hasBlockingOverlay &&
      dynamicChecks.consoleErrors.length === 0;

    return {
      url,
      file: path.basename(filePath),
      fileSizeBytes,
      static: staticChecks,
      dynamic: dynamicChecks,
      issues,
      degraded,
      passed,
    };
  }

  static async verifyAll(
    browser: Browser,
    entries: Array<{ url: string; filePath: string; issues: IssueResult[] }>,
  ): Promise<VerificationResult[]> {
    const results: VerificationResult[] = [];
    for (const entry of entries) {
      try {
        const result = await ResultVerifier.verifyFile(browser, entry.url, entry.filePath, entry.issues);
        results.push(result);
      } catch (err) {
        Logger.error(`Verification failed for ${entry.url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return results;
  }
}

// =============================================================================
// REPORT OUTPUT
// =============================================================================

/** Print a human-readable verification summary table to stdout. */
function printVerificationReport(results: VerificationResult[]): void {
  console.log('');
  console.log('═'.repeat(70));
  console.log('  VERIFICATION REPORT');
  console.log('═'.repeat(70));

  for (const r of results) {
    const overall = r.passed ? '✓  PASS' : r.degraded ? '⚠  DEGRADED' : '✗  FAIL';
    console.log(`\n  ${overall}  —  ${r.file}  (${(r.fileSizeBytes / 1024).toFixed(1)} KB)`);
    console.log(`  URL: ${r.url}`);

    // Static checks
    console.log('  ┌─ Static');
    for (const [key, val] of Object.entries(r.static)) {
      const icon = val ? '✓' : '✗';
      console.log(`  │  ${icon}  ${key}`);
    }

    // Dynamic checks
    console.log('  ├─ Dynamic');
    for (const [key, val] of Object.entries(r.dynamic)) {
      if (key === 'consoleErrors') continue;
      const icon = key === 'hasBlockingOverlay' ? (!val ? '✓' : '✗') : (val ? '✓' : '✗');
      console.log(`  │  ${icon}  ${key}`);
    }
    if (r.dynamic.consoleErrors.length > 0) {
      console.log(`  │  ✗  consoleErrors (${r.dynamic.consoleErrors.length}):`);
      r.dynamic.consoleErrors.slice(0, 3).forEach((e) => console.log(`  │     • ${e}`));
    } else {
      console.log('  │  ✓  consoleErrors (0)');
    }

    // Issue handler results (only show detected ones to keep output clean)
    const detectedIssues = r.issues.filter((i) => i.detected);
    if (detectedIssues.length > 0) {
      console.log('  ├─ Issues detected & handled');
      for (const issue of detectedIssues) {
        const icon = issue.dismissed ? '✓' : '⚠';
        const extra = issue.detail ? `  (${issue.detail})` : '';
        console.log(`  │  ${icon}  ${issue.handler}${extra}`);
      }
    }

    if (r.degraded) {
      console.log('  └─ ⚠  Content may be incomplete — paywall/login-wall was detected.');
    } else {
      console.log('  └─ ' + (r.passed ? 'All checks passed.' : 'One or more checks failed.'));
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const degraded = results.filter((r) => r.degraded).length;
  const failed = results.filter((r) => !r.passed && !r.degraded).length;

  console.log('');
  console.log('─'.repeat(70));
  console.log(`  Summary:  ✓ ${passed} passed  ⚠ ${degraded} degraded  ✗ ${failed} failed`);
  console.log('═'.repeat(70));
}

/** Write a machine-readable JSON report to results/report.json. */
async function writeJsonReport(results: VerificationResult[], outputDir: string): Promise<void> {
  const reportPath = path.join(outputDir, 'report.json');
  const report = {
    generatedAt: new Date().toISOString(),
    summary: {
      total: results.length,
      passed: results.filter((r) => r.passed).length,
      degraded: results.filter((r) => r.degraded).length,
      failed: results.filter((r) => !r.passed && !r.degraded).length,
    },
    results,
  };
  await fs.promises.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf-8');
  Logger.info(`Report written → ${reportPath}`);
}

// =============================================================================
// PURE HELPERS
// =============================================================================

/** Async sleep used for exponential backoff between retries. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Injects a <base href="..."> tag as the very first child of <head>.
 * This ensures that relative URLs in the saved HTML (stylesheets, scripts,
 * links) resolve correctly when the file is opened from the local filesystem.
 */
function injectBaseTag(html: string, url: string): string {
  const baseTag = `<base href="${url}">`;
  // Insert immediately after the opening <head> tag (case-insensitive).
  return html.replace(/(<head[^>]*>)/i, `$1\n  ${baseTag}`);
}

/**
 * Removes external <script src="..."> tags for popup/widget libraries from
 * the saved HTML.  Without this, deferred scripts (e.g. sweetalert2) load
 * from the live origin and overwrite our window.Swal stub, re-firing popups
 * when the file is opened locally.
 *
 * Matched src patterns are replaced with HTML comments so the snapshot still
 * documents which libraries the page loaded.
 */
function stripExternalPopupScripts(html: string): string {
  const blocked = [
    /sweetalert/i,
    /sweetalert2/i,
    // Chat widgets
    /intercom/i,
    /crisp\.chat|cdn\.crisp/i,
    /zopim|zendesk.*widget/i,
    /drift\.com/i,
    /tawk\.to/i,
    // Push / notification
    /onesignal/i,
    /pushcrew/i,
    /webpushr/i,
  ];
  // Match both <script src="..."></script> and <script src="..." defer ...></script>
  return html.replace(
    /<script\b([^>]*)\bsrc=(["'])([^"']+)\2([^>]*)>([\s\S]*?)<\/script>/gi,
    (match, pre, _q, src, post, body) => {
      if (blocked.some((re) => re.test(src))) {
        return `<!-- [crawler-blocked] ${src} -->`;
      }
      return match;
    },
  );
}

/**
 * Injects a neutralizer <script> block as the very first script executed
 * when the saved HTML is opened locally.  Stubs out popup libraries
 * (SweetAlert2, Intercom, Popper, etc.) so they cannot re-initialize
 * overlays that were dismissed during crawling.
 *
 * The script is injected immediately before </head> so it executes after
 * the <base> tag is parsed but before any third-party scripts run.
 */
function injectNeutralizerScript(html: string): string {
  const script = `
  <script>
    /* ── cmlabs-crawler: offline safety net ─────────────────────────────
     * Stubs out popup / widget libraries so that overlays dismissed during
     * crawling cannot re-initialize when this file is opened locally.
     * ──────────────────────────────────────────────────────────────────── */
    (function () {
      var noop = function () { return { then: function (cb) { cb && cb({ isConfirmed: false }); return this; }, catch: function () { return this; } }; };
      // SweetAlert2 / SweetAlert — include mixin() so swal.mixin({}).fire() is safe
      var swalStub = { fire: noop, close: noop, isVisible: function () { return false; }, getPopup: noop, getContainer: noop, mixin: function () { return swalStub; }, showLoading: noop, hideLoading: noop };
      window.Swal  = swalStub;
      window.swal  = swalStub;
      // Popper.js (prevents "Popper is not defined" errors from Bootstrap/Swal)
      if (!window.Popper) window.Popper = { createPopper: noop, detectOverflow: noop };
      // Chat widgets
      window.Intercom = noop;
      window.$crisp   = { push: noop, get: noop, is: function () { return false; } };
      window.zE       = noop;
      window.drift    = { api: { widget: { hide: noop } } };
      // OneTrust
      window.OptanonWrapper = noop;
      window.OneTrust       = { AllowAll: noop, RejectAll: noop };
      // Google Tag Manager / analytics
      window.dataLayer = window.dataLayer || [];
      window.gtag = function () {};
      // Facebook Pixel (prevents __fbeventsModules errors when offline)
      window.fbq  = window.fbq  || function () {};
      window._fbq = window._fbq || window.fbq;
      window.fbq.queue = []; window.fbq.version = '2.0'; window.fbq.loaded = true;
      // Hotjar, Mixpanel, Segment stubs
      window.hj      = window.hj      || function () {};
      window.mixpanel = window.mixpanel || { track: noop, identify: noop };
      window.analytics = window.analytics || { track: noop, page: noop };
      // Bootstrap — each component must be a constructor (new bootstrap.Modal(...)) AND
      // expose static getInstance / getOrCreateInstance helpers.
      if (!window.bootstrap) {
        var _bsCls = function () { return { show: noop, hide: noop, toggle: noop, dispose: noop, handleUpdate: noop }; };
        _bsCls.getInstance = noop; _bsCls.getOrCreateInstance = noop;
        window.bootstrap = {
          Modal:    _bsCls,
          Tooltip:  _bsCls,
          Popover:  _bsCls,
          Collapse: _bsCls,
          Dropdown: _bsCls,
          Alert:    _bsCls,
          Button:   _bsCls,
          Carousel: _bsCls,
          Tab:      _bsCls,
          Toast:    _bsCls,
          Offcanvas: _bsCls,
        };
      }
      // jQuery stub (prevents "$/.fn" errors from Bootstrap or legacy scripts)
      if (!window.jQuery && !window.$) {
        var jq = function () { return { on: noop, off: noop, ready: noop, modal: noop, tooltip: noop }; };
        jq.fn = {}; jq.ajax = noop; jq.extend = noop;
        window.jQuery = jq; window.$ = jq;
      }
    })();
  </script>`;

  // Insert immediately before the closing </head> tag.
  return html.replace(/<\/head>/i, `${script}\n</head>`);
}

/**
 * Converts a URL into a filesystem-safe filename.
 * e.g. "https://cmlabs.co" → "cmlabs.co.html"
 */
function sanitizeFilename(url: string): string {
  const { hostname } = new URL(url);
  // Replace any remaining unsafe characters with underscores.
  return hostname.replace(/[^a-z0-9.-]/gi, '_') + '.html';
}

/**
 * Formats a byte count into a human-readable string.
 * e.g. 1_572_864 → "1.50 MB"
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// =============================================================================
// WEB CRAWLER
// =============================================================================

class WebCrawler {
  private readonly config: CrawlerConfig;

  constructor(userConfig: Partial<CrawlerConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...userConfig };
  }

  // ---------------------------------------------------------------------------
  // Route interception — blocks image/font/media when includeAssets is false.
  // ---------------------------------------------------------------------------

  private async setupRouteInterception(page: Page): Promise<void> {
    if (this.config.includeAssets) {
      // All assets are allowed — no interception needed.
      return;
    }

    const blockedTypes = new Set(['image', 'font', 'media']);

    await page.route('**/*', (route) => {
      if (blockedTypes.has(route.request().resourceType())) {
        route.abort();
      } else {
        route.continue();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Core page crawl — one BrowserContext per URL for clean state isolation.
  // Returns the IssueResult[] collected during the crawl for use in the report.
  // ---------------------------------------------------------------------------

  private async crawlPage(
    browser: Browser,
    target: TargetConfig,
  ): Promise<IssueResult[]> {
    const { url, beforeCapture } = target;
    const startTime = Date.now();
    let context: BrowserContext | null = null;
    let page: Page | null = null;
    let issueResults: IssueResult[] = [];

    try {
      // Each URL gets its own context so cookies, localStorage, and auth state
      // cannot bleed between targets.
      context = await browser.newContext({
        userAgent: this.config.userAgent,
        // Ignore HTTPS errors to handle sites with self-signed certs.
        ignoreHTTPSErrors: true,
      });

      page = await context.newPage();

      // Set up asset blocking (if configured) before navigation begins.
      await this.setupRouteInterception(page);

      Logger.info(`Navigating → ${url}`);

      // waitUntil: 'networkidle' ensures SPAs / PWAs have fully rendered
      // their dynamic content before we capture the HTML.
      await page.goto(url, {
        waitUntil: 'networkidle',
        timeout: this.config.timeout,
      });

      // ── ISSUE HANDLER PIPELINE ──────────────────────────────────────────
      // Run all 9 universal handlers sequentially. Errors are swallowed
      // internally; the crawl is never aborted by a handler failure.
      issueResults = await defaultRegistry.runAll(page);

      // Log detected issues at warn level so they're visible in the terminal.
      const detected = issueResults.filter((r) => r.detected);
      if (detected.length > 0) {
        const names = detected.map((r) => `${r.handler}${r.dismissed ? '' : ' (undismissed)'}`);
        Logger.warn(`${url}  — issues detected: ${names.join(', ')}`);
      }

      // ── DOM CLEANUP ─────────────────────────────────────────────────────
      // After issue handlers have dismissed overlays via JS APIs, physically
      // remove their DOM nodes so they cannot re-initialize when the saved
      // HTML is opened locally (where the live JS runtime is absent).
      await page.evaluate(() => {
        const removeSelectors = [
          // SweetAlert2
          '.swal2-container', '.swal2-popup', '.swal2-overlay', '.swal2-backdrop',
          // Cookie / GDPR banners
          '#onetrust-banner-sdk', '#onetrust-pc-sdk', '#onetrust-consent-sdk',
          '#CybotCookiebanner', '[id*="cookie-consent"]', '[class*="consent-banner"]',
          // Chat widgets
          '#intercom-container', '.crisp-client', '#hubspot-messages-iframe-container',
          '#drift-widget-container', '[id*="drift-frame"]',
          // Generic overlays / modals that are NOT main page content
          '[class*="push-prompt"]', '[id*="push-overlay"]',
          '[class*="loading-overlay"]', '[class*="page-loader"]',
        ];
        removeSelectors.forEach((sel) => {
          document.querySelectorAll(sel).forEach((el) => el.remove());
        });
        // Remove overflow:hidden from <body>/<html> that overlays often inject.
        (document.body as HTMLElement).style.overflow = '';
        (document.documentElement as HTMLElement).style.overflow = '';
      });


      // Optional site-specific action defined in the target config.
      if (beforeCapture) {
        await beforeCapture(page);
      }

      // Let any dismiss animations finish before taking the snapshot.
      await page.waitForTimeout(400);

      // Capture the fully-rendered DOM.
      const rawHtml = await page.content();

      // Inject <base href="..."> so relative URLs resolve when viewed locally.
      // Strip popup library <script src> tags so deferred scripts cannot load
      // and overwrite our window.Swal / window.Intercom stubs.
      // Then inject the neutralizer script to prevent popup re-initialization.
      const finalHtml = injectNeutralizerScript(
        injectBaseTag(stripExternalPopupScripts(rawHtml), url),
      );

      // Write to results/<hostname>.html
      const filename = sanitizeFilename(url);
      const outputPath = path.join(this.config.outputDir, filename);
      await fs.promises.writeFile(outputPath, finalHtml, 'utf-8');

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
      const size = formatBytes(Buffer.byteLength(finalHtml, 'utf-8'));

      Logger.success(`${url}  →  ${filename}  [${size}]  (${elapsed}s)`);
    } finally {
      // Always clean up context to free browser resources.
      await page?.close();
      await context?.close();
    }

    return issueResults;
  }

  // ---------------------------------------------------------------------------
  // Retry wrapper — exponential backoff: 500ms, 1000ms, 2000ms ...
  // ---------------------------------------------------------------------------

  private async crawlPageWithRetry(
    browser: Browser,
    target: TargetConfig,
    attempt = 0,
  ): Promise<IssueResult[]> {
    try {
      return await this.crawlPage(browser, target);
    } catch (err) {
      const isLastAttempt = attempt >= this.config.maxRetries;

      if (isLastAttempt) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error(`Failed after ${attempt + 1} attempt(s): ${target.url}  —  ${message}`);
        // Re-throw so the concurrency pool can record the rejection.
        throw err;
      }

      const backoffMs = 500 * Math.pow(2, attempt);
      Logger.warn(
        `Attempt ${attempt + 1} failed for ${target.url}. Retrying in ${backoffMs}ms...`,
      );
      await sleep(backoffMs);
      return this.crawlPageWithRetry(browser, target, attempt + 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Concurrency-limited crawl pool using a manual semaphore.
  // Avoids adding a `p-limit` dependency while still demonstrating the pattern.
  // ---------------------------------------------------------------------------

  private async runWithConcurrency(
    browser: Browser,
    targets: TargetConfig[],
  ): Promise<Array<{ target: TargetConfig; result: PromiseSettledResult<IssueResult[]> }>> {
    let activeCount = 0;
    let index = 0;
    const settled: Array<{ target: TargetConfig; result: PromiseSettledResult<IssueResult[]> }> =
      new Array(targets.length);

    return new Promise((resolve) => {
      const tryNext = (): void => {
        while (activeCount < this.config.concurrency && index < targets.length) {
          const currentIndex = index++;
          const target = targets[currentIndex];

          activeCount++;

          this.crawlPageWithRetry(browser, target)
            .then((issues) => {
              settled[currentIndex] = {
                target,
                result: { status: 'fulfilled', value: issues },
              };
            })
            .catch((err: unknown) => {
              settled[currentIndex] = {
                target,
                result: {
                  status: 'rejected',
                  reason: err instanceof Error ? err.message : String(err),
                },
              };
            })
            .finally(() => {
              activeCount--;
              if (index < targets.length) {
                tryNext();
              } else if (activeCount === 0) {
                resolve(settled);
              }
            });
        }
      };

      tryNext();
    });
  }

  // ---------------------------------------------------------------------------
  // Public entry point.
  // ---------------------------------------------------------------------------

  public async crawl(): Promise<void> {
    // Ensure the output directory exists before any crawling begins.
    await fs.promises.mkdir(this.config.outputDir, { recursive: true });

    const targets = this.config.targets.map(normaliseTarget);
    const assetMode = this.config.includeAssets ? 'all assets' : 'no images/fonts/media';
    Logger.info(
      `Starting crawler  |  targets: ${targets.length}  |  concurrency: ${this.config.concurrency}  |  assets: ${assetMode}`,
    );

    let browser: Browser | null = null;

    try {
      browser = await chromium.launch({ headless: true });

      const settled = await this.runWithConcurrency(browser, targets);

      // ── CRAWL SUMMARY ──────────────────────────────────────────────────
      const succeeded = settled.filter((s) => s.result.status === 'fulfilled').length;
      const failed = settled.filter((s) => s.result.status === 'rejected').length;

      console.log('');
      console.log('─'.repeat(60));
      Logger.info(`Crawl complete  |  ✓ ${succeeded} succeeded  |  ✗ ${failed} failed`);
      console.log('─'.repeat(60));

      // ── POST-CRAWL VERIFICATION ────────────────────────────────────────
      // Build the list of successfully crawled files to verify.
      const verifyEntries = settled
        .filter((s) => s.result.status === 'fulfilled')
        .map((s) => ({
          url: s.target.url,
          filePath: path.join(this.config.outputDir, sanitizeFilename(s.target.url)),
          issues: (s.result as PromiseFulfilledResult<IssueResult[]>).value,
        }));

      if (verifyEntries.length > 0) {
        Logger.info('Running post-crawl verification…');
        const verificationResults = await ResultVerifier.verifyAll(browser, verifyEntries);
        printVerificationReport(verificationResults);
        await writeJsonReport(verificationResults, this.config.outputDir);
      }
    } finally {
      await browser?.close();
    }
  }
}

// =============================================================================
// ENTRY POINT
// =============================================================================

async function main(): Promise<void> {
  // ── CONFIGURE HERE ─────────────────────────────────────────────────────────
  // Pass a Partial<CrawlerConfig> to override any DEFAULT_CONFIG values.
  //
  // Key toggle:
  //   includeAssets: false  → blocks images, fonts, media  (faster, less bandwidth)
  //   includeAssets: true   → all resources load            (accurate visual snapshot)
  //
  // Example override:
  //   new WebCrawler({ includeAssets: true, concurrency: 2, maxRetries: 3 })
  // ───────────────────────────────────────────────────────────────────────────
  const crawler = new WebCrawler({
    // ── TOGGLE: change to `true` to load all assets ──
    includeAssets: false,
  });

  await crawler.crawl();
}

main().catch((err: unknown) => {
  Logger.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
