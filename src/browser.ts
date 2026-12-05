/**
 * The real Chrome browser (driven through Playwright) for every feature of the gateway that needs one: today the X
 * password login, later others. Every browser use goes through `launchPage`, so they all share the same rules:
 *
 * - Real Google Chrome (`channel: 'chrome'`), else a system Chromium (`CHROME_BIN` names one explicitly). X blocks
 *   Playwright's own "test" Chromium and headless Chrome more readily than the browser people use.
 * - Headed whenever a display is there (`DISPLAY`/`WAYLAND_DISPLAY`; the Docker image runs under Xvfb), because
 *   x.com answers headless Chrome with 403. `BROWSER_HEADED=1`/`0` forces it.
 * - A throwaway profile per launch: a fresh folder (under `BROWSER_PROFILE_DIR`, else the system temp dir) that is
 *   deleted when the page closes. Nothing carries over between calls, so no session has to be reset.
 * - A pool: at most `BROWSER_POOL` browsers (default 2) run at once, across every feature. A launch beyond that
 *   waits for a free slot, up to `BROWSER_POOL_WAIT` seconds (default 120), then fails with 429.
 *
 * Callers only see the small `BrowserPage` surface below, so the tests swap the browser for a script
 * (`setBrowserLauncher`). Nothing in here knows about a particular platform.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright-core';
import type { BrowserContext, LaunchOptions, Page } from 'playwright-core';

import { badRequest, HttpError } from './errors';

export type BrowserOptions = { proxy?: string };
export type BrowserCookie = { name: string; value: string; domain: string };

/** Selectors per key: the first key whose selector shows a visible element wins. */
export type Targets = Record<string, string[]>;

/** One network event of the page (no body): a response (`status`, `headers`) or a failed request (`errorText`). */
export type NetworkEvent = {
    url: string;
    method: string;
    resourceType: string;
    status?: number;
    headers?: Record<string, string>;
    errorText?: string;
};

export type BrowserPage = {
    /** Loads the page and lets its scripts settle; 502 when it cannot be loaded. */
    goto(url: string): Promise<void>;
    /** Clicks the first visible match and types the value key by key at a human pace (typed once, never retried). */
    fill(selectors: string[], value: string): Promise<void>;
    /** Clicks the first visible match; false when none is there. */
    click(selectors: string[]): Promise<boolean>;
    press(key: 'Enter'): Promise<void>;
    /**
     * Submits the step just typed: clicks the first visible, enabled button among `buttons` (the cursor travels
     * there), else presses Enter in the field.
     */
    submit(buttons: string[]): Promise<void>;
    /** Waits without doing anything, as a person pausing before typing. */
    pause(ms: number): Promise<void>;
    /** Moves the cursor around the page for about `ms` (and scrolls a little now and then), as a person reading it. */
    wander(ms: number): Promise<void>;
    /** Polls until the URL matches (`'url'`) or one target is visible (its key); undefined on timeout. */
    waitForAny(targets: Targets, options: { url?: RegExp; timeoutMs: number }): Promise<string | undefined>;
    /** The visible text of the elements `selector` matches, deduplicated and short (at most 200 characters). */
    text(selector: string): Promise<string>;
    /** Called for every response the page receives. */
    onResponse(listener: (event: NetworkEvent) => void): void;
    /** Called for every request of the page that fails without a response. */
    onRequestFailed(listener: (event: NetworkEvent) => void): void;
    cookies(): Promise<BrowserCookie[]>;
    /** Closes the browser, deletes its throwaway profile and frees its pool slot. */
    close(): Promise<void>;
};

export type BrowserLauncher = (options: BrowserOptions) => Promise<BrowserPage>;

/**
 * Playwright's proxy setting. Chrome cannot authenticate to a SOCKS proxy: such a proxy is refused (400) rather
 * than silently bypassed. socks5h becomes socks5 (Chrome resolves names through a SOCKS5 proxy anyway).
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
        throw badRequest('PROXY_URI: the browser cannot authenticate to a SOCKS proxy, use an http proxy or one without credentials.');
    }
    return username || password ? { server: `${scheme}://${url.host}`, username, password } : { server: `${scheme}://${url.host}` };
};

// ---------------------------------------------------------------------------------------------------------------
// Throwaway profiles
// ---------------------------------------------------------------------------------------------------------------

const profilePrefix = 'socialgate-chrome-';
const staleProfileMs = 60 * 60_000;
let swept = false;

/** Deletes the profiles a crashed earlier process left behind (older than an hour). */
export const sweepProfiles = (root: string, now = Date.now()): void => {
    let entries: string[];
    try {
        entries = readdirSync(root);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.startsWith(profilePrefix)) {
            continue;
        }
        const dir = join(root, entry);
        try {
            if (now - statSync(dir).mtimeMs > staleProfileMs) {
                rmSync(dir, { recursive: true, force: true });
            }
        } catch {
            // gone already or not ours to delete
        }
    }
};

/** A new, empty profile folder for one launch. */
export const createProfile = (root = process.env.BROWSER_PROFILE_DIR || tmpdir()): string => {
    mkdirSync(root, { recursive: true });
    if (!swept) {
        swept = true;
        sweepProfiles(root);
    }
    return mkdtempSync(join(root, profilePrefix));
};

