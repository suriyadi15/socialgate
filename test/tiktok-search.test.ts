import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { toJsonFeed } from '../src/feed';
import { getSearchFeed, getTagFeed, searchItemToItem } from '../src/platforms/tiktok-search';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

const video = (id: string, over: object = {}) => ({
    id,
    desc: 'Banjir bandang #banjir @bnpb\nbaris dua',
    createTime: 1796615047,
    author: { id: '678', uniqueId: 'berita_id', nickname: 'Berita ID', verified: true },
    authorStats: { followerCount: 12600000 },
    stats: { diggCount: 60700, commentCount: 8149, shareCount: 3790, playCount: 1500000, collectCount: 2141 },
    textExtra: [{ hashtagName: 'Banjir' }, { hashtagName: 'Jakarta' }],
    video: { cover: 'https://p16.example/cover.jpg' },
    ...over,
});
const ID1 = '7716402834593385734';
const ID2 = '7716402834593385735';
const ID3 = '7716402834593385736';
const json = (item: object) => (toJsonFeed({ title: 't', url: 'u', items: [item as never] }).items[0] as any);

const serve = (answers: Array<{ match: string; body: unknown; status?: number; headers?: Record<string, string> }>) => {
    const seen: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(input.toString());
        seen.push(url);
        const answer = answers.find((a) => url.pathname.includes(a.match));
        return new Response(JSON.stringify(answer ? answer.body : {}), { status: answer?.status ?? 200, headers: { 'content-type': 'application/json', ...answer?.headers } });
    }) as unknown as typeof fetch;
    return seen;
};
const withCookie = <T>(fn: () => Promise<T>) => runWithEnv({ TIKTOK_COOKIE: 'sessionid=abc; msToken=xyz' }, fn);

