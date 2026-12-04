/**
 * Headless Chromium (through Playwright) for the X login flow. X's new web login (the `jf-input-*` form on
 * x.com) replaced the old onboarding API flow, so the login drives the real page, as a person would. The login
 * code only sees the small `LoginPage` surface below, so the tests swap the browser for a script
 * (`setBrowserLauncher`). `playwright-core` downloads no browser: the system Chrome/Chromium is used.
 *
 * The browser launches through `playwright-extra` with the stealth plugin, so headless Chromium does not leak
 * `navigator.webdriver`, empty `navigator.plugins`, a missing `chrome.runtime` or a headless WebGL vendor to
 * X's bot detection. The plugin's `user-agent-override` evasion is off: the login must keep the exact UA the
 * rest of the X traffic uses (`TWITTER_USER_AGENT` / the Chrome 139 default in twitter-login.ts), not the
 * plugin's own rotating one.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

import { chromium } from 'playwright-extra';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

import { badRequest, HttpError } from './errors';

const stealth = StealthPlugin();
stealth.enabledEvasions.delete('user-agent-override');
chromium.use(stealth);

export type BrowserOptions = { proxy?: string; userAgent?: string; profile?: string };
export type BrowserCookie = { name: string; value: string; domain: string };

/** Selectors per key: the first key whose selector shows a visible element wins. */
export type Targets = Record<string, string[]>;

export type LoginPage = {
    goto(url: string): Promise<void>;
    /** Moves the mouse to the first visible match, clicks it and types the value key by key at a human pace (each credential is typed once, never retried). */
    fill(selectors: string[], value: string): Promise<void>;
    /** Clicks the first visible match; false when none is there. */
    click(selectors: string[]): Promise<boolean>;
    press(key: 'Enter'): Promise<void>;
    /** Waits without doing anything, as a person pausing before typing. */
    pause(ms: number): Promise<void>;
    /** Polls until the URL matches (`'url'`) or one target is visible (its key); undefined on timeout. */
    waitForAny(targets: Targets, options: { url?: RegExp; timeoutMs: number }): Promise<string | undefined>;
    /** The visible text of the page's alerts (X shows "Wrong password!" and the like there), short. */
    alertText(): Promise<string>;
    /**
     * Seconds until X's rate limit lifts, when one of its requests was answered 429 during this page's life
     * (Cloudflare refuses the login API's CORS preflight then, so the page only says "Something went wrong").
     */
    rateLimited(): number | undefined;
    cookies(): Promise<BrowserCookie[]>;
    close(): Promise<void>;
};

export type BrowserLauncher = (options: BrowserOptions) => Promise<LoginPage>;

/** The browser's real UA with the headless marker removed, read once per process from a throwaway launch. */
let uaCache: string | undefined;
const headlessStrippedUa = async (launch: Parameters<typeof chromium.launch>[0]): Promise<string> => {
    if (uaCache) {
        return uaCache;
    }
    const probe = await chromium.launch(launch);
    try {
        const context = await probe.newContext();
        uaCache = (await (await context.newPage()).evaluate(() => navigator.userAgent)).replace('HeadlessChrome/', 'Chrome/');
    } finally {
        await probe.close().catch(() => undefined);
    }
    return uaCache;
};

/** One directory per login profile (the account identifier), under TWITTER_LOGIN_PROFILE_DIR. */
const profileDir = (profile: string): string => {
    const base = process.env.TWITTER_LOGIN_PROFILE_DIR || `${homedir()}/.local/share/socialgate/twitter-login`;
    const safe = profile.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64) || 'default';
    const dir = `${base}/${safe}`;
    mkdirSync(dir, { recursive: true });
    return dir;
};

const candidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'];

const executable = (): string | undefined => process.env.CHROME_BIN || candidates.find((path) => existsSync(path));

/**
 * Playwright's proxy setting. Chromium cannot authenticate to a SOCKS proxy: such a proxy is refused (400)
 * rather than silently bypassed. socks5h becomes socks5 (Chromium resolves names through a SOCKS proxy anyway).
 */
export const proxySettings = (proxy: string | undefined): { server: string; username?: string; password?: string } | undefined => {
    if (!proxy) {
        return undefined;
    }
    const url = new URL(proxy);
    const scheme = url.protocol === 'socks5h:' ? 'socks5' : url.protocol.slice(0, -1);
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (scheme.startsWith('socks') && (username || password)) {
        throw badRequest('PROXY_URI: the browser login cannot authenticate to a SOCKS proxy, use an http proxy or one without credentials.');
    }
    return username || password ? { server: `${scheme}://${url.host}`, username, password } : { server: `${scheme}://${url.host}` };
};

