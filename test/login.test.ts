import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { clearCache } from '../src/cache';
import { parseConfigHeader, runWithEnv } from '../src/context';
import { HttpError } from '../src/errors';
import { launchChromium, proxySettings, setBrowserLauncher } from '../src/browser';
import type { BrowserCookie, BrowserOptions, LoginPage } from '../src/browser';
import { resetLoginGuards, loginTwitter } from '../src/platforms/twitter-login';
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
        setBrowserLauncher(launchChromium);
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
        const seen = { launches: [] as BrowserOptions[], typed: [] as [string, string][], presses: 0, closed: 0, gotos: [] as string[] };
        let index = 0;
        setBrowserLauncher(async (options) => {
            seen.launches.push(options);
            const page: LoginPage = {
                goto: async (url) => void seen.gotos.push(url),
                fill: async (selectors, value) => void seen.typed.push([selectors[0]!, value]),
                click: async () => true,
                press: async () => void seen.presses++,
                pause: async () => undefined,
                waitForAny: async (targets, { url }) => {
                    if ('button' in targets) {
                        return 'button'; // the submit buttons are always there, outside the script
                    }
                    const shown = shows[index++];
                    return shown === 'url' ? (url ? 'url' : undefined) : shown !== undefined && shown in targets ? shown : undefined;
                },
                alertText: async () => alert,
                rateLimited: () => limited,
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
    test('the recorded two-step form: Enter after the username brings the password', async () => {
        const seen = fakeBrowser(['username', undefined, 'password', 'url']);
        expect((await login()).status).toBe(200);
        expect(seen.typed.map(([, value]) => value)).toEqual(['jack', 'secret1']);
        expect(seen.presses).toBe(2); // Enter after the username and after the password, as in the recording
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
    test('429 when too many logins run at once', async () => {
        let release: () => void = () => {};
        const gateOpen = new Promise<void>((resolve) => (release = resolve));
        setBrowserLauncher(async () => {
            await gateOpen;
            throw new HttpError(502, 'stop');
        });
        const running = [login({ ...credentials, TWITTER_USERNAME: 'a' }), login({ ...credentials, TWITTER_USERNAME: 'b' })];
        expect((await login({ ...credentials, TWITTER_USERNAME: 'c' })).status).toBe(429);
        release();
        await Promise.all(running);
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
    test('the account proxy and user agent go to the browser', async () => {
        const seen = fakeBrowser(['username', 'password', 'url']);
        await runWithEnv({ ...credentials, TWITTER_USER_AGENT: 'UA/aku', PROXY_URI: 'http://u:p@h:1' }, () => loginTwitter());
        expect(seen.launches[0]).toEqual({ proxy: 'http://u:p@h:1', userAgent: 'UA/aku', profile: 'jack' });
    });
    test('a still-alive profile session returns without typing anything', async () => {
        const seen = fakeBrowser(['url']);
        const response = await login();
        expect(response.status).toBe(200);
        expect(seen.typed).toHaveLength(0); // no credential typed: the session cookies are simply read
        expect(seen.gotos[0]).toBe('https://x.com/');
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
