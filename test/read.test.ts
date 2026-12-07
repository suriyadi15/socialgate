import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createApp } from '../src/app';
import { requestWithin } from '../src/http';
import { facebookPostItem } from '../src/platforms/facebook';
import { instagramPostItem } from '../src/platforms/instagram';
import { facebookPostUrl, instagramShortcode, isFacebookHost, openGraph } from '../src/platforms/post-url';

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

describe('instagram post url', () => {
    test.each([
        ['https://www.instagram.com/p/DgdXP7MBPFz/', 'DgdXP7MBPFz'],
        ['https://instagram.com/reel/DgdXP7MBPFz?igsh=abc', 'DgdXP7MBPFz'],
        ['https://www.instagram.com/reels/DgdXP7MBPFz/', 'DgdXP7MBPFz'],
        ['https://www.instagram.com/tv/DgdXP7MBPFz/', 'DgdXP7MBPFz'],
        ['https://www.instagram.com/instagram/reel/DgdXP7MBPFz/', 'DgdXP7MBPFz'],
    ])('accepts %s', (raw, expected) => {
        expect(instagramShortcode(raw)).toBe(expected);
    });
    test.each([
        ['another host', 'https://instagram.com.evil.example/p/DgdXP7MBPFz/'],
        ['a profile', 'https://www.instagram.com/instagram/'],
        ['stories', 'https://www.instagram.com/stories/instagram/123/'],
        ['a bad code', 'https://www.instagram.com/p/a$b/'],
    ])('rejects %s', (_name, raw) => {
        expect(() => instagramShortcode(raw)).toThrow();
    });
});

describe('open graph', () => {
    test('decodes entities and keeps the first tag', () => {
        expect(openGraph('<meta property="og:title" content="A &amp; B &#x1f92f; &quot;q&quot;"><meta property="og:title" content="second">')).toEqual({ title: 'A & B 🤯 "q"' });
    });
});

describe('facebook post page', () => {
    test('a post: the embedded story, not the comments after it', async () => {
        const item = facebookPostItem(await fixture('facebook-post.html'), 'https://www.facebook.com/x/posts/1/')!;
        expect(item.url).toBe('https://www.facebook.com/examplepage/posts/pfbid0ExampleExampleExampleExample');
        expect(item.author).toBe('Example Page');
        expect(item.title).toBe('Hello <world> & friends');
        expect(item.contentHtml).toContain('Second line');
        expect(item.published?.toISOString()).toBe('2026-12-03T21:05:57.000Z');
    });
    test('a reel: its creation story', async () => {
        const item = facebookPostItem(await fixture('facebook-reel.html'), 'https://www.facebook.com/reel/1/')!;
        expect(item).toMatchObject({ title: 'A reel caption', author: 'Reel Owner', url: 'https://www.facebook.com/reel/1196498732708107' });
        expect(item.published?.toISOString()).toBe('2026-12-01T20:01:47.000Z');
    });
    test('a video page: the creation story inside the video', async () => {
        const item = facebookPostItem(await fixture('facebook-video.html'), 'https://www.facebook.com/watch/?v=1')!;
        expect(item).toMatchObject({ title: 'A video description', author: 'Video Owner', url: 'https://www.facebook.com/owner/videos/1196498732708107/' });
        expect(item.published).toBeDefined();
    });
    test('only og tags: their text', async () => {
        const item = facebookPostItem(await fixture('facebook-og.html'), 'https://www.facebook.com/x/posts/1/')!;
        expect(item).toMatchObject({ title: 'Only the open graph text', author: 'Example Page', url: 'https://www.facebook.com/examplepage/posts/1/' });
    });
    test('a login wall is no post', async () => {
        expect(facebookPostItem(await fixture('facebook-login.html'), 'https://www.facebook.com/x/posts/1/')).toBeUndefined();
    });
});