export const removeProfile = (dir: string): void => {
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // best effort: a later process sweeps it
    }
};

// ---------------------------------------------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------------------------------------------

/**
 * The first selector with a visible element, as a locator (no waiting: the caller polls). Pages such as X's login
 * keep a whole form in the DOM from the start, later fields `inert` until their step; isVisible() does not know
 * about inert (it counts the field as visible), so inert/disabled elements are not ready: clicking them times out.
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

/** Types one character at a time with an uneven rhythm (110–260 ms, with an occasional longer hesitation). */
const typeLikeAPerson = async (page: Page, value: string): Promise<void> => {
    for (const char of value) {
        // delay = how long the key is held down, uneven as well
        await page.keyboard.type(char, { delay: between(30, 90) });
        await page.waitForTimeout(Math.random() < 0.1 ? between(350, 900) : between(110, 260));
    }
};

/** The page's inner size (a headed window without a fixed viewport has none in Playwright's view). */
const pageSize = async (page: Page) =>
    page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })).catch(() => ({ width: 1280, height: 720 })));

/** Moves the cursor in small steps to a point, so the page sees a path instead of a jump. */
const moveTo = async (page: Page, x: number, y: number): Promise<void> => {
    await page.mouse.move(x, y, { steps: between(8, 25) });
};

/** Cursor moves and small scrolls for about `ms`: login pages score the session on such signals. */
const wanderOn = async (page: Page, ms: number): Promise<void> => {
    const size = await pageSize(page);
    const until = Date.now() + ms;
    while (Date.now() < until) {
        try {
            await moveTo(page, between(40, Math.max(41, size.width - 40)), between(40, Math.max(41, size.height - 40)));
            if (Math.random() < 0.2) {
                await page.mouse.wheel(0, between(-120, 120));
            }
        } catch {
            return; // the page navigated or closed: nothing to wander over
        }
        await page.waitForTimeout(between(300, 1_200));
    }
};

/** Brings the cursor over an element along a path before it is clicked. */
const approach = async (page: Page, locator: Awaited<ReturnType<typeof firstVisible>>): Promise<void> => {
    const box = await locator?.boundingBox().catch(() => null);
    if (box) {
        await moveTo(page, box.x + box.width * (0.3 + Math.random() * 0.4), box.y + box.height * (0.3 + Math.random() * 0.4)).catch(() => undefined);
    }
};

const wrap = (context: BrowserContext, page: Page, close: () => Promise<void>): BrowserPage => ({
    async goto(url) {
        try {
            await page.goto(url, { waitUntil: 'load', timeout: 45_000 });
        } catch (error) {
            // e.g. net::ERR_CONNECTION_RESET or an error status: the site (or the proxy) refused the page itself
            const reason = (error as Error).message.split('\n')[0]!.replace(/^page\.goto: /, '').slice(0, 200);
            throw new HttpError(502, `${new URL(url).host} refused to load the page (${reason}).`);
        }
        // Scripts (bot scoring among them) keep loading after the load event: let them settle
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
    },
    async fill(selectors, value) {
        const locator = await firstVisible(page, selectors);
        if (!locator) {
            throw new HttpError(503, 'The page changed: an expected field is missing.');
        }
        await approach(page, locator);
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
            await approach(page, locator);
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
    async submit(buttons) {
        // A short look over what was typed before submitting it
        await page.waitForTimeout(between(400, 1_100));
        const button = await firstVisible(page, buttons);
        if (button) {
            try {
                await approach(page, button);
                await button.click({ timeout: 10_000 });
                return;
            } catch {
                // not clickable after all: Enter below
            }
        }
        await page.keyboard.press('Enter');
    },
    async pause(ms) {
        await page.waitForTimeout(ms);
    },
    async wander(ms) {
        await wanderOn(page, ms);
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
            // Not too often: each check is a round trip into the page
            await page.waitForTimeout(between(500, 800));
        }
        return undefined;
    },
    async text(selector) {
        try {
            const texts = await page.locator(selector).allInnerTexts();
            return texts
                .map((text) => text.trim())
                .filter((text, index, all) => text && all.indexOf(text) === index)
                .join(' / ')
                .slice(0, 200);
        } catch {
            return '';
        }
    },
    onResponse(listener) {
        page.on('response', (response) => {
            const request = response.request();
            listener({ url: response.url(), method: request.method(), resourceType: request.resourceType(), status: response.status(), headers: response.headers() });
        });
    },
    onRequestFailed(listener) {
        page.on('requestfailed', (request) => {
            listener({ url: request.url(), method: request.method(), resourceType: request.resourceType(), errorText: request.failure()?.errorText });
        });
    },
    async cookies() {
        return (await context.cookies()).map(({ name, value, domain }) => ({ name, value, domain }));
    },
    async close() {
        await close().catch(() => undefined);
    },
});

// ---------------------------------------------------------------------------------------------------------------
// Chrome
// ---------------------------------------------------------------------------------------------------------------

