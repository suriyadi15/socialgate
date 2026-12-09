import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { toJsonFeed } from '../src/feed';
import { getAccountFeed, getTagFeed, isPublicAddress, setResolver, splitTarget, textOf, toItem } from '../src/platforms/mastodon';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
    setResolver(undefined);
});

const account = (over: object = {}) => ({ id: '7', acct: 'ani', display_name: 'Ani', followers_count: 120, created_at: '2023-10-01T00:00:00.000Z', ...over });
const status = (over: object = {}) => ({
    id: '100',
    url: 'https://mastodon.example.org/@ani/100',
    created_at: '2026-12-09T03:04:05.000Z',
    content: '<p>Banjir <a href="x" class="hashtag">#<span>jakarta</span></a></p><p>baris dua<br>tiga</p>',
    account: account(),
    replies_count: 2,
    reblogs_count: 3,
    favourites_count: 4,
    quotes_count: 1,
    tags: [{ name: 'Jakarta' }],
    mentions: [{ acct: 'Budi@lain.example' }],
    reblog: null,
    in_reply_to_id: null,
    ...over,
});

const serve = (answers: Record<string, { status?: number; body: unknown }>) => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = input.toString();
        seen.push(url);
        const key = Object.keys(answers).find((k) => url.includes(k));
        const answer = key ? answers[key] : { status: 404, body: {} };
        return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return seen;
};