/**
 * The first selector with a visible element, as a locator (no waiting: the caller polls). X keeps the whole
 * login form in the DOM from the start: the password input sits there `inert` until its step, and
 * isVisible() does not know about inert (it counts the field as visible), so inert/disabled elements are
 * not ready: clicking them times out.
 */
const firstVisible = async (page: Page, selectors: string[]) => {
    for (const selector of selectors) {
        const locator = page.locator(selector).first();
        try {
            if (await locator.isVisible() && !(await locator.evaluate((el) => (el as HTMLElement).inert || (el as HTMLButtonElement).disabled))) {
                return locator;
            }
        } catch {
            // a selector the page cannot evaluate right now (navigation in progress): not visible
        }
    }
    return undefined;
};

/** A whole number in [min, max]. */
const between = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min + 1));

/** The mouse position this page last moved to (a page starts with the pointer at its top-left corner). */
const pointers = new WeakMap<Page, { x: number; y: number }>();

/**
 * Moves the mouse onto the element in several small steps, to a random point inside it rather than its exact
 * centre, as a hand would. X's Castle fingerprint records pointer movement: a click with no mouse event before
 * it (what Playwright's click() sends) is a strong automation signal.
 */
const moveTo = async (page: Page, locator: Locator): Promise<void> => {
    const box = await locator.boundingBox().catch(() => null);
    if (!box) {
        return;
    }
    const x = box.x + box.width * (0.25 + Math.random() * 0.5);
    const y = box.y + box.height * (0.3 + Math.random() * 0.4);
    const from = pointers.get(page) ?? { x: between(40, 400), y: between(40, 300) };
    if (!pointers.has(page)) {
        await page.mouse.move(from.x, from.y);
    }
    await page.mouse.move(x, y, { steps: between(12, 28) });
    pointers.set(page, { x, y });
    await page.waitForTimeout(between(80, 260));
};

/** Types one character at a time with an uneven rhythm (80–180 ms, with an occasional longer hesitation). */
const typeLikeAPerson = async (page: Page, value: string): Promise<void> => {
    for (const char of value) {
        await page.keyboard.type(char);
        await page.waitForTimeout(Math.random() < 0.08 ? between(250, 600) : between(80, 180));
    }
};

/**
 * Watches the page's traffic for a 429 from X. A refused CORS preflight never reaches Playwright's response
 * events, so the DevTools Network domain is read instead (it only observes; the page cannot see it).
 */
const watchRateLimit = async (context: BrowserContext, page: Page): Promise<() => number | undefined> => {
    let until: number | undefined;
    try {
        const cdp = await context.newCDPSession(page);
        const urls = new Map<string, string>();
        cdp.on('Network.requestWillBeSent', (event) => {
            urls.set(event.requestId, event.request.url);
        });
        cdp.on('Network.responseReceivedExtraInfo', (event) => {
            const url = urls.get(event.requestId) ?? '';
            if (event.statusCode === 429 && /^https:\/\/([a-z0-9-]+\.)*(x|twitter)\.com\//.test(url)) {
                const header = Object.entries(event.headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
                const seconds = Number(header);
                until = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 900) * 1000;
            }
        });
        await cdp.send('Network.enable');
    } catch {
        // no DevTools session (e.g. a browser that does not offer one): rate limits are then reported as a stuck step
    }
    return () => (until !== undefined && until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : undefined);
};

