import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createApp } from '../src/app';
import { requestWithin } from '../src/http';
import { facebookPostUrl, isFacebookHost } from '../src/platforms/post-url';

const app = createApp('k');
const headers = { authorization: 'Bearer k', 'cache-control': 'no-cache' };
const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url)).text();

/** Answers fetch from a table of URL -> response; any other URL fails the test. Records the URLs asked. */
const fakeFetch = (routes: Record<string, () => Response | Promise<Response>>) => {
    const asked: string[] = [];
    const spy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : input.toString();
        asked.push(url);
        const route = routes[url];
        if (!route) {
            throw new Error(`unexpected fetch ${url}`);
        }
        return route();
    }) as typeof fetch);
    return { asked, spy };
};
const html = async (name: string) => new Response(await fixture(name), { status: 200, headers: { 'content-type': 'text/html' } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

afterEach(() => {
    (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe('facebook post url', () => {
    test.each([
        ['https://www.facebook.com/NASA/posts/pfbid02ukdz3ynYMM3xkYupKASQGyN8AQrUgMTNcZbZD?__cft__=x#y', 'https://www.facebook.com/NASA/posts/pfbid02ukdz3ynYMM3xkYupKASQGyN8AQrUgMTNcZbZD/'],
        ['https://web.facebook.com/NASA/posts/1707142210781148', 'https://www.facebook.com/NASA/posts/1707142210781148/'],
        ['https://m.facebook.com/permalink.php?story_fbid=1707142210781148&id=100044561550831&ref=x', 'https://www.facebook.com/permalink.php?story_fbid=1707142210781148&id=100044561550831'],
        ['https://www.facebook.com/story.php?story_fbid=pfbid0abcdefghijklmnop&id=100044561550831', 'https://www.facebook.com/story.php?story_fbid=pfbid0abcdefghijklmnop&id=100044561550831'],
        ['https://www.facebook.com/watch?v=1196498732708107', 'https://www.facebook.com/watch/?v=1196498732708107'],
        ['https://www.facebook.com/watch/?v=1196498732708107&t=3', 'https://www.facebook.com/watch/?v=1196498732708107'],
        ['https://facebook.com/reel/1196498732708107', 'https://www.facebook.com/reel/1196498732708107/'],
        ['https://www.facebook.com/NASA/videos/1196498732708107/', 'https://www.facebook.com/NASA/videos/1196498732708107/'],
        ['https://www.facebook.com/NASA/videos/whats-up/1196498732708107/', 'https://www.facebook.com/NASA/videos/whats-up/1196498732708107/'],
        ['https://www.facebook.com/photo/?fbid=123456789', 'https://www.facebook.com/photo/?fbid=123456789'],
        ['https://www.facebook.com/groups/613870175328566/posts/1234567890/', 'https://www.facebook.com/groups/613870175328566/posts/1234567890/'],
        ['https://www.facebook.com/groups/somegroup/permalink/1234567890/', 'https://www.facebook.com/groups/somegroup/permalink/1234567890/'],
        ['https://www.facebook.com/share/p/1AbCdEfGhJ/', 'https://www.facebook.com/share/p/1AbCdEfGhJ/'],
        ['https://www.facebook.com/share/r/1AbCdEfGhJ', 'https://www.facebook.com/share/r/1AbCdEfGhJ/'],
        ['https://fb.watch/abcDEF123_/', 'https://fb.watch/abcDEF123_/'],
    ])('accepts %s', (raw, expected) => {
        expect(facebookPostUrl(raw)).toBe(expected);
    });
    test.each([
        ['another host', 'https://evil.example/NASA/posts/1'],
        ['a look-alike host', 'https://facebook.com.evil.example/NASA/posts/1'],
        ['an internal address', 'http://169.254.169.254/latest/meta-data'],
        ['credentials in the url', 'https://user:pass@www.facebook.com/NASA/posts/1'],
        ['a port', 'https://www.facebook.com:8443/NASA/posts/1'],
        ['another scheme', 'file:///etc/passwd'],
        ['the login page', 'https://www.facebook.com/login.php'],
        ['a profile', 'https://www.facebook.com/NASA'],
        ['a permalink without owner', 'https://www.facebook.com/permalink.php?story_fbid=1'],
        ['the sharer', 'https://www.facebook.com/sharer/sharer.php?u=https://evil.example'],
        ['not a url', 'nope'],
    ])('rejects %s', (_name, raw) => {
        expect(() => facebookPostUrl(raw)).toThrow();
    });
    test('hosts redirects may reach', () => {
        expect(isFacebookHost('web.facebook.com')).toBe(true);
        expect(isFacebookHost('fb.watch')).toBe(true);
        expect(isFacebookHost('lookaside.fbsbx.com')).toBe(false);
        expect(isFacebookHost('facebook.com.evil.example')).toBe(false);
    });
});

describe('redirects stay on the platform', () => {
    test('a redirect within the hosts is followed', async () => {
        const { asked } = fakeFetch({
            'https://www.facebook.com/reel/1/': () => redirect('https://web.facebook.com/reel/1/?_rdc=1'),
            'https://web.facebook.com/reel/1/?_rdc=1': () => new Response('ok'),
        });
        const { url } = await requestWithin('https://www.facebook.com/reel/1/', isFacebookHost);
        expect(url).toBe('https://web.facebook.com/reel/1/?_rdc=1');
        expect(asked).toHaveLength(2);
    });
    test('a redirect to another host is refused before it is fetched', async () => {
        const { asked } = fakeFetch({ 'https://fb.watch/abcd/': () => redirect('http://169.254.169.254/latest') });
        await expect(requestWithin('https://fb.watch/abcd/', isFacebookHost)).rejects.toThrow('not a host of this platform');
        expect(asked).toEqual(['https://fb.watch/abcd/']);
    });
    test('a redirect loop ends', async () => {
        fakeFetch({ 'https://www.facebook.com/a': () => redirect('/a') });
        await expect(requestWithin('https://www.facebook.com/a', isFacebookHost, { retries: 0 })).rejects.toThrow('Too many redirects');
    });
});

describe('facebook post by link', () => {
    const path = (link: string) => `/facebook/post/${encodeURIComponent(link)}`;

    test('another host is 400 without any fetch', async () => {
        const { asked } = fakeFetch({});
        expect((await app.request(path('https://evil.example/a/posts/1'), { headers })).status).toBe(400);
        expect(asked).toEqual([]);
    });
    test('a redirect off Facebook is refused before it is fetched', async () => {
        const { asked } = fakeFetch({ 'https://fb.watch/abcd/': () => redirect('http://169.254.169.254/latest') });
        expect((await app.request(path('https://fb.watch/abcd/'), { headers })).status).toBe(400);
        expect(asked).toEqual(['https://fb.watch/abcd/']);
    });
    test('a share link is followed to the post and the cookie is sent', async () => {
        const { spy } = fakeFetch({
            'https://www.facebook.com/share/p/1AbCdEfGhJ/': () => redirect('https://web.facebook.com/examplepage/posts/1/'),
            'https://web.facebook.com/examplepage/posts/1/': () => html('facebook-og.html'),
        });
        const response = await app.request(path('https://www.facebook.com/share/p/1AbCdEfGhJ'), {
            headers: { ...headers, 'x-gate-config': JSON.stringify({ FACEBOOK_COOKIE: 'c_user=1; xs=2' }) },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ id: '1', text: 'Only the open graph text' });
        expect((spy.mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers.cookie).toBe('c_user=1; xs=2');
    });
    test('the login page is 503', async () => {
        fakeFetch({
            'https://www.facebook.com/a/posts/1/': () => redirect('https://www.facebook.com/login/?next=x'),
            'https://www.facebook.com/login/?next=x': () => html('facebook-login.html'),
        });
        expect((await app.request(path('https://www.facebook.com/a/posts/1'), { headers })).status).toBe(503);
    });
    test('a login wall is not a post', async () => {
        fakeFetch({ 'https://www.facebook.com/a/posts/1/': () => html('facebook-login.html') });
        expect((await app.request(path('https://www.facebook.com/a/posts/1'), { headers })).status).toBe(503);
    });
});

describe('removed feed routes', () => {
    test.each(['/facebook/read', '/instagram/read', '/instagram/p/DgdXP7MBPFz', '/instagram/reel/DgdXP7MBPFz'])('%s is 404', async (route) => {
        expect((await app.request(route, { headers })).status).toBe(404);
    });
});
