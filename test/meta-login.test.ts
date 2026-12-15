import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { launchCloak, resetBrowserPool, setBrowserLauncher } from '../src/browser';
import type { BrowserPage } from '../src/browser';
import { resetMetaLoginGuards, sites } from '../src/platforms/meta-login';

const app = createApp('k');
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

/** A scripted page: the address and what is visible change with every submit. */
const fakeBrowser = (domain: string, states: { path: string; shows?: string[]; signedIn?: boolean; error?: string }[]) => {
    const seen = { typed: [] as string[], closed: 0 };
    setBrowserLauncher(async () => {
        let step = -1; // the login form
        const state = () => states[step];
        return {
            goto: async () => undefined,
            fill: async (_selectors: string[], value: string) => void seen.typed.push(value),
            submit: async () => void step++,
            wander: async () => undefined,
            waitForAny: async (targets: Record<string, string[]>) =>
                Object.keys(targets).find((key) => (step < 0 ? key === 'username' : state()?.shows?.includes(key))),
            text: async () => state()?.error ?? '',
            url: () => `https://www.${domain}${state()?.path ?? '/'}`,
            cookies: async () =>
                state()?.signedIn
                    ? ['sessionid', 'ds_user_id', 'xs', 'c_user'].map((name) => ({ name, value: '42', domain: `.${domain}` }))
                    : [{ name: 'csrftoken', value: 'c', domain: `.${domain}` }],
            close: async () => void seen.closed++,
        } as unknown as BrowserPage;
    });
    return seen;
};

const login = (platform: keyof typeof sites, extra: Record<string, string> = {}) => {
    const p = sites[platform].prefix;
    const env = { [`${p}_USERNAME`]: 'jack', [`${p}_PASSWORD`]: 'secret1', [`${p}_TOTP_SECRET`]: secret, ...extra };
    return app.request(`/${platform}/login`, { method: 'POST', headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify(env) }, body: '{}' });
};
const message = async (response: Response) => ((await response.json()) as { error: { message: string } }).error.message;
const twoFactor = { path: '/accounts/login/two_step_verification', shows: ['code', 'authenticator'] };

describe('POST /<meta>/login', () => {
    afterEach(() => {
        resetMetaLoginGuards();
        resetBrowserPool();
        setBrowserLauncher(launchCloak);
    });

    for (const platform of ['instagram', 'facebook', 'threads'] as const) {
        test(`${platform}: password, 2FA code, cookie in X-Gate-Session`, async () => {
            const seen = fakeBrowser(sites[platform].domain, [twoFactor, { path: '/', signedIn: true }]);
            const response = await login(platform);
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ account: { id: '42', username: 'jack' } });
            expect(response.headers.get('x-gate-session')).toContain(`${sites[platform].prefix}_COOKIE`);
            expect(seen.typed.slice(0, 2)).toEqual(['jack', 'secret1']);
            expect(seen.typed[2]).toMatch(/^\d{6}$/);
            expect(seen.closed).toBe(1);
        });
    }

    for (const [name, state, text] of [
        ['a CAPTCHA', { path: '/two_step_verification/authentication/', shows: ['captcha', 'code'] }, 'CAPTCHA'],
        ['a device approval', { path: '/auth_platform/no_challenge/', shows: ['approval'] }, 'approved'],
        ['a checkpoint, even with a cookie', { path: '/checkpoint/1/', signedIn: true }, 'checkpoint'],
        ['an emailed code', { path: '/auth_platform/codeentry/', shows: ['code'] }, 'checkpoint'],
        ['a wrong password', { path: '/accounts/login/', error: 'Your password was incorrect.' }, 'incorrect'],
    ] as const) {
        test(`503 on ${name}: no code typed, browser closed`, async () => {
            const seen = fakeBrowser('instagram.com', [state as never]);
            const response = await login('instagram');
            expect(response.status).toBe(503);
            expect(await message(response)).toContain(text);
            expect(seen.typed).toEqual(['jack', 'secret1']);
            expect(seen.closed).toBe(1);
        });
    }

    test('Threads: the 2FA dialog stays on the login address', async () => {
        const seen = fakeBrowser('threads.com', [{ path: '/login/', shows: ['code', 'authenticator'] }, { path: '/', signedIn: true }]);
        expect((await login('threads')).status).toBe(200);
        expect(seen.typed).toHaveLength(3);
    });
    test('503 when the code is texted, not from an authenticator', async () => {
        const seen = fakeBrowser('instagram.com', [{ path: '/accounts/login/two_step_verification', shows: ['code'] }]);
        expect((await login('instagram')).status).toBe(503);
        expect(seen.typed).toHaveLength(2);
    });
    test('503 on an unknown screen names the page, so the next failure can be read', async () => {
        const warn = console.warn;
        const logged: string[] = [];
        console.warn = (...args: unknown[]) => void logged.push(args.join(' '));
        try {
            fakeBrowser('threads.com', [{ path: '/login/save-info', error: '' }]);
            const response = await login('threads');
            expect(response.status).toBe(503);
            expect(await message(response)).toContain('page /login/save-info');
            expect(logged.join('\n')).toContain('[meta-login] Threads stalled after the password');
        } finally {
            console.warn = warn;
        }
    });
    test('429 when the platform says to wait', async () => {
        fakeBrowser('instagram.com', [{ path: '/accounts/login/', error: 'Please wait a few minutes before you try again.' }]);
        expect((await login('instagram')).status).toBe(429);
    });
    test('429 on a second attempt within a minute', async () => {
        fakeBrowser('instagram.com', [{ path: '/', signedIn: true }]);
        await login('instagram');
        expect((await login('instagram')).status).toBe(429);
    });
    test('400 without credentials or with a bad secret', async () => {
        expect((await app.request('/facebook/login', { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{}' })).status).toBe(400);
        expect((await login('threads', { THREADS_TOTP_SECRET: 'not base32!' })).status).toBe(400);
    });
});
