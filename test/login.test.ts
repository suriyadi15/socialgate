import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { clearCache } from '../src/cache';
import { parseConfigHeader, runWithEnv } from '../src/context';
import { HttpError } from '../src/errors';
import { launchChrome, proxySettings, resetBrowserPool, setBrowserLauncher } from '../src/browser';
import type { BrowserCookie, BrowserOptions, BrowserPage } from '../src/browser';
import { rateLimitOf, refusedLoginCall, resetLoginGuards, loginTwitter } from '../src/platforms/twitter-login';
import { base32Decode, totpNow } from '../src/totp';

const app = createApp('k');
const auth = { authorization: 'Bearer k', 'content-type': 'application/json' };
const gate = (env: Record<string, string>) => ({ 'x-gate-config': JSON.stringify(env) });
const credentials = { TWITTER_USERNAME: 'jack', TWITTER_PASSWORD: 'secret1', TWITTER_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' };


// RFC 6238 test vectors (SHA-1, 8 digits): the base32 of the shared secret "12345678901234567890".
const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('totp', () => {
    test('RFC 6238 vectors', () => {
        expect(totpNow(rfcSecret, 59_000, 8)).toBe('94287082');
        expect(totpNow(rfcSecret, 1_111_111_109_000, 8)).toBe('07081804');
        expect(totpNow(rfcSecret, 1_234_567_890_000, 8)).toBe('89005924');
        expect(totpNow(rfcSecret, 2_000_000_000_000, 8)).toBe('69279037');
    });
    test('six digits, padded', () => {
        expect(totpNow(rfcSecret, 59_000)).toMatch(/^\d{6}$/);
    });
    test('base32 round trip and invalid characters', () => {
        expect(base32Decode('GEZDGNBV').toString()).toBe('12345');
        expect(() => base32Decode('GEZD1')).toThrow(/base32/);
        expect(() => base32Decode('====')).toThrow(/base32/);
        expect(() => totpNow('not base32!')).toThrow(/base32/);
    });
});

describe('login config', () => {
    test('the login credential names are accepted', () => {
        expect(parseConfigHeader(JSON.stringify(credentials))).toEqual(credentials);
    });
    test('an unknown name is still rejected', () => {
        expect(() => parseConfigHeader('{"TWITTER_LOGIN":"x"}')).toThrow(/cannot be set per request/);
    });
});

describe('POST /twitter/login', () => {
    afterEach(() => {
        clearCache();
        resetLoginGuards();
        resetBrowserPool();
        setBrowserLauncher(launchChrome);
        delete process.env.BROWSER_POOL;
    });

    const sessionCookies: BrowserCookie[] = [
        { name: 'auth_token', value: 'tok', domain: '.x.com' },
        { name: 'ct0', value: 'csrf', domain: '.x.com' },
        { name: 'twid', value: 'u%3D1234', domain: '.x.com' },
        { name: 'other', value: 'z', domain: '.example.com' },
    ];

    /**
     * A scripted page: `shows` is what each waitForAny sees in turn ('url' = x.com/home reached, undefined =
     * timeout). Records the launch options, every typed value and whether the browser was closed.
     */
    const fakeBrowser = (shows: (string | undefined)[], cookies: BrowserCookie[] = sessionCookies, alert = '', limited?: number) => {
        const seen = { launches: [] as BrowserOptions[], typed: [] as [string, string][], clicks: [] as string[], presses: 0, wanders: 0, closed: 0, gotos: [] as string[] };
        let index = 0;
        setBrowserLauncher(async (options) => {
            seen.launches.push(options);
            const page: BrowserPage = {
                goto: async (url) => void seen.gotos.push(url),
                fill: async (selectors, value) => void seen.typed.push([selectors[0]!, value]),
                click: async (selectors) => (seen.clicks.push(selectors[0]!), true),
                press: async () => void seen.presses++,
                submit: async () => void seen.presses++, // a step submitted (button or Enter)
                pause: async () => undefined,
                wander: async () => void seen.wanders++,
                waitForAny: async (targets, { url }) => {
                    const shown = shows[index++];
                    return shown === 'url' ? (url ? 'url' : undefined) : shown !== undefined && shown in targets ? shown : undefined;
                },
                text: async () => alert,
                // X's login API answered 429 with this Retry-After
                onResponse: (listener) => {
                    if (limited !== undefined) {
                        listener({ url: 'https://api.x.com/1.1/onboarding/task.json', method: 'POST', resourceType: 'fetch', status: 429, headers: { 'retry-after': String(limited) } });
                    }
                },
                onRequestFailed: () => undefined,
                cookies: async () => cookies,
                close: async () => void seen.closed++,
            };
            return page;
        });
        return seen;
    };
    const login = (env: Record<string, string> = credentials) =>
        app.request('/twitter/login', { method: 'POST', headers: { ...auth, ...gate(env) }, body: '{}' });
    const message = async (response: Response) => ((await response.json()) as { error: { message: string } }).error.message;

    test('400 without credentials', async () => {
        expect((await app.request('/twitter/login', { method: 'POST', headers: auth, body: '{}' })).status).toBe(400);
    });
    test('400 with a password but no identifier', async () => {
        expect((await login({ TWITTER_PASSWORD: 'p' })).status).toBe(400);
    });
    test('400 with an invalid TOTP secret', async () => {
        expect((await login({ ...credentials, TWITTER_TOTP_SECRET: 'not base32!' })).status).toBe(400);
    });
    test('happy path with 2FA: cookies come back in X-Gate-Session', async () => {
        const seen = fakeBrowser(['username', 'password', 'code', 'url']);
        const response = await login();
        expect(response.status).toBe(200);
        const session = response.headers.get('x-gate-session');
        expect(session).toContain('auth_token=tok');
        expect(session).toContain('ct0=csrf');
        expect(session).not.toContain('other=z');
        expect(await response.json()).toEqual({ account: { id: '1234', username: 'jack' } });
        expect(seen.gotos[0]).toBe('https://x.com/');
        expect(seen.typed.map(([, value]) => value).slice(0, 2)).toEqual(['jack', 'secret1']);
        expect(seen.typed[2]![1]).toMatch(/^\d{6}$/);
        expect(seen.typed).toHaveLength(3); // every credential typed exactly once
        expect(seen.closed).toBe(1);
    });
    test('an account without 2FA lands on home right after the password', async () => {
        const seen = fakeBrowser(['username', 'password', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.typed).toHaveLength(2);
    });
    test('Enter is pressed once when the code does not submit by itself', async () => {
        const seen = fakeBrowser(['username', 'password', 'code', undefined, 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.presses).toBe(2); // Enter after the password, then once after the code
    });
    test('503 when the 2FA code is asked but no secret was sent', async () => {
        fakeBrowser(['username', 'password', 'code']);
        const { TWITTER_TOTP_SECRET: _, ...withoutTotp } = credentials;
        const response = await login(withoutTotp);
        expect(response.status).toBe(503);
        expect(await message(response)).toContain('2FA');
    });
    test('503 with the page alert when the password is refused, without credentials', async () => {
        const seen = fakeBrowser(['username', 'password', undefined], sessionCookies, 'Wrong password!');
        const response = await login();
        expect(response.status).toBe(503);
        const text = await message(response);
        expect(text).toContain('Wrong password!');
        expect(text).not.toContain('secret1');
        expect(seen.closed).toBe(1); // the browser is closed on failure too
    });
    test('the two-step form: Continue after the username brings the password', async () => {
        const seen = fakeBrowser(['username', undefined, 'password', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.typed.map(([, value]) => value)).toEqual(['jack', 'secret1']);
        expect(seen.presses).toBe(2); // Continue after the username and after the password
    });
    test('the form checkbox is clicked before the username is typed', async () => {
        const seen = fakeBrowser(['username', 'password', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.clicks).toEqual(['label > div']);
    });
    test('an identity check after the password is answered with the username, then the code', async () => {
        const seen = fakeBrowser(['username', 'password', 'identity', 'code', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.typed.map(([field, value]) => [field, /^\d{6}$/.test(value) ? 'code' : value])).toEqual([
            ['#jf-input-username_or_email', 'jack'],
            ['#jf-input-password', 'secret1'],
            ['input[data-testid="ocf_enter_text_text_input"]', 'jack'],
            ['input[autocomplete="one-time-code"]', 'code'],
        ]);
    });
    test('an identity check before the password is answered too', async () => {
        const seen = fakeBrowser(['username', undefined, 'identity', 'password', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.typed.map(([, value]) => value)).toEqual(['jack', 'jack', 'secret1']);
    });
    test('an identity check that asks for the email gets the email', async () => {
        const seen = fakeBrowser(['username', 'password', 'identity', 'url'], sessionCookies, 'Enter your email address');
        expect((await login({ ...credentials, TWITTER_EMAIL: 'jack@example.com' })).status).toBe(200);
        expect(seen.typed.map(([, value]) => value)).toEqual(['jack', 'secret1', 'jack@example.com']);
    });
    test('503 when the identity answer is refused', async () => {
        const seen = fakeBrowser(['username', 'password', 'identity', undefined], sessionCookies, 'Enter your phone number');
        expect((await login()).status).toBe(503);
        expect(seen.typed).toHaveLength(3);
    });
    test('the cursor moves about before each credential is typed', async () => {
        const seen = fakeBrowser(['username', 'password', 'code', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.wanders).toBe(3); // before the username, the password and the code
    });
    test("429, not a wrong credential, when X says it limited the login", async () => {
        const seen = fakeBrowser(['username', undefined, undefined], sessionCookies, 'We’ve temporarily limited your login. Please try again later.');
        const response = await login();
        expect(response.status).toBe(429);
        expect(await message(response)).toContain('temporarily limited');
        expect(seen.typed).toHaveLength(1); // the password is never typed
        // X's limit is per account, not this IP's: another account may still try
        fakeBrowser(['username', 'password', 'url']);
        expect((await login({ ...credentials, TWITTER_USERNAME: 'other' })).status).toBe(200);
    });
    test('503 when X shows another challenge after the username', async () => {
        const seen = fakeBrowser(['username', undefined, undefined]);
        expect((await login()).status).toBe(503);
        expect(seen.typed).toHaveLength(1); // the password is never typed into an unknown field
    });
    test('429 with the wait when X rate-limits the login API, and no new browser until it lifts', async () => {
        const seen = fakeBrowser(['username', undefined, undefined], sessionCookies, 'Something went wrong. Please try again.', 1189);
        const response = await login();
        expect(response.status).toBe(429);
        expect(await message(response)).toContain('20 min');
        expect(seen.typed).toHaveLength(1); // the password is never typed
        // another account from the same IP is refused locally, without opening a browser
        expect((await login({ ...credentials, TWITTER_USERNAME: 'other' })).status).toBe(429);
        expect(seen.launches).toHaveLength(1);
    });
    test('502 when the login form never shows', async () => {
        expect((await (fakeBrowser([undefined]), login())).status).toBe(502);
    });
    test('503 when the flow ends without a session cookie', async () => {
        fakeBrowser(['username', 'password', 'url'], [{ name: 'guest_id', value: 'g', domain: '.x.com' }]);
        expect((await login()).status).toBe(503);
    });
    test('429 when the same identifier logs in again too soon', async () => {
        fakeBrowser(['username', 'password', 'url']);
        await login();
        expect((await login()).status).toBe(429);
    });
    test('429 when the same account is already logging in', async () => {
        let release: () => void = () => {};
        const gateOpen = new Promise<void>((resolve) => (release = resolve));
        setBrowserLauncher(async () => {
            await gateOpen;
            throw new HttpError(502, 'stop');
        });
        const running = login();
        const again = await login();
        expect(again.status).toBe(429);
        expect(await message(again)).toContain('already running');
        release();
        expect((await running).status).toBe(502);
    });
    test('a login waits for a free browser instead of being refused', async () => {
        process.env.BROWSER_POOL = '1';
        const seen = fakeBrowser(['username', 'password', 'url', 'username', 'password', 'url']);
        const [a, b] = await Promise.all([login({ ...credentials, TWITTER_USERNAME: 'a' }), login({ ...credentials, TWITTER_USERNAME: 'b' })]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect(seen.launches).toHaveLength(2);
        expect(seen.closed).toBe(2);
    });
    test('a login that waited types nothing when X rate-limited the IP meanwhile', async () => {
        process.env.BROWSER_POOL = '1';
        const seen = fakeBrowser(['username', undefined, undefined], sessionCookies, 'Something went wrong. Please try again.', 1189);
        const [a, b] = await Promise.all([login({ ...credentials, TWITTER_USERNAME: 'a' }), login({ ...credentials, TWITTER_USERNAME: 'b' })]);
        expect([a.status, b.status]).toEqual([429, 429]);
        expect(seen.launches).toHaveLength(2);
        expect(seen.gotos).toHaveLength(1); // the second browser never opened X
        expect(seen.typed).toHaveLength(1);
        expect(seen.closed).toBe(2);
    });
    test('the unit is usable directly and reports the account', async () => {
        const seen = fakeBrowser(['username', 'password', 'url'], [
            { name: 'auth_token', value: 'tok', domain: 'x.com' },
            { name: 'ct0', value: 'csrf', domain: '.x.com' },
        ]);
        const result = await runWithEnv({ ...credentials }, () => loginTwitter());
        expect(result.account).toEqual({ id: undefined, username: 'jack' });
        expect(seen.launches[0]!.proxy).toBeUndefined();
    });
    test('the request credentials are never mixed with the server environment', async () => {
        process.env.TWITTER_TOTP_SECRET = 'MZXW6YTBOI======';
        try {
            const seen = fakeBrowser(['username', 'password', 'code', 'url']);
            const { TWITTER_TOTP_SECRET: _, ...withoutTotp } = credentials;
            expect((await login(withoutTotp)).status).toBe(503); // the server's secret belongs to another account
            expect(seen.typed).toHaveLength(2);
        } finally {
            delete process.env.TWITTER_TOTP_SECRET;
        }
    });
    test('the account proxy goes to the browser, the account user agent does not', async () => {
        const seen = fakeBrowser(['username', 'password', 'url']);
        await runWithEnv({ ...credentials, TWITTER_USER_AGENT: 'UA/aku', PROXY_URI: 'http://u:p@h:1' }, () => loginTwitter());
        expect(seen.launches[0]).toEqual({ proxy: 'http://u:p@h:1' });
    });
});

describe('browser proxy settings', () => {
    test('http credentials go to the proxy setting, not the server URL', () => {
        expect(proxySettings('http://u:p%40ss@h:8080')).toEqual({ server: 'http://h:8080', username: 'u', password: 'p@ss' });
    });
    test('socks5h maps to socks5, without credentials', () => {
        expect(proxySettings('socks5h://h:1080')).toEqual({ server: 'socks5://h:1080' });
    });
    test('a SOCKS proxy with credentials is refused', () => {
        expect(() => proxySettings('socks5h://u:p@h:1080')).toThrow(/SOCKS/);
    });
    test('no proxy, no setting', () => {
        expect(proxySettings(undefined)).toBeUndefined();
    });
});

describe('browser rate limit', () => {
    test('a 429 from X uses its Retry-After, else 15 minutes', () => {
        expect(rateLimitOf('https://api.x.com/1.1/onboarding/task.json', 429, '120')).toBe(120);
        expect(rateLimitOf('https://x.com/i/api/x', 429, undefined)).toBe(900);
    });
    test('other statuses and other hosts are not a rate limit', () => {
        expect(rateLimitOf('https://api.x.com/x', 403, '120')).toBeUndefined();
        expect(rateLimitOf('https://example.com/x', 429, '120')).toBeUndefined();
        expect(rateLimitOf('https://x.com.evil.test/x', 429, '120')).toBeUndefined();
    });
    test('a failed begin_login call counts, an aborted one or another call does not', () => {
        expect(refusedLoginCall('https://api.x.com/1.1/onboarding/begin_login', 'NS_ERROR_DOM_BAD_URI')).toBe(true);
        expect(refusedLoginCall('https://api.x.com/1.1/onboarding/begin_login', 'NS_BINDING_ABORTED')).toBe(false);
        expect(refusedLoginCall('https://api.x.com/1.1/onboarding/begin_login', 'net::ERR_ABORTED')).toBe(false);
        expect(refusedLoginCall('https://api.x.com/1.1/onboarding/begin_login', 'net::ERR_FAILED')).toBe(true);
        expect(refusedLoginCall('https://abs.twimg.com/begin_login.js', 'NS_ERROR_FAILURE')).toBe(false);
        expect(refusedLoginCall('https://x.com/i/api/graphql/x', 'NS_ERROR_FAILURE')).toBe(false);
    });
});