describe('instagram post page', () => {
    test('the embedded media of the code, not another post on the page', async () => {
        const item = instagramPostItem(await fixture('instagram-post.html'), 'DgdXP7MBPFz')!;
        expect(item).toMatchObject({ url: 'https://www.instagram.com/p/DgdXP7MBPFz/', title: 'A caption', author: 'exampleuser' });
        expect(item.contentHtml).toContain('#tag');
        expect(item.contentHtml).toContain('big.jpg');
        expect(item.published?.toISOString()).toBe('2026-12-02T20:01:03.000Z');
    });
    test('a post type the feed renderer does not know still gives the caption', async () => {
        expect(instagramPostItem(await fixture('instagram-odd.html'), 'DgdXP7MBPF1')).toMatchObject({ title: 'A caption', author: 'exampleuser' });
    });
    test('only og tags: author, date and caption from og:description', async () => {
        const item = instagramPostItem(await fixture('instagram-og.html'), 'DgdXP7MBPFz')!;
        expect(item).toMatchObject({ author: 'exampleuser', title: 'Caption from tags 🤯' });
        expect(item.contentHtml).toContain('line two');
        expect(item.published?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    });
    test('an empty page is no post', async () => {
        expect(instagramPostItem(await fixture('instagram-empty.html'), 'DgdXP7MBPFz')).toBeUndefined();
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

describe('read routes', () => {
    test('/facebook/read follows the regional redirect and answers one item', async () => {
        fakeFetch({
            'https://www.facebook.com/examplepage/posts/pfbid0ExampleExampleExampleExample/': () => redirect('https://web.facebook.com/examplepage/posts/pfbid0ExampleExampleExampleExample/?_rdc=1&_rdr'),
            'https://web.facebook.com/examplepage/posts/pfbid0ExampleExampleExampleExample/?_rdc=1&_rdr': () => html('facebook-post.html'),
        });
        const response = await app.request(`/facebook/read?url=${encodeURIComponent('https://www.facebook.com/examplepage/posts/pfbid0ExampleExampleExampleExample?ref=x')}`, { headers });
        expect(response.status).toBe(200);
        const feed: any = await response.json();
        expect(feed.items).toHaveLength(1);
        expect(feed.items[0]).toMatchObject({ authors: [{ name: 'Example Page' }], date_published: '2026-12-03T21:05:57.000Z', title: 'Hello <world> & friends' });
    });
    test('/facebook/read sends the cookie of X-Gate-Config', async () => {
        const { spy } = fakeFetch({ 'https://www.facebook.com/reel/1196498732708107/': () => html('facebook-reel.html') });
        const response = await app.request(`/facebook/read?url=${encodeURIComponent('https://www.facebook.com/reel/1196498732708107')}`, {
            headers: { ...headers, 'x-gate-config': JSON.stringify({ FACEBOOK_COOKIE: 'c_user=1; xs=2' }) },
        });
        expect(response.status).toBe(200);
        expect((spy.mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers.cookie).toBe('c_user=1; xs=2');
    });
    test('/facebook/read: another host is 400 without any fetch', async () => {
        const { asked } = fakeFetch({});
        const response = await app.request(`/facebook/read?url=${encodeURIComponent('https://evil.example/a/posts/1')}`, { headers });
        expect(response.status).toBe(400);
        expect(asked).toEqual([]);
        expect((await app.request('/facebook/read', { headers })).status).toBe(400);
    });
    test('/facebook/read: a redirect to the login page is 503', async () => {
        fakeFetch({
            'https://www.facebook.com/a/posts/1/': () => redirect('https://www.facebook.com/login/?next=x'),
            'https://www.facebook.com/login/?next=x': () => html('facebook-login.html'),
        });
        const response = await app.request(`/facebook/read?url=${encodeURIComponent('https://www.facebook.com/a/posts/1')}`, { headers });
        expect(response.status).toBe(503);
    });
    test('/facebook/read: a page without the post is 503 without a cookie', async () => {
        fakeFetch({ 'https://www.facebook.com/a/posts/1/': () => html('facebook-login.html') });
        const response = await app.request(`/facebook/read?url=${encodeURIComponent('https://www.facebook.com/a/posts/1')}`, { headers });
        expect(response.status).toBe(503);
    });
    test('/instagram/p/:code, /instagram/reel/:code and /instagram/read answer the post', async () => {
        fakeFetch({ 'https://www.instagram.com/p/DgdXP7MBPFz/': () => html('instagram-post.html') });
        for (const path of ['/instagram/p/DgdXP7MBPFz', '/instagram/reel/DgdXP7MBPFz', `/instagram/read?url=${encodeURIComponent('https://www.instagram.com/reel/DgdXP7MBPFz/?igsh=x')}`]) {
            // oxlint-disable-next-line no-await-in-loop
            const response = await app.request(path, { headers });
            expect(response.status).toBe(200);
            // oxlint-disable-next-line no-await-in-loop
            const feed: any = await response.json();
            expect(feed.items).toHaveLength(1);
            expect(feed.items[0]).toMatchObject({ url: 'https://www.instagram.com/p/DgdXP7MBPFz/', authors: [{ name: 'exampleuser' }] });
        }
    });
    test('/instagram/read: another host is 400, a bad code is 400', async () => {
        const { asked } = fakeFetch({});
        expect((await app.request(`/instagram/read?url=${encodeURIComponent('https://evil.example/p/DgdXP7MBPFz/')}`, { headers })).status).toBe(400);
        expect((await app.request('/instagram/p/a.b', { headers })).status).toBe(400);
        expect(asked).toEqual([]);
    });
    test('/instagram/p/:code: the login page is 503, an empty page is 404', async () => {
        fakeFetch({
            'https://www.instagram.com/p/DgdXP7MBPFz/': () => redirect('https://www.instagram.com/accounts/login/?next=%2Fp%2FDgdXP7MBPFz%2F'),
            'https://www.instagram.com/accounts/login/?next=%2Fp%2FDgdXP7MBPFz%2F': () => html('instagram-empty.html'),
            'https://www.instagram.com/p/DgdXP7MBPF0/': () => html('instagram-empty.html'),
        });
        expect((await app.request('/instagram/p/DgdXP7MBPFz', { headers })).status).toBe(503);
        expect((await app.request('/instagram/p/DgdXP7MBPF0', { headers })).status).toBe(404);
    });
});