/** Headed when a display is there (x.com refuses headless Chrome with 403); BROWSER_HEADED=1/0 forces it. */
const isHeaded = (): boolean =>
    process.env.BROWSER_HEADED ? process.env.BROWSER_HEADED === '1' : Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

/** The system Chromium builds tried when Google Chrome is not installed. */
const systemChromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];

/** The browsers to try, in order: CHROME_BIN alone when set, else Google Chrome, then a system Chromium. */
const candidates = (): { label: string; options: LaunchOptions }[] => {
    if (process.env.CHROME_BIN) {
        return [{ label: `CHROME_BIN (${process.env.CHROME_BIN})`, options: { executablePath: process.env.CHROME_BIN } }];
    }
    return [
        { label: 'Google Chrome', options: { channel: 'chrome' } },
        ...systemChromium.filter((path) => existsSync(path)).map((path) => ({ label: `Chromium (${path})`, options: { executablePath: path } })),
    ];
};

export const launchChrome: BrowserLauncher = async ({ proxy }) => {
    const proxyConfig = proxySettings(proxy);
    const headed = isHeaded();
    const dir = createProfile();
    let context: BrowserContext | undefined;
    let label = '';
    let lastError: unknown;
    for (const candidate of candidates()) {
        try {
            context = await chromium.launchPersistentContext(dir, {
                ...candidate.options,
                headless: !headed,
                // The real window size, as a person's browser has
                viewport: null,
                // Login steps match the sites' English labels
                locale: 'en-US',
                proxy: proxyConfig,
                // A container has no user namespaces for Chrome's sandbox (the Docker image sets CHROME_NO_SANDBOX=1)
                chromiumSandbox: process.env.CHROME_NO_SANDBOX !== '1',
                timeout: 30_000,
                args: [
                    '--disable-blink-features=AutomationControlled',
                    '--disable-gpu',
                    // Chrome in Docker crashes easily without a large /dev/shm
                    '--disable-dev-shm-usage',
                    '--window-size=1280,900',
                ],
            });
            label = candidate.label;
            break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!context) {
        removeProfile(dir);
        const reason = lastError ? `: ${(lastError as Error).message.split('\n')[0]!.slice(0, 200)}` : '';
        throw new HttpError(502, `Chrome could not start (install Google Chrome or Chromium, or name one with CHROME_BIN)${reason}`);
    }
    console.log(`[browser] ${label}, ${headed ? 'headed' : 'headless (x.com may refuse it with 403)'}`);
    const closeAll = async () => {
        await context.close().catch(() => undefined);
        removeProfile(dir);
    };
    try {
        context.setDefaultTimeout(30_000);
        const page = context.pages()[0] ?? (await context.newPage());
        return wrap(context, page, closeAll);
    } catch (error) {
        await closeAll();
        throw new HttpError(502, `Chrome could not open a page: ${(error as Error).message.slice(0, 200)}`);
    }
};

// ---------------------------------------------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------------------------------------------

const poolSize = (): number => {
    const size = Number(process.env.BROWSER_POOL);
    return Number.isInteger(size) && size > 0 ? size : 2;
};

const poolWaitMs = (): number => {
    const seconds = Number(process.env.BROWSER_POOL_WAIT);
    return (process.env.BROWSER_POOL_WAIT && Number.isFinite(seconds) && seconds >= 0 ? seconds : 120) * 1000;
};

let active = 0;
/** Launches waiting for a slot, first come first served. */
const waiting: (() => void)[] = [];

/** A release that frees the slot once only: the next waiter takes it over, else it becomes free. */
const releaser = (): (() => void) => {
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        const next = waiting.shift();
        if (next) {
            next(); // the slot passes to the next waiter as it is
        } else {
            active--;
        }
    };
};

/** Takes a pool slot, waiting up to BROWSER_POOL_WAIT seconds for one. */
const acquire = async (): Promise<() => void> => {
    if (active < poolSize() && waiting.length === 0) {
        active++;
        return releaser();
    }
    await new Promise<void>((resolve, reject) => {
        const take = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            const index = waiting.indexOf(take);
            if (index >= 0) {
                waiting.splice(index, 1);
            }
            reject(new HttpError(429, 'All browsers are busy, try again later.'));
        }, poolWaitMs());
        waiting.push(take);
    });
    return releaser();
};

/** Test hook: the pool is module state. */
export const resetBrowserPool = (): void => {
    active = 0;
    waiting.length = 0;
};

let launcher: BrowserLauncher = launchChrome;

/** Test hook: replace the browser (a launch is otherwise a real Chrome session). */
export const setBrowserLauncher = (next: BrowserLauncher): void => {
    launcher = next;
};

/** Opens a browser page through the pool: the page's close() frees the slot (a failed launch frees it at once). */
export const launchPage = async (options: BrowserOptions): Promise<BrowserPage> => {
    const release = await acquire();
    let page: BrowserPage;
    try {
        page = await launcher(options);
    } catch (error) {
        release();
        throw error;
    }
    return {
        ...page,
        async close() {
            try {
                await page.close();
            } finally {
                release();
            }
        },
    };
};
