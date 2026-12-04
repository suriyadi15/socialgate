// Password login (with TOTP) for X through its web login page, driven in headless Chromium (see ../browser.ts).
// The steps follow a recording of the real page: username -> Enter -> password -> Enter -> verification code ->
// x.com/home. Each step is submitted with Enter in the field just typed into, as in the recording: X's buttons
// have no stable selector. X's old onboarding API flow (api.x.com/1.1/onboarding/task.json) no longer logs in.
// Every credential is typed at most once and nothing is retried, so a call can never lock the account out.
import { launchLoginPage } from '../browser';
import type { LoginPage } from '../browser';
import { getEnv, getRequestEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { totpNow } from '../totp';
import { cookieString } from './twitter';

const stepMs = 30_000;

// Selectors from the recording (Playwright syntax), most stable first (id or role, then fallbacks); never the generated class names or ids
export const selectors = {
    username: ['role=textbox[name="Email or username"]', '#jf-input-username_or_email'],
    password: ['#jf-input-password', 'input[type="password"]'],
    // The recorded field sits under a generated id (#_r_5_ input): matched by its attributes instead
    code: ['role=textbox[name="Verification code"]', 'input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]'],
};
const home = /^https:\/\/(x|twitter)\.com\/home/;

type LoginName = 'TWITTER_USERNAME' | 'TWITTER_PASSWORD' | 'TWITTER_EMAIL' | 'TWITTER_TOTP_SECRET';

/**
 * Login credentials come from one source only: the request when it brought TWITTER_PASSWORD, else the process
 * environment. Mixing them could answer account A's 2FA challenge with account B's secret.
 */
const cred = (name: LoginName): string | undefined =>
    getRequestEnv('TWITTER_PASSWORD') ? getRequestEnv(name) : process.env[name] || undefined;

const identifierOf = () => cred('TWITTER_USERNAME') || cred('TWITTER_EMAIL') || '';

/** Until when X rate-limits logins from this server's IP (learned from a 429): no login is started before then. */
let blockedUntil = 0;

const rateLimitError = (seconds: number): HttpError =>
    new HttpError(429, `X is rate-limiting logins from this IP (Cloudflare 429): try again in about ${Math.ceil(seconds / 60)} min. Every attempt before then is refused too.`);

/** X did not show the expected next step: report what it said instead (alert text never holds a credential). */
const stuck = async (page: LoginPage, where: string): Promise<HttpError> => {
    // X's page only says "Something went wrong" when its login API is rate-limited: the real cause is reported
    const limited = page.rateLimited();
    if (limited !== undefined) {
        blockedUntil = Date.now() + limited * 1000;
        return rateLimitError(limited);
    }
    const alert = await page.alertText();
    const detail = alert ? `: ${alert}` : ' (wrong credential, or a challenge this login does not support)';
    return needsCredential(`X did not continue ${where}${detail}${/[.!?]$/.test(detail) ? '' : '.'}`);
};

/** Runs the login steps on an open page; resolves once x.com/home is reached. */
const runFlow = async (page: LoginPage, identifier: string, password: string, totpSecret: string | undefined): Promise<void> => {
    await page.goto('https://x.com/');
    // The profile's session can still be alive: then X is already at /home and the cookies are simply read
    const landing = await page.waitForAny({ username: selectors.username }, { url: home, timeoutMs: stepMs });
    if (landing === 'url') {
        return;
    }
    if (landing !== 'username') {
        throw new HttpError(502, 'X did not show its login form (the proxy IP may be blocked).');
    }
    // A pause before the first keystroke: X's page keeps loading scripts after the field shows, and typing
    // into it at once looks scripted
    await page.pause(2_000 + Math.floor(Math.random() * 1_500));
    await page.fill(selectors.username, identifier);

    // X keeps the password field in the DOM but inert until the username step is submitted; a session where it
    // activates right away (no Enter needed) is still covered, otherwise Enter moves on to the password.
    let step = await page.waitForAny({ password: selectors.password }, { timeoutMs: 1_500 });
    if (step !== 'password') {
        await page.press('Enter');
        step = await page.waitForAny({ password: selectors.password }, { timeoutMs: stepMs });
    }
    if (step !== 'password') {
        throw await stuck(page, 'after the username');
    }
    await page.fill(selectors.password, password);
    await page.press('Enter');

    const afterPassword = await page.waitForAny({ code: selectors.code }, { url: home, timeoutMs: stepMs });
    if (afterPassword === 'url') {
        return;
    }
    if (afterPassword !== 'code') {
        throw await stuck(page, 'after the password');
    }
    if (!totpSecret) {
        throw needsCredential('X asks for the 2FA code, but TWITTER_TOTP_SECRET is not set.');
    }
    // Computed at the moment the challenge shows: a code computed earlier can already be stale
    await page.fill(selectors.code, totpNow(totpSecret));
    // Six digits submit the form by themselves (as in the recording); Enter only if the page stays put
    if ((await page.waitForAny({}, { url: home, timeoutMs: 8_000 })) === 'url') {
        return;
    }
    if (!(await page.alertText())) {
        await page.press('Enter');
    }
    if ((await page.waitForAny({}, { url: home, timeoutMs: stepMs })) !== 'url') {
        throw await stuck(page, 'after the 2FA code');
    }
};

// Login is easy to overdo into a locked account, so two guards live here (the service is single process):
// at most MAX_IN_FLIGHT logins at once and one attempt per identifier per COOLDOWN_MS.
const MAX_IN_FLIGHT = 2;
const COOLDOWN_MS = 60_000;
let inFlight = 0;
const lastAttempt = new Map<string, number>();

/** Test hook: the guards are module state. */
export const resetLoginGuards = (): void => {
    inFlight = 0;
    lastAttempt.clear();
    blockedUntil = 0;
};

/**
 * Logs in with the credentials the request brought (TWITTER_PASSWORD plus TWITTER_USERNAME or TWITTER_EMAIL,
 * TWITTER_TOTP_SECRET for a 2FA account) and returns the fresh jar in X-Gate-Session. 400 = bad input,
 * 429 = too soon / too busy / X rate-limits this IP, 503 = X refused the credential, 502 = X or the browser unreachable.
 */
export const loginTwitter = async (): Promise<{ account: { id: string | undefined; username: string | undefined } }> => {
    const password = cred('TWITTER_PASSWORD');
    const identifier = identifierOf();
    const totpSecret = cred('TWITTER_TOTP_SECRET');
    if (!password) {
        throw badRequest('Login needs TWITTER_PASSWORD in X-Gate-Config.');
    }
    if (!identifier) {
        throw badRequest('Login needs TWITTER_USERNAME or TWITTER_EMAIL in X-Gate-Config.');
    }
    if (totpSecret) {
        try {
            totpNow(totpSecret);
        } catch (error) {
            throw badRequest(`TWITTER_TOTP_SECRET is not valid base32: ${(error as Error).message}`);
        }
    }
    if (blockedUntil > Date.now()) {
        throw rateLimitError((blockedUntil - Date.now()) / 1000);
    }
    if (inFlight >= MAX_IN_FLIGHT) {
        throw new HttpError(429, 'Too many logins at once, try again later.');
    }
    const key = identifier.toLowerCase();
    const now = Date.now();
    if ((lastAttempt.get(key) ?? 0) > now - COOLDOWN_MS) {
        throw new HttpError(429, `A login for this account was tried less than ${Math.round(COOLDOWN_MS / 1000)}s ago.`);
    }
    inFlight++;
    let page: LoginPage | undefined;
    try {
        // No UA is forced: the browser's own (headless marker stripped, see browser.ts) agrees with its
        // client hints, unlike a hardcoded one. TWITTER_USER_AGENT overrides it when set explicitly. The
        // persistent profile keeps the account's device identity: X limits logins from unknown devices.
        page = await launchLoginPage({ proxy: getEnv('PROXY_URI'), userAgent: getEnv('TWITTER_USER_AGENT'), profile: key });
        // The cooldown starts once a browser is up: a refused proxy or a missing Chromium types no credential
        lastAttempt.set(key, now);
        await runFlow(page, identifier, password, totpSecret);
        const jar: Record<string, string> = {};
        for (const cookie of await page.cookies()) {
            if (/(^|\.)(x|twitter)\.com$/.test(cookie.domain.replace(/^\./, '')) && cookie.value !== '') {
                jar[cookie.name] = cookie.value;
            }
        }
        if (!jar.auth_token || !jar.ct0) {
            throw needsCredential('X finished the login without a session cookie.');
        }
        recordSession({ TWITTER_COOKIE: cookieString(jar) });
        const id = decodeURIComponent(jar.twid ?? '').match(/^u=(\d+)$/)?.[1];
        return { account: { id, username: cred('TWITTER_USERNAME') } };
    } finally {
        await page?.close();
        inFlight--;
    }
};
