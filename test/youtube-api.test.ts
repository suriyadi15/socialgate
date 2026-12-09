import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { toJsonFeed } from '../src/feed';
import { apiError, commentItem, getCommentsFeed, getSearchFeed, getVideos, metricsOf, videoItem } from '../src/platforms/youtube-api';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

const video = (id: string, over: object = {}) => ({
    id,
    snippet: { publishedAt: '2026-12-01T03:04:05Z', title: `Banjir #jakarta ${id}`, description: 'isi #banjir', channelId: 'UCabcdefghijklmnopqrstuv', channelTitle: 'Kanal Satu', tags: ['Banjir', 'dua kata'] },
    statistics: { viewCount: '1200', likeCount: '34', commentCount: '5' },
    ...over,
});

const mockApi = (handler: (url: URL) => { status?: number; body: unknown }) => {
    const seen: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(input.toString());
        seen.push(url);
        const { status = 200, body } = handler(url);
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return seen;
};

const withKey = <T>(fn: () => Promise<T>, key = 'KUNCI-1') => runWithEnv({ YOUTUBE_API_KEY: key }, fn);

describe('youtube data api', () => {
    test('videoItem memberi tanggal terbit tepat dan angka yang diberikan saja', () => {
        const item = videoItem(video('aaaaaaaaaaa', { statistics: { viewCount: '9' } }));
        expect(item.published?.toISOString()).toBe('2026-12-01T03:04:05.000Z');
        expect(item.social?.createdAt).toBe('2026-12-01T03:04:05.000Z');
        expect(item.social?.metrics).toEqual({ views: 9, likes: undefined, replies: undefined });
        expect(item.social?.hashtags).toEqual(['jakarta', 'banjir']);
    });

    test('angka tersembunyi atau bukan bilangan bulat tidak dijadikan 0', () => {
        expect(metricsOf({ id: 'x', statistics: { viewCount: 'abc', likeCount: '-1' } })).toEqual({ views: undefined, likes: undefined, replies: undefined });
    });

    test('getVideos mengelompokkan 50 id per panggilan dan menyertakan kunci', async () => {
        const ids = Array.from({ length: 51 }, (_, i) => `v${String(i).padStart(10, '0')}`);
        const seen = mockApi((url) => ({ body: { items: url.searchParams.get('id')!.split(',').map((id) => video(id)) } }));
        const map = await withKey(() => getVideos(ids));
        expect(map.size).toBe(51);
        expect(seen).toHaveLength(2);
        expect(seen[0].searchParams.get('key')).toBe('KUNCI-1');
        expect(seen[0].searchParams.get('part')).toBe('snippet,statistics');
    });

    test('search: urut terbaru, lalu detail video; video yang tak dikembalikan dibuang', async () => {
        const seen = mockApi((url) =>
            url.pathname.endsWith('/search')
                ? { body: { items: [{ id: { videoId: 'aaaaaaaaaaa' } }, { id: { videoId: 'bbbbbbbbbbb' } }] } }
                : { body: { items: [video('aaaaaaaaaaa')] } }
        );
        const feed = await withKey(() => getSearchFeed('banjir jakarta', { lang: 'ID', region: 'id' }));
        expect(feed.items.map((i) => i.social?.postId)).toEqual(['aaaaaaaaaaa']);
        expect(seen[0].searchParams.get('order')).toBe('date');
        expect(seen[0].searchParams.get('q')).toBe('banjir jakarta');
        expect(seen[0].searchParams.get('relevanceLanguage')).toBe('id');
        expect(seen[0].searchParams.get('regionCode')).toBe('ID');
        const json = toJsonFeed(feed, 10) as { items: Array<{ date_published?: string }> };
        expect(json.items[0].date_published).toBe('2026-12-01T03:04:05.000Z');
    });

    test('komentar jadi balasan ke videonya', async () => {
        mockApi(() => ({
            body: {
                items: [
                    { id: 'c1', snippet: { totalReplyCount: 2, topLevelComment: { id: 'c1', snippet: { authorDisplayName: 'Ani', authorChannelId: { value: 'UC1' }, textOriginal: 'Setuju #banjir', likeCount: 4, publishedAt: '2026-12-02T01:00:00Z' } } } },
                    { id: 'rusak', snippet: {} },
                ],
            },
        }));
        const feed = await withKey(() => getCommentsFeed('aaaaaaaaaaa'));
        expect(feed.items).toHaveLength(1);
        const social = feed.items[0].social!;
        expect(social.type).toBe('reply');
        expect(social.refs?.replyTo).toEqual({ id: 'aaaaaaaaaaa' });
        expect(social.metrics).toEqual({ likes: 4, replies: 2 });
        expect(feed.items[0].url).toBe('https://www.youtube.com/watch?v=aaaaaaaaaaa&lc=c1');
        expect(commentItem({ snippet: {} }, 'aaaaaaaaaaa')).toBeUndefined();
    });

    test('komentar dimatikan = feed kosong, bukan galat', async () => {
        mockApi(() => ({ status: 403, body: { error: { code: 403, message: 'disabled comments', errors: [{ reason: 'commentsDisabled' }] } } }));
        const feed = await withKey(() => getCommentsFeed('aaaaaaaaaaa'));
        expect(feed.items).toEqual([]);
    });

    test('kuota habis = 429, kunci buruk = 503, tanpa kunci = 503 sebelum memanggil API', async () => {
        expect(apiError(403, { error: { errors: [{ reason: 'quotaExceeded' }] } }).status).toBe(429);
        expect(apiError(400, { error: { errors: [{ reason: 'keyInvalid' }] } }).status).toBe(503);
        expect(apiError(404, undefined).status).toBe(404);
        let called = false;
        globalThis.fetch = (async () => {
            called = true;
            return new Response('{}');
        }) as unknown as typeof fetch;
        await expect(getSearchFeed('x')).rejects.toMatchObject({ status: 503 });
        expect(called).toBe(false);
    });

    test('galat jaringan tidak membocorkan kunci', async () => {
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            throw new Error(`connect failed ${input.toString()}`);
        }) as unknown as typeof fetch;
        const error = await withKey(() => getSearchFeed('x'), 'RAHASIA-XYZ').catch((e: Error) => e);
        expect((error as Error).message).not.toContain('RAHASIA-XYZ');
    });

    test('rute /youtube/search dan /youtube/comments terdaftar dan dilindungi kunci akses', async () => {
        const app = createApp('secret');
        expect((await app.request('/youtube/search/banjir')).status).toBe(401);
        const noKey = await app.request('/youtube/search/banjir', { headers: { authorization: 'Bearer secret' } });
        expect(noKey.status).toBe(503);
        expect((await app.request('/youtube/comments/not-an-id', { headers: { authorization: 'Bearer secret', 'x-gate-config': '{"YOUTUBE_API_KEY":"k"}' } })).status).toBe(400);
    });
});
