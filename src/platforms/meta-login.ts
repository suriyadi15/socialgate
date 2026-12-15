// Password login (with TOTP) for Instagram, Facebook and Threads through their web login pages, driven in the real
// CloakBrowser of ../browser.ts (a fresh throwaway profile per login). The three Meta pages behave alike: username and
// password on one form, then either the session cookie, the authenticator code, or a check that only a person can
// pass (CAPTCHA, approval on another device, checkpoint). Such a check is reported (503), never worked around.
// Every credential is typed at most once and nothing is retried, so a call can never lock the account out.
import { launchPage } from '../browser';
import type { BrowserPage } from '../browser';
import { getEnv, getRequestEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { totpNow } from '../totp';

type Platform = 'instagram' | 'facebook' | 'threads';

type Site = {
    label: string;
    prefix: 'INSTAGRAM' | 'FACEBOOK' | 'THREADS';
    loginUrl: string;
    domain: string;
    /** The cookie that only a signed-in session has, and the one holding the account id. */
    sessionCookie: string;
    idCookie: string;
};

export const sites: Record<Platform, Site> = {
    instagram: { label: 'Instagram', prefix: 'INSTAGRAM', loginUrl: 'https://www.instagram.com/accounts/login/', domain: 'instagram.com', sessionCookie: 'sessionid', idCookie: 'ds_user_id' },
    facebook: { label: 'Facebook', prefix: 'FACEBOOK', loginUrl: 'https://www.facebook.com/login/', domain: 'facebook.com', sessionCookie: 'xs', idCookie: 'c_user' },
    threads: { label: 'Threads', prefix: 'THREADS', loginUrl: 'https://www.threads.com/login/', domain: 'threads.com', sessionCookie: 'sessionid', idCookie: 'ds_user_id' },
};

export const selectors = {
    // Instagram and Facebook name the fields email/pass; Threads only marks them with autocomplete
    username: ['input[name="email"]', 'input[autocomplete^="username"]', 'input[name="username"]'],
    password: ['input[name="pass"]', 'input[autocomplete="current-password"]', 'input[type="password"]'],
    code: ['input[autocomplete="one-time-code"]', 'internal:role=textbox[name=/^(code|kode)$/i]', 'input[inputmode="numeric"]'],
};
const loginButtons = ['internal:role=button[name=/^(log ?in|masuk)$/i]'];
// Its own list: on Threads the 2FA dialog lies over the login form, whose "Log in" button stays visible
const codeButtons = ['internal:role=button[name=/^(submit|continue|confirm|kirim|lanjutkan)$/i]'];
// Seen on the pages: Facebook's Arkose puzzle, Threads' "Log in on another device to continue"
const captcha = ['text=/Arkose Labs|verify you.re a human/i'];
const approval = ['text=/Log in on another device|approve (this|the) log ?in|Check your notifications on another device/i'];
const authenticator = ['text=/authentication app|aplikasi autentikasi/i'];
// Only the error texts: the pages also use role="alert" for notices such as the terms of use
const errorSelector = 'text=/incorrect|isn.t right|wasn.t right|doesn.t match|wait a few minutes|try again later/i';

const codePath = /two_step_verification|two_factor/;
const blockedPath = /\/(checkpoint|challenge|auth_platform)\/|\/accounts\/(suspended|disabled)/;

const stepMs = 30_000;
const pollMs = 1_000;

type Credentials = { username: string; password: string; totpSecret: string | undefined };

const sessionJar = async (page: BrowserPage, site: Site): Promise<Record<string, string>> => {
    const jar: Record<string, string> = {};
    for (const { name, value, domain } of await page.cookies()) {
        const host = domain.replace(/^\./, '');
        if ((host === site.domain || host.endsWith(`.${site.domain}`)) && value !== '') {
            jar[name] = value;
        }
    }
    return jar;
};

/** What the page shows after a submit; `timeout` when none of it appeared in time. */
type Outcome = 'done' | 'code' | 'captcha' | 'approval' | 'blocked' | 'error' | 'timeout';

const nextOutcome = async (page: BrowserPage, site: Site, askCode: boolean): Promise<Outcome> => {
    for (let waited = 0; waited < stepMs; waited += pollMs) {
        // The checks come before the cookie: a checkpoint page can already hold one
        const seen = await page.waitForAny({ captcha, approval }, { timeoutMs: pollMs });
        if (seen === 'captcha' || seen === 'approval') {
            return seen;
        }
        const path = new URL(page.url()).pathname;
        if (blockedPath.test(path)) {
            // The approval text can render after the URL changed: one more look before calling it a checkpoint
            const late = await page.waitForAny({ captcha, approval }, { timeoutMs: 5_000 });
            return late === 'captcha' || late === 'approval' ? late : 'blocked';
        }
        const jar = await sessionJar(page, site);
        if (jar[site.sessionCookie] && jar[site.idCookie]) {
            return 'done';
        }
        // Instagram moves to a 2FA address, Threads shows a dialog on /login/. An emailed or texted code has a
        // similar field, so one of the two signs of the 2FA step is needed
        if (askCode && (await page.waitForAny({ code: selectors.code }, { timeoutMs: pollMs })) === 'code') {
            if (codePath.test(path) || (await page.waitForAny({ authenticator }, { timeoutMs: pollMs })) === 'authenticator') {
                return 'code';
            }
        }
        if (await page.text(errorSelector)) {
            return 'error';
        }
    }
    return 'timeout';
};

/**
 * Where the page stood when nothing recognisable appeared: the path (never the query) and the headline it shows.
 * Written into the error and the log so a login that stalls on an unknown screen can be read without a screenshot.
 */
export const describePage = async (page: BrowserPage): Promise<string> => {
    let path = '?';
    try {
        path = new URL(page.url()).pathname;
    } catch {
        // keep '?'
    }
    const heading = await page.text('h1, h2, [role="heading"]').catch(() => '');
    return heading ? `page ${path}, shows "${heading}"` : `page ${path}`;
};

const failure = async (page: BrowserPage, site: Site, outcome: Outcome, where: string): Promise<HttpError> => {
    if (outcome === 'captcha') {
        return needsCredential(`${site.label} asks to solve a CAPTCHA ${where}. The gateway does not solve it: log in by hand from this IP and send ${site.prefix}_COOKIE.`);
    }
    if (outcome === 'approval') {
        return needsCredential(`${site.label} wants the login approved on a device already signed in ${where}. Approve it there, or send ${site.prefix}_COOKIE.`);
    }
    if (outcome === 'blocked') {
        return needsCredential(`${site.label} stopped the login at a checkpoint ${where} (${new URL(page.url()).pathname}). Open the account in a browser to clear it.`);
    }
    const message = await page.text(errorSelector);
    if (/wait a few minutes|try again later/i.test(message)) {
        return new HttpError(429, `${site.label} limited the login ${where}: ${message}`);
    }
    if (message) {
        return needsCredential(`${site.label} did not continue ${where}: ${message}`);
    }
    const seen = await describePage(page);
    console.warn(`[meta-login] ${site.label} stalled ${where} on an unknown screen: ${seen}`);
    return needsCredential(`${site.label} did not continue ${where}: wrong credential, or a challenge this login does not support (${seen})`);
};

/** Runs the login steps on a fresh page; resolves with the cookie jar of the signed-in session. */
const runFlow = async (page: BrowserPage, site: Site, { username, password, totpSecret }: Credentials): Promise<Record<string, string>> => {
    await page.goto(site.loginUrl);
    if ((await page.waitForAny({ username: selectors.username }, { timeoutMs: stepMs })) !== 'username') {
        throw new HttpError(502, `${site.label} did not show its login form (the proxy IP may be blocked).`);
    }
    await page.wander(1_500 + Math.floor(Math.random() * 1_500));
    await page.fill(selectors.username, username);
    await page.fill(selectors.password, password);
    await page.submit(loginButtons);

    let outcome = await nextOutcome(page, site, true);
    if (outcome === 'code') {
        if ((await page.waitForAny({ authenticator }, { timeoutMs: 2_000 })) !== 'authenticator') {
            throw needsCredential(`${site.label} asks for a 2FA code that is not from an authenticator app, which is not supported.`);
        }
        if (!totpSecret) {
            throw needsCredential(`${site.label} asks for the 2FA code, but ${site.prefix}_TOTP_SECRET is not set.`);
        }
        await page.wander(1_000 + Math.floor(Math.random() * 1_000));
        // Computed at the moment of typing: a code computed earlier can be stale
        await page.fill(selectors.code, totpNow(totpSecret));
        await page.submit(codeButtons);
        outcome = await nextOutcome(page, site, false);
        if (outcome !== 'done') {
            throw await failure(page, site, outcome, 'after the 2FA code');
        }
    } else if (outcome !== 'done') {
        throw await failure(page, site, outcome, 'after the password');
    }
    return sessionJar(page, site);
};

// One login per account at a time and one attempt per account per COOLDOWN_MS, so a caller cannot lock it out
const COOLDOWN_MS = 60_000;
const running = new Set<string>();
const lastAttempt = new Map<string, number>();

/** Test hook: the guards are module state. */
export const resetMetaLoginGuards = (): void => {
    running.clear();
    lastAttempt.clear();
};

/**
 * Logs in with `<PLATFORM>_USERNAME`, `<PLATFORM>_PASSWORD` and, for a 2FA account, `<PLATFORM>_TOTP_SECRET`, and
 * returns the fresh jar as `<PLATFORM>_COOKIE` in X-Gate-Session. 400 = bad input, 429 = too soon / already running /
 * every browser busy / limited, 503 = refused or a check only a person can pass, 502 = site or browser unreachable.
 */
export const loginMeta = async (platform: Platform): Promise<{ account: { id: string; username: string } }> => {
    const site = sites[platform];
    const passwordName = `${site.prefix}_PASSWORD` as const;
    // One source only (the request when it brought the password): never one account's 2FA secret for another
    const cred = (name: `${Site['prefix']}_${'USERNAME' | 'PASSWORD' | 'TOTP_SECRET'}`): string | undefined =>
        getRequestEnv(passwordName) ? getRequestEnv(name) : process.env[name] || undefined;

    const username = cred(`${site.prefix}_USERNAME`);
    const password = cred(passwordName);
    const totpSecret = cred(`${site.prefix}_TOTP_SECRET`);
    if (!password || !username) {
        throw badRequest(`Login needs ${site.prefix}_USERNAME and ${site.prefix}_PASSWORD in X-Gate-Config.`);
    }
    if (totpSecret) {
        try {
            totpNow(totpSecret);
        } catch (error) {
            throw badRequest(`${site.prefix}_TOTP_SECRET is not valid base32: ${(error as Error).message}`);
        }
    }
    const key = `${platform}:${username.toLowerCase()}`;
    if (running.has(key)) {
        throw new HttpError(429, 'A login for this account is already running.');
    }
    if ((lastAttempt.get(key) ?? 0) > Date.now() - COOLDOWN_MS) {
        throw new HttpError(429, `A login for this account was tried less than ${COOLDOWN_MS / 1000}s ago.`);
    }
    running.add(key);
    let page: BrowserPage | undefined;
    try {
        page = await launchPage({ proxy: getEnv('PROXY_URI') });
        lastAttempt.set(key, Date.now());
        const jar = await runFlow(page, site, { username, password, totpSecret });
        recordSession({ [`${site.prefix}_COOKIE`]: Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ') });
        return { account: { id: jar[site.idCookie]!, username } };
    } finally {
        await page?.close();
        running.delete(key);
    }
};
