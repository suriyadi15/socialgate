// Password login (with TOTP) for X through its web login page, driven in the CloakBrowser of ../browser.ts (a fresh
// throwaway profile per login, so no earlier session has to be reset). The steps follow the login-twitter
// automation: x.com -> username -> Continue -> password -> Log in -> (identity check) -> verification code ->
// x.com/home. X's old onboarding API flow (api.x.com/1.1/onboarding/task.json) no longer logs in.
// X scores the session before it even asks for the password: a form filled at once, without any cursor activity,
// is refused ("We've temporarily limited your login"). So the flow lets X's scripts settle and moves the cursor
// about between the steps. Every credential is typed at most once and nothing is retried, so a call can never lock
// the account out.
import { launchPage } from '../browser';
import type { BrowserPage, NetworkEvent } from '../browser';
import { getEnv, getRequestEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { totpNow } from '../totp';
import { cookieString } from './twitter';

const stepMs = 30_000;

// Selectors (Playwright syntax), most stable first; never the generated class names or ids
export const selectors = {
    username: ['#jf-input-username_or_email', 'input[autocomplete="username"]', 'role=textbox[name="Email or username"]', 'input[name="text"]'],
    password: ['#jf-input-password', 'input[name="password"]', 'input[type="password"]'],
    // "Verify your identity" / unusual activity: X asks for the username (or the email / phone) once more
    identity: ['input[data-testid="ocf_enter_text_text_input"]'],
    // The recorded field sits under a generated id (#_r_5_ input): matched by its attributes instead
    code: ['input[autocomplete="one-time-code"]', 'role=textbox[name="Verification code"]', 'input[inputmode="numeric"]'],
    // The checkbox of the login form (a step of the recording), clicked when there
    checkbox: ['label > div'],
};
// The step buttons, by accessible name (X's buttons have no stable id or class)
export const buttons = {
    continue: ['internal:role=button[name=/^(continue|log in|next|verify|verify now|submit|confirm|selanjutnya|masuk)$/i]', 'button[type="submit"]'],
};
// X's errors show in alerts or next to a warning icon (without role="alert")
const alertSelector = '[role="alert"], div:has(> span > svg[data-icon="icon-warning"])';
// What the identity check asks for
const promptSelector = 'h1, h2, label, [data-testid="ocf_enter_text_text_input"]';
const startUrl = 'https://x.com/';
const home = /^https:\/\/(x|twitter)\.com\/home/;

type LoginName = 'TWITTER_USERNAME' | 'TWITTER_PASSWORD' | 'TWITTER_EMAIL' | 'TWITTER_TOTP_SECRET';

/**
 * Login credentials come from one source only: the request when it brought TWITTER_PASSWORD, else the process
 * environment. Mixing them could answer account A's 2FA challenge with account B's secret.
 */
const cred = (name: LoginName): string | undefined =>
    getRequestEnv('TWITTER_PASSWORD') ? getRequestEnv(name) : process.env[name] || undefined;

const identifierOf = () => cred('TWITTER_USERNAME') || cred('TWITTER_EMAIL') || '';

// ---------------------------------------------------------------------------------------------------------------
// X's rate limit, seen in the page's traffic
// ---------------------------------------------------------------------------------------------------------------

const xHost = /^https:\/\/([a-z0-9-]+\.)*(x|twitter)\.com\//;

/** Seconds of X's rate limit from one response: its Retry-After, else 15 minutes; undefined when it is no 429 from X. */
export const rateLimitOf = (url: string, status: number, retryAfter: string | undefined): number | undefined => {
    if (status !== 429 || !xHost.test(url)) {
        return undefined;
    }
    const seconds = Number(retryAfter);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 900;
};

/**
 * A request of X's login API that failed in the browser: Cloudflare answers the CORS preflight of `begin_login`
 * with 429, the browser then drops the request itself, and no response event is ever seen. A request aborted by
 * a navigation (net::ERR_ABORTED in Chrome, NS_BINDING_ABORTED in Firefox) is not that.
 */
export const refusedLoginCall = (url: string, errorText: string | undefined): boolean =>
    xHost.test(url) && /begin_login/.test(url) && !/ERR_ABORTED|NS_BINDING_ABORTED/.test(errorText ?? '');

/** Watches the page's traffic for X's rate limit: returns the seconds left, undefined when none was seen. */
const watchRateLimit = (page: BrowserPage): (() => number | undefined) => {
    let until: number | undefined;
    const limit = (seconds: number) => {
        until = Math.max(until ?? 0, Date.now() + seconds * 1000);
    };
    page.onResponse(({ url, status, headers }) => {
        const seconds = status === undefined ? undefined : rateLimitOf(url, status, headers?.['retry-after']);
        if (seconds !== undefined) {
            limit(seconds);
        }
    });
    page.onRequestFailed(({ url, errorText }) => {
        if (refusedLoginCall(url, errorText)) {
            limit(900);
        }
    });
    return () => (until !== undefined && until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : undefined);
};

/**
 * One line per call of X's login API (method, host and path, status; never a body, query or header), so a refused
 * login says which step X refused. Off with TWITTER_LOGIN_TRACE=0.
 */
const loginApi = /^https:\/\/([a-z0-9-]+\.)*(x|twitter)\.com\/.*(onboarding|login|sso|castle)/i;
const traceLoginApi = (page: BrowserPage): void => {
    if (process.env.TWITTER_LOGIN_TRACE === '0') {
        return;
    }
    const line = ({ url, method, resourceType, status, errorText }: NetworkEvent) => {
        if (!loginApi.test(url) || !['xhr', 'fetch'].includes(resourceType)) {
            return;
        }
        const { host, pathname } = new URL(url);
        console.log(`[twitter-login] ${method} ${host}${pathname} ${status !== undefined ? `-> ${status}` : `failed: ${errorText ?? '?'}`}`);
    };
    page.onResponse(line);
    page.onRequestFailed(line);
};

// ---------------------------------------------------------------------------------------------------------------
// The flow
// ---------------------------------------------------------------------------------------------------------------

/** Until when X rate-limits logins from this server's IP (learned from a 429): no login is started before then. */
let blockedUntil = 0;

const rateLimitError = (seconds: number): HttpError =>
    new HttpError(429, `X is rate-limiting logins from this IP (Cloudflare 429): try again in about ${Math.ceil(seconds / 60)} min. Every attempt before then is refused too.`);

type Session = { page: BrowserPage; rateLimited: () => number | undefined };

/** X did not show the expected next step: report what it said instead (alert text never holds a credential). */
const stuck = async ({ page, rateLimited }: Session, where: string): Promise<HttpError> => {
    // X's page only says "Something went wrong" when its login API is rate-limited: the real cause is reported
    const limited = rateLimited();
    if (limited !== undefined) {
        blockedUntil = Date.now() + limited * 1000;
        return rateLimitError(limited);
    }
    const alert = await page.text(alertSelector);
    // X's own login limit (per account and device, not this IP's Cloudflare limit): a wait, not a wrong credential
    if (/temporarily limited|try again later/i.test(alert)) {
        return new HttpError(429, `X limited the login ${where}: ${alert}`);
    }
    let seen = '';
    if (!alert) {
        // an unknown screen: say where the page stood, so the next failure can be read without a screenshot
        let path = '?';
        try {
            path = new URL(page.url()).pathname;
        } catch {
            // keep '?'
        }
        seen = `; page ${path}`;
        console.warn(`[twitter-login] X stalled ${where} on an unknown screen: page ${path}`);
    }
    const detail = alert ? `: ${alert}` : ` (wrong credential, or a challenge this login does not support${seen})`;
    return needsCredential(`X did not continue ${where}${detail}${/[.!?]$/.test(detail) ? '' : '.'}`);
};

type Credentials = { username: string | undefined; email: string | undefined; password: string; totpSecret: string | undefined };

/**
 * Answers X's identity check with the username, or the email when the screen asks for an email and one was sent.
 * A screen that asks for something else (a phone number only) gets the username, and X refuses it: then 503.
 */
const answerIdentity = async (session: Session, { username, email }: Credentials): Promise<void> => {
    const prompt = await session.page.text(promptSelector);
    const answer = email && (!username || (/e-?mail/i.test(prompt) && !/username/i.test(prompt))) ? email : (username ?? email)!;
    await session.page.wander(1_000 + Math.floor(Math.random() * 1_500));
    await session.page.fill(selectors.identity, answer);
    await session.page.submit(buttons.continue);
};

/** Runs the login steps on a fresh page; resolves once x.com/home is reached. */
const runFlow = async (session: Session, credentials: Credentials): Promise<void> => {
    const { page } = session;
    await page.goto(startUrl);
    // The login form shows right on x.com's front page; the profile is new, so no session can be alive
    if ((await page.waitForAny({ username: selectors.username }, { timeoutMs: stepMs })) !== 'username') {
        throw new HttpError(502, 'X did not show its login form (the proxy IP may be blocked).');
    }
    // A look around before the first keystroke: X's page keeps loading scripts after the field shows, and typing
    // into it at once, with no cursor activity, looks scripted
    await page.wander(2_000 + Math.floor(Math.random() * 2_000));
    await page.click(selectors.checkbox);
    await page.fill(selectors.username, (credentials.username || credentials.email)!);

    // X keeps the password field in the DOM but inert until the username step is submitted; a session where it
    // activates right away (nothing to submit) is still covered, otherwise Continue moves on to the password.
    let step = await page.waitForAny({ password: selectors.password }, { timeoutMs: 1_500 });
    if (step !== 'password') {
        await page.submit(buttons.continue);
        step = await page.waitForAny({ password: selectors.password, identity: selectors.identity }, { timeoutMs: stepMs });
    }
    if (step === 'identity') {
        await answerIdentity(session, credentials);
        step = await page.waitForAny({ password: selectors.password }, { timeoutMs: stepMs });
    }
    if (step !== 'password') {
        throw await stuck(session, 'after the username');
    }
    await page.wander(1_500 + Math.floor(Math.random() * 1_500));
    await page.fill(selectors.password, credentials.password);
    await page.submit(buttons.continue);

    let afterPassword = await page.waitForAny({ identity: selectors.identity, code: selectors.code }, { url: home, timeoutMs: stepMs });
    if (afterPassword === 'identity') {
        await answerIdentity(session, credentials);
        afterPassword = await page.waitForAny({ code: selectors.code }, { url: home, timeoutMs: stepMs });
    }
    if (afterPassword === 'url') {
        return;
    }
    if (afterPassword !== 'code') {
        throw await stuck(session, 'after the password');
    }
    if (!credentials.totpSecret) {
        throw needsCredential('X asks for the 2FA code, but TWITTER_TOTP_SECRET is not set.');
    }
    await page.wander(1_500 + Math.floor(Math.random() * 1_500));
    // Computed at the moment the challenge shows (after the look around): a code computed earlier can be stale
    await page.fill(selectors.code, totpNow(credentials.totpSecret));
    // Six digits submit the form by themselves; Enter only if the page stays put
    if ((await page.waitForAny({}, { url: home, timeoutMs: 8_000 })) === 'url') {
        return;
    }
    if (!(await page.text(alertSelector))) {
        await page.press('Enter');
    }
    if ((await page.waitForAny({}, { url: home, timeoutMs: stepMs })) !== 'url') {
        throw await stuck(session, 'after the 2FA code');
    }
};

// Login is easy to overdo into a locked account, so guards live here (the service is single process): one login
// per identifier at a time and one attempt per identifier per COOLDOWN_MS. How many browsers run at once is the
// browser pool's business (BROWSER_POOL, see ../browser.ts): a login beyond it waits for a free browser.
const COOLDOWN_MS = 60_000;
const running = new Set<string>();
const lastAttempt = new Map<string, number>();

/** Test hook: the guards are module state. */
export const resetLoginGuards = (): void => {
    running.clear();
    lastAttempt.clear();
    blockedUntil = 0;
};

/**
 * Logs in with the credentials the request brought (TWITTER_PASSWORD plus TWITTER_USERNAME or TWITTER_EMAIL,
 * TWITTER_TOTP_SECRET for a 2FA account) and returns the fresh jar in X-Gate-Session. 400 = bad input,
 * 429 = too soon / this account already logging in / every browser busy / X rate-limits this IP, 503 = X refused
 * the credential, 502 = X or the browser unreachable.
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
    const key = identifier.toLowerCase();
    if (running.has(key)) {
        throw new HttpError(429, 'A login for this account is already running.');
    }
    if ((lastAttempt.get(key) ?? 0) > Date.now() - COOLDOWN_MS) {
        throw new HttpError(429, `A login for this account was tried less than ${Math.round(COOLDOWN_MS / 1000)}s ago.`);
    }
    running.add(key);
    let page: BrowserPage | undefined;
    try {
        // TWITTER_USER_AGENT is not used here: the login runs with the browser's own Chrome identity, and the
        // cookies it yields work with the account's UA afterwards. Waits for a free browser when the pool is full.
        page = await launchPage({ proxy: getEnv('PROXY_URI') });
        // Another login may have run into X's rate limit while this one waited: nothing is typed then
        if (blockedUntil > Date.now()) {
            throw rateLimitError((blockedUntil - Date.now()) / 1000);
        }
        // The cooldown starts once a browser is up: a refused proxy or a missing browser types no credential
        lastAttempt.set(key, Date.now());
        const session: Session = { page, rateLimited: watchRateLimit(page) };
        traceLoginApi(page);
        await runFlow(session, { username: cred('TWITTER_USERNAME'), email: cred('TWITTER_EMAIL'), password, totpSecret });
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
        running.delete(key);
    }
};