describe('tiktok search', () => {
    test('item: statistik, penulis berpengikut, tagar dari teks dan textExtra tanpa duplikat', () => {
        const item = json(searchItemToItem(video(ID1))!);
        expect(item.url).toBe(`https://www.tiktok.com/@berita_id/video/${ID1}`);
        expect(item.date_published).toBe('2026-12-07T03:44:07.000Z');
        const s = item._socialgate;
        expect(s).toMatchObject({ platform: 'tiktok', post_id: ID1, type: 'post' });
        expect(s.author).toEqual({ id: '678', handle: 'berita_id', name: 'Berita ID', followers: 12600000, verified: true });
        expect(s.metrics).toEqual({ likes: 60700, replies: 8149, reposts: 3790, views: 1500000 });
        expect(s.hashtags).toEqual(['banjir', 'jakarta']);
        expect(s.mentions).toEqual(['bnpb']);
        expect(item.title).toBe('Banjir bandang #banjir @bnpb');
    });

    test('angka yang tak diberikan tidak jadi 0; id atau penulis tak sah dilewati', () => {
        const bare = json(searchItemToItem(video(ID1, { stats: { diggCount: 'x', commentCount: -1 }, authorStats: undefined }))!);
        expect(bare._socialgate.metrics).toBeUndefined();
        expect(bare._socialgate.author.followers).toBeUndefined();
        const strings = json(searchItemToItem(video(ID1, { stats: undefined, statsV2: { diggCount: '5', playCount: '9' } }))!);
        expect(strings._socialgate.metrics).toEqual({ likes: 5, views: 9 });
        expect(searchItemToItem(video('abc'))).toBeUndefined();
        expect(searchItemToItem(video(ID1, { author: {} }))).toBeUndefined();
        expect(searchItemToItem(undefined)).toBeUndefined();
        const noTime = json(searchItemToItem(video(ID1, { createTime: undefined }))!);
        expect(noTime._socialgate.created_at).toBe(new Date(Number(BigInt(ID1) >> 32n) * 1000).toISOString()); // dari id video
    });

    test('pencarian: halaman kedua memakai search_id halaman pertama; duplikat dibuang; cookie dikirim', async () => {
        const pages = [
            { status_code: 0, item_list: [video(ID1), video(ID2)], has_more: 1, cursor: 2, extra: { logid: 'LOG123' } },
            { status_code: 0, item_list: [video(ID2), video(ID3)], has_more: 0, cursor: 4 },
        ];
        const urls: URL[] = [];
        const headers: Array<string | null> = [];
        let n = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            urls.push(new URL(input.toString()));
            headers.push(new Headers(init?.headers).get('cookie'));
            return new Response(JSON.stringify(pages[n++]), { status: 200 });
        }) as unknown as typeof fetch;
        const feed = await withCookie(() => getSearchFeed('banjir jakarta'));
        expect(feed.items.map((i) => i.social?.postId)).toEqual([ID1, ID2, ID3]);
        expect(urls).toHaveLength(2);
        expect(urls[0].searchParams.get('keyword')).toBe('banjir jakarta');
        expect(urls[0].searchParams.get('offset')).toBe('0');
        expect(urls[0].searchParams.has('search_id')).toBe(false);
        expect([urls[1].searchParams.get('offset'), urls[1].searchParams.get('search_id')]).toEqual(['2', 'LOG123']);
        expect(headers.every((h) => h === 'sessionid=abc; msToken=xyz')).toBe(true);
    });

    test('tagar: detail untuk id tantangan lalu daftar video; tag tak ada = 404', async () => {
        const seen = serve([
            { match: 'challenge/detail', body: { status_code: 0, challengeInfo: { challenge: { id: '17897735' } } } },
            { match: 'challenge/item_list', body: { status_code: 0, itemList: [video(ID1)] } },
        ]);
        const feed = await withCookie(() => getTagFeed('#Banjir'));
        expect(feed.items).toHaveLength(1);
        expect(seen[0].searchParams.get('challengeName')).toBe('Banjir');
        expect(seen[1].searchParams.get('challengeID')).toBe('17897735');
        serve([{ match: 'challenge/detail', body: { status_code: 0, challengeInfo: {} } }]);
        await expect(withCookie(() => getTagFeed('tidakada'))).rejects.toMatchObject({ status: 404 });
    });

    test('galat: tanpa cookie 503, sesi ditolak 503, captcha 503 (tidak diakali), kode API 502, 429', async () => {
        await expect(getSearchFeed('banjir')).rejects.toMatchObject({ status: 503 });
        serve([{ match: 'search', body: {}, status: 403 }]);
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toMatchObject({ status: 503 });
        serve([{ match: 'search', body: { status_code: 0, verify_event: { type: 'captcha' } } }]);
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toThrow(/verification/);
        serve([{ match: 'search', body: { status_code: 2483, status_msg: 'x' } }]);
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toMatchObject({ status: 502 });
        serve([{ match: 'search', body: {}, status: 429 }]);
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toMatchObject({ status: 429 });
        // captcha: badan kosong dan tantangan di header (kejadian nyata); dilaporkan sebagai perlu verifikasi, tidak diakali
        serve([{ match: 'search', body: null, headers: { 'bdturing-verify': '{"code":"10000","type":"verify","subtype":"whirl"}' } }]);
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toMatchObject({ status: 503 });
        serve([{ match: 'challenge/detail', body: {}, headers: { 'x-vc-bdturing-parameters': '{"code":"10000"}' } }]);
        await expect(withCookie(() => getTagFeed('banjir'))).rejects.toThrow(/verification/);
        serve([{ match: 'search', body: null }]); // jawaban kosong tanpa header: bukan TypeError, dilaporkan 429
        await expect(withCookie(() => getSearchFeed('banjir'))).rejects.toMatchObject({ status: 429 });
    });

    test('masukan tak sah ditolak sebelum memanggil TikTok; rute terdaftar dan dilindungi', async () => {
        let called = false;
        globalThis.fetch = (async () => {
            called = true;
            return new Response('{}');
        }) as unknown as typeof fetch;
        await expect(withCookie(() => getSearchFeed('a\nb'))).rejects.toMatchObject({ status: 400 });
        await expect(withCookie(() => getSearchFeed(' '))).rejects.toMatchObject({ status: 400 });
        await expect(withCookie(() => getTagFeed('dua kata'))).rejects.toMatchObject({ status: 400 });
        expect(called).toBe(false);
        const app = createApp('secret');
        expect((await app.request('/tiktok/search/banjir')).status).toBe(401);
        expect((await app.request('/tiktok/tag/banjir')).status).toBe(401);
        expect((await app.request('/tiktok/search/banjir', { headers: { authorization: 'Bearer secret' } })).status).toBe(503);
    });
});