const wrap = (context: BrowserContext, page: Page, close: () => Promise<void>, rateLimited: () => number | undefined): LoginPage => ({
    async goto(url) {
        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        } catch (error) {
            // e.g. net::ERR_HTTP_RESPONSE_CODE_FAILURE: X answered the page itself with an error status
            const reason = (error as Error).message.split('\n')[0]!.replace(/^page\.goto: /, '').slice(0, 200);
            throw new HttpError(502, `X refused to load its login page (${reason}).`);
        }
    },
    async fill(selectors, value) {
        const locator = await firstVisible(page, selectors);
        if (!locator) {
            throw new HttpError(503, 'The X login form changed: an expected field is missing.');
        }
        await moveTo(page, locator);
        await locator.click();
        await page.waitForTimeout(between(150, 400));
        await typeLikeAPerson(page, value);
    },
    async click(selectors) {
        const locator = await firstVisible(page, selectors);
        if (!locator) {
            return false;
        }
        try {
            // A button that stays disabled is not clicked: the caller falls back to Enter
            await moveTo(page, locator);
            await locator.click({ timeout: 10_000 });
        } catch {
            return false;
        }
        return true;
    },
    async press(key) {
        // A short look over what was typed before submitting it
        await page.waitForTimeout(between(300, 900));
        await page.keyboard.press(key);
    },
    async pause(ms) {
        await page.waitForTimeout(ms);
    },
    async waitForAny(targets, { url, timeoutMs }) {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
            if (url?.test(page.url())) {
                return 'url';
            }
            for (const [key, selectors] of Object.entries(targets)) {
                if (await firstVisible(page, selectors)) {
                    return key;
                }
            }
            await page.waitForTimeout(250);
        }
        return undefined;
    },
    async alertText() {
        try {
            // X's new form shows its errors (e.g. "Something went wrong. Please try again.") next to a warning
            // icon, without role="alert"
            const texts = await page.locator('[role="alert"], div:has(> span > svg[data-icon="icon-warning"])').allInnerTexts();
            return texts
                .map((text) => text.trim())
                .filter((text, index, all) => text && all.indexOf(text) === index)
                .join(' / ')
                .slice(0, 200);
        } catch {
            return '';
        }
    },
    rateLimited,
    async cookies() {
        return (await context.cookies()).map(({ name, value, domain }) => ({ name, value, domain }));
    },
    async close() {
        await close().catch(() => undefined);
    },
});

export const launchChromium: BrowserLauncher = async ({ proxy, userAgent, profile }) => {
    const proxyConfig = proxySettings(proxy);
    const path = executable();
    if (!path) {
        throw new HttpError(502, 'Chromium is not available: install it or set CHROME_BIN.');
    }
    // CHROME_HEADLESS=0 shows the window, to watch the login while debugging (needs a display)
    const headless = process.env.CHROME_HEADLESS !== '0';
    const launch = {
        executablePath: path,
        headless,
        slowMo: headless ? 0 : 50,
        chromiumSandbox: process.env.CHROME_NO_SANDBOX !== '1',
        args: ['--disable-dev-shm-usage', '--lang=en-US'],
        proxy: proxyConfig,
        timeout: 30_000,
    };
    try {
        // Without an explicit UA the browser's own is used with one fix: headless Chrome puts "HeadlessChrome"
        // in it, which X answers with 403. Only that token is changed, so UA, client hints (Sec-CH-UA) and
        // platform keep agreeing — a full UA override would leave the client hints claiming a different version.
        const ua = userAgent ?? (await headlessStrippedUa(launch));
        if (profile) {
            // A persistent profile keeps the guest token and the Castle device identity between logins: X
            // limits logins from devices it has never seen, and a fresh context is a new device every time.
            const context = await chromium.launchPersistentContext(profileDir(profile), {
                ...launch,
                viewport: { width: 836, height: 905 },
                locale: 'en-US',
                userAgent: ua,
            });
            try {
                context.setDefaultTimeout(30_000);
                const page = context.pages()[0] ?? (await context.newPage());
                return wrap(context, page, () => context.close(), await watchRateLimit(context, page));
            } catch (error) {
                await context.close().catch(() => undefined);
                throw new HttpError(502, `Chromium could not open a page: ${(error as Error).message.slice(0, 200)}`);
            }
        }
        const browser = await chromium.launch(launch);
        try {
            // Without a profile a fresh context is used: no cookie of an earlier login leaks into this one
            const context = await browser.newContext({ viewport: { width: 836, height: 905 }, locale: 'en-US', userAgent: ua });
            context.setDefaultTimeout(30_000);
            const page = await context.newPage();
            return wrap(context, page, () => browser.close(), await watchRateLimit(context, page));
        } catch (error) {
            await browser.close().catch(() => undefined);
            throw new HttpError(502, `Chromium could not open a page: ${(error as Error).message.slice(0, 200)}`);
        }
    } catch (error) {
        throw new HttpError(502, `Chromium could not start (${path}): ${(error as Error).message.slice(0, 200)}`);
    }
};

let launcher: BrowserLauncher = launchChromium;

/** Test hook: replace the browser (the login is otherwise a real browser session against x.com). */
export const setBrowserLauncher = (next: BrowserLauncher): void => {
    launcher = next;
};

export const launchLoginPage = (options: BrowserOptions): Promise<LoginPage> => launcher(options);