describe('mastodon', () => {
    test('isPublicAddress: privat, loopback, link-local, CGNAT dan IPv6 lokal ditolak', () => {
        for (const bad of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd12::1', '::ffff:10.0.0.1', 'bukan-ip']) {
            expect(isPublicAddress(bad)).toBe(false);
        }
        for (const good of ['8.8.8.8', '172.32.0.1', '100.63.255.255', '2606:4700::1111', '::ffff:8.8.8.8']) {
            expect(isPublicAddress(good)).toBe(true);
        }
    });

    test('splitTarget: nama@instance, instance harus hostname publik', () => {
        expect(splitTarget('#Banjir@Mastodon.Social', 'tag')).toEqual({ name: 'Banjir', instance: 'mastodon.social' });
        expect(splitTarget('@ani@mastodon.social', 'account')).toEqual({ name: 'ani', instance: 'mastodon.social' });
        for (const bad of ['banjir', 'banjir@', 'banjir@localhost', 'banjir@127.0.0.1', 'banjir@a.local', 'banjir@host.internal', 'banjir@x.com/p', 'banjir@x.com:8080', 'a b@mastodon.social', '@mastodon.social']) {
            expect(() => splitTarget(bad, 'tag')).toThrow();
        }
    });

    test('textOf: paragraf dan baris baru dipertahankan, markup dibuang', () => {
        expect(textOf('<p>a <b>b</b><br>c</p><p>d</p>')).toBe('a b\nc\n\nd');
        expect(textOf(undefined)).toBe('');
    });

    test('post biasa: angka, penulis berinstance, tagar dan sebutan; isi teks polos', () => {
        const item = toItem(status(), 'mastodon.example.org')!;
        const json = toJsonFeed({ title: 't', url: 'u', items: [item] }).items[0] as any;
        expect(json._socialgate).toMatchObject({ platform: 'mastodon', post_id: '100', type: 'post', created_at: '2026-12-09T03:04:05.000Z' });
        expect(json._socialgate.author).toEqual({ id: '7', handle: 'ani@mastodon.example.org', name: 'Ani', followers: 120, created_at: '2023-10-01T00:00:00.000Z' });
        expect(json._socialgate.metrics).toEqual({ likes: 4, replies: 2, reposts: 3, quotes: 1 });
        expect(json._socialgate.hashtags).toEqual(['jakarta']);
        expect(json._socialgate.mentions).toEqual(['budi@lain.example']);
        expect(json.content_html).not.toContain('<a ');
    });

    test('boost = repost sendiri tanpa angka, merujuk aslinya beserta waktunya; balasan merujuk id', () => {
        const original = status({ id: '55', account: account({ id: '9', acct: 'dedi@lain.example' }), created_at: '2026-12-01T08:00:00.000Z' });
        const boost = toItem(status({ id: '200', content: '', reblog: original }), 'mastodon.example.org')!;
        const b = (toJsonFeed({ title: 't', url: 'u', items: [boost] }).items[0] as any)._socialgate;
        expect(b.type).toBe('repost');
        expect(b.metrics).toBeUndefined();
        expect(b.refs).toEqual({ reposted: { id: '55', handle: 'dedi@lain.example', created_at: '2026-12-01T08:00:00.000Z' } });
        const reply = toItem(status({ id: '300', in_reply_to_id: '99' }), 'mastodon.example.org')!;
        const r = (toJsonFeed({ title: 't', url: 'u', items: [reply] }).items[0] as any)._socialgate;
        expect([r.type, r.refs]).toEqual(['reply', { reply_to: { id: '99' } }]);
    });

    test('angka yang tidak ada tidak dijadikan 0; status tanpa id/url/teks dilewati', () => {
        const bare = toItem(status({ favourites_count: undefined, replies_count: 'x', reblogs_count: -1, quotes_count: undefined }), 'a.example.org')!;
        expect((toJsonFeed({ title: 't', url: 'u', items: [bare] }).items[0] as any)._socialgate.metrics).toBeUndefined();
        expect(toItem(status({ content: '' }), 'a.example.org')).toBeUndefined();
        expect(toItem(status({ id: undefined }), 'a.example.org')).toBeUndefined();
        expect(toItem(status({ url: undefined, uri: undefined }), 'a.example.org')).toBeUndefined();
    });

    test('getTagFeed memanggil API publik instance; instance ke alamat privat ditolak sebelum request', async () => {
        setResolver(async () => ['93.184.216.34']);
        const seen = serve({ '/api/v1/timelines/tag/banjir': { body: [status()] } });
        const feed = await getTagFeed('banjir@mastodon.example.org');
        expect(seen[0]).toBe('https://mastodon.example.org/api/v1/timelines/tag/banjir?limit=40');
        expect(feed.items).toHaveLength(1);
        setResolver(async () => ['10.0.0.8']);
        const before = seen.length;
        await expect(getTagFeed('banjir@internal.example.org')).rejects.toMatchObject({ status: 400 });
        setResolver(async () => ['8.8.8.8', '192.168.0.4']); // satu alamat privat saja sudah cukup menolak
        await expect(getTagFeed('banjir@mixed.example.org')).rejects.toMatchObject({ status: 400 });
        setResolver(async () => {
            throw new Error('NXDOMAIN');
        });
        await expect(getTagFeed('banjir@nope.example.org')).rejects.toMatchObject({ status: 404 });
        expect(seen).toHaveLength(before);
    });

    test('getAccountFeed: lookup lalu statuses; galat hulu dipetakan', async () => {
        setResolver(async () => ['93.184.216.34']);
        const seen = serve({ '/accounts/lookup': { body: account({ id: '7', url: 'https://m.example.org/@ani' }) }, '/accounts/7/statuses': { body: [status()] } });
        const feed = await getAccountFeed('ani@m.example.org');
        expect(seen).toEqual(['https://m.example.org/api/v1/accounts/lookup?acct=ani', 'https://m.example.org/api/v1/accounts/7/statuses?limit=40']);
        expect(feed.url).toBe('https://m.example.org/@ani');
        serve({ '/api/v1/timelines/tag/x': { status: 401, body: {} } });
        await expect(getTagFeed('x@m.example.org')).rejects.toMatchObject({ status: 502 });
        serve({ '/api/v1/timelines/tag/x': { status: 404, body: {} } });
        await expect(getTagFeed('x@m.example.org')).rejects.toMatchObject({ status: 404 });
        serve({ '/api/v1/timelines/tag/x': { status: 429, body: {} } });
        await expect(getTagFeed('x@m.example.org')).rejects.toMatchObject({ status: 429 });
    });

    test('rute terdaftar dan dilindungi kunci akses', async () => {
        const app = createApp('secret');
        expect((await app.request('/mastodon/tag/banjir%40mastodon.social')).status).toBe(401);
        expect((await app.request('/mastodon/tag/banjir', { headers: { authorization: 'Bearer secret' } })).status).toBe(400);
        expect((await app.request('/mastodon/user/x%40localhost', { headers: { authorization: 'Bearer secret' } })).status).toBe(400);
    });
});
