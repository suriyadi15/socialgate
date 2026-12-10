import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { toJsonFeed } from '../src/feed';
import { getCommentsFeed } from '../src/platforms/tiktok-search';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

const VIDEO = '7717343704775789845';
const comment = (cid: string, over: object = {}) => ({
    cid,
    text: 'Ini bantahan, videonya salah #hoaks @detikcom',
    create_time: 1796692800,
    user: { uid: '789', unique_id: 'warga_jkt', nickname: 'Warga Jkt', verified: false },
    digg_count: 42,
    reply_comment_total: 3,
    ...over,
});
const json = (item: object) => (toJsonFeed({ title: 't', url: 'u', items: [item as never] }).items[0] as any);

const serve = (answers: Array<{ body: unknown; status?: number; headers?: Record<string, string> }>) => {
    const seen: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(input.toString());
        seen.push(url);
        const answer = answers.find((a) => url.pathname.includes('comment/list'));
        return new Response(answer && answer.body !== null ? JSON.stringify(answer.body) : '', { status: answer?.status ?? 200, headers: { 'content-type': 'application/json', ...answer?.headers } });
    }) as unknown as typeof fetch;
    return seen;
};
const withCookie = <T>(fn: () => Promise<T>) => runWithEnv({ TIKTOK_COOKIE: 'sessionid=abc; msToken=xyz' }, fn);

describe('tiktok comments', () => {
    test('komentar: balasan dengan penulis, suka, jumlah balasan, tagar, sebutan, dan rujukan video', async () => {
        serve([{ body: { status_code: 0, comments: [comment('111'), comment('112', { text: 'tanpa angka', digg_count: 'x', reply_comment_total: 'y' })] } }]);
        const feed = await withCookie(() => getCommentsFeed(VIDEO));
        expect(feed.items).toHaveLength(2);
        const first = json(feed.items[0]);
        expect(first.url).toBe(`https://www.tiktok.com/@warga_jkt/video/${VIDEO}#comment-111`);
        const s = first._socialgate;
        expect(s).toMatchObject({ platform: 'tiktok', post_id: '111', type: 'reply', created_at: '2026-12-08T01:20:00.000Z' });
        expect(s.author).toEqual({ id: '789', handle: 'warga_jkt', name: 'Warga Jkt', verified: false });
        expect(s.metrics).toEqual({ likes: 42, replies: 3 });
        expect(s.refs).toEqual({ reply_to: { id: VIDEO } });
        expect(s.hashtags).toEqual(['hoaks']);
        expect(s.mentions).toEqual(['detikcom']);
        const bare = json(feed.items[1]);
        expect(bare._socialgate.metrics).toBeUndefined();
    });

    test('duplikat dan komentar tanpa id/teks dibuang; angka tak sah tidak jadi 0', async () => {
        serve([{ body: { status_code: 0, comments: [comment('111'), comment('111', { text: 'salin' }), { cid: '112' }, { cid: '113', text: '' }, comment('114', { digg_count: 'x', create_time: 'bukan angka' })] } }]);
        const feed = await withCookie(() => getCommentsFeed(VIDEO));
        expect(feed.items.map((i) => i.social?.postId)).toEqual(['111', '114']);
        const last = json(feed.items[1]);
        expect(last._socialgate.metrics).toEqual({ replies: 3 }); // angka tak sah dibuang, yang sah tetap
        expect(last._socialgate.created_at).toBeUndefined();
    });

    test('masukan: id video atau URL; id tak sah ditolak sebelum memanggil TikTok; rute terdaftar', async () => {
        const seen = serve([{ body: { status_code: 0, comments: [comment('111')] } }]);
        await withCookie(() => getCommentsFeed(`https://www.tiktok.com/@detikcom/video/${VIDEO}`));
        expect(seen[0].searchParams.get('aweme_id')).toBe(VIDEO);
        let called = false;
        globalThis.fetch = (async () => {
            called = true;
            return new Response('{}');
        }) as unknown as typeof fetch;
        await expect(withCookie(() => getCommentsFeed('bukan-id'))).rejects.toMatchObject({ status: 400 });
        expect(called).toBe(false);
        const app = createApp('secret');
        expect((await app.request(`/tiktok/comments/${VIDEO}`)).status).toBe(401);
        expect((await app.request(`/tiktok/comments/${VIDEO}`, { headers: { authorization: 'Bearer secret' } })).status).toBe(503);
    });

    test('galat: tanpa cookie 503, captcha 503 (tidak diakali), kode API 502, jawaban kosong 429', async () => {
        await expect(getCommentsFeed(VIDEO)).rejects.toMatchObject({ status: 503 });
        serve([{ body: null, headers: { 'bdturing-verify': '{"code":"10000","type":"verify","subtype":"whirl"}' } }]);
        await expect(withCookie(() => getCommentsFeed(VIDEO))).rejects.toMatchObject({ status: 503 });
        serve([{ body: { status_code: 2483, status_msg: 'x' } }]);
        await expect(withCookie(() => getCommentsFeed(VIDEO))).rejects.toMatchObject({ status: 502 });
        serve([{ body: null }]);
        await expect(withCookie(() => getCommentsFeed(VIDEO))).rejects.toMatchObject({ status: 429 });
    });
});
