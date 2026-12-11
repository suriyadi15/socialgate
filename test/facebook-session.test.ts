import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { request } from '../src/http';

const app = createApp('k');
const cookie = 'c_user=100012345678901; xs=SECRETXS%3Aabc';
const signedIn = '<script>["CurrentUserInitialData",[],{"ACCOUNT_ID":"100012345678901","USER_ID":"100012345678901"}]["LSD",[],{"token":"LSDTOKEN"}]["DTSGInitialData",[],{"token":"DTSGTOKEN"}]</script>';
// What facebook.com serves without a session: an lsd token and a login form, but no fb_dtsg and user 0
const signedOut = '<script>["CurrentUserInitialData",[],{"ACCOUNT_ID":"0","USER_ID":"0"}]["LSD",[],{"token":"LSDTOKEN"}]["DTSGInitialData",[],{}]</script><form id="login_form"></form>';

const realFetch = globalThis.fetch;
const warn = spyOn(console, 'warn').mockImplementation(() => {});

// A plain HTTP proxy that plays both hosts, so Bun's own redirect handling is what gets tested
const seen: Array<{ host: string; cookie: string | null }> = [];
let target = 'http://web.facebook.com/?_rdr';
const proxy = Bun.serve({
    port: 0,
    fetch(incoming) {
        const url = new URL(incoming.url);
        seen.push({ host: url.host, cookie: incoming.headers.get('cookie') });
        return url.host === 'www.facebook.com' ? new Response(null, { status: 302, headers: { location: target } }) : new Response('ok');
    },
});

afterEach(() => {
    globalThis.fetch = realFetch;
    seen.length = 0;
    warn.mockClear();
});
afterAll(() => proxy.stop(true));

const get = () => runWithEnv({ PROXY_URI: `http://127.0.0.1:${proxy.port}` }, () => request('http://www.facebook.com/', { headers: { cookie }, retries: 0 }));

describe('session cookie across redirects', () => {
    test('follows to another host of the same platform with the cookie', async () => {
        target = 'http://web.facebook.com/?_rdr';
        expect(await (await get()).text()).toBe('ok');
        expect(seen).toEqual([
            { host: 'www.facebook.com', cookie },
            { host: 'web.facebook.com', cookie },
        ]);
    });

    test.each(['http://elsewhere.example/', 'http://facebook.com.elsewhere.example/', 'http://notfacebook.com/'])('never takes the cookie to %s', async (location) => {
        target = location;
        await (await get()).text();
        expect(seen.at(-1)).toEqual({ host: new URL(location).host, cookie: null });
    });
});

/** Facebook palsu: `/ajax/dtsg` memberi token kepada siapa saja, seperti aslinya. */
const fakeFacebook = (page: string) => {
    const hosts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        hosts.push(url.hostname);
        return new Response(url.pathname === '/ajax/dtsg/' ? 'for (;;);{"payload":{"token":"ANONTOKEN"}}' : page);
    }) as typeof fetch;
    return hosts;
};

const headers = (value: string) => ({ authorization: 'Bearer k', 'x-gate-config': JSON.stringify({ FACEBOOK_COOKIE: value }) });
const session = (value = cookie) => app.request('/facebook/session', { headers: headers(value) });

describe('facebook session check', () => {
    test('alive only when the page is the signed-in one', async () => {
        fakeFacebook(signedIn);
        const response = await session();
        expect(response.status).toBe(200);
        expect((await response.json()) as any).toEqual({ account: { id: '100012345678901' } });
    });

    test('a signed-out page is a dead session, though /ajax/dtsg still hands out a token', async () => {
        fakeFacebook(signedOut);
        const response = await session();
        expect(response.status).toBe(503);
        expect(((await response.json()) as any).error.message).toContain('signed-out page');
    });

    test('a cookie without c_user cannot post, so it is not alive', async () => {
        fakeFacebook(signedIn);
        expect((await session('xs=SECRETXS')).status).toBe(503);
    });

    test('posting stops before any upload when the page is the signed-out one', async () => {
        const hosts = fakeFacebook(signedOut);
        const response = await app.request('/facebook/post', { method: 'POST', headers: headers(cookie), body: JSON.stringify({ text: 'hi', media: [{ data: Buffer.from('png').toString('base64'), type: 'image/png' }] }) });
        expect(response.status).toBe(503);
        expect(hosts).toEqual(['www.facebook.com']);
    });
});

describe('facebook error 1357001', () => {
    const refused = 'for (;;);{"__ar":1,"error":1357001,"errorSummary":"Login untuk melanjutkan","errorDescription":"Login ke akun Anda."}';
    const fake = () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => new Response(new URL(String(input)).pathname === '/' ? signedIn : refused)) as typeof fetch;
    };
    const post = (media?: unknown[]) => app.request('/facebook/post', { method: 'POST', headers: headers(cookie), body: JSON.stringify({ text: 'hi', media }) });

    test.each([
        ['a text post', undefined],
        ['a photo upload', [{ data: Buffer.from('png').toString('base64'), type: 'image/png' }]],
    ] as const)('%s is a dead session, not "maybe published"', async (_name, media) => {
        fake();
        const response = await post(media as unknown[] | undefined);
        expect(response.status).toBe(503);
        expect(((await response.json()) as any).error.message).toContain('not signed in (error 1357001)');
    });
});
