import { describe, expect, test } from 'bun:test';
import { load } from 'cheerio';

import { createApp } from '../src/app';
import { toJsonFeed } from '../src/feed';
import { commentItem as facebookComment, commentNodes } from '../src/platforms/facebook';
import { commentItem as instagramComment } from '../src/platforms/instagram';

const json = (item: object | undefined) => (toJsonFeed({ title: 't', url: 'u', items: item ? [item as never] : [] }).items[0] as any)?._socialgate;

describe('instagram comments', () => {
    test('komentar jadi balasan ke id media post; angka hanya bila bilangan', () => {
        const item = instagramComment({ pk: 1800, text: 'Keren #foto @ani_k', created_at_utc: 1796854591, comment_like_count: 30, child_comment_count: 3, user: { pk: 7, username: 'Budi', full_name: 'Budi S', is_verified: false } }, 'Df147tCiAyB', '4032379434794749057')!;
        expect(item.url).toBe('https://www.instagram.com/p/Df147tCiAyB/c/1800/');
        expect(json(item)).toMatchObject({ platform: 'instagram', post_id: '1800', type: 'reply', created_at: '2026-12-09T22:16:31.000Z' });
        expect(json(item).refs).toEqual({ reply_to: { id: '4032379434794749057' } });
        expect(json(item).metrics).toEqual({ likes: 30, replies: 3 });
        expect(json(item).author).toEqual({ id: '7', handle: 'Budi', name: 'Budi S', verified: false });
        expect(json(item).hashtags).toEqual(['foto']);
        expect(json(item).mentions).toEqual(['ani_k']);
        const bare = instagramComment({ pk: 1, text: 'x', comment_like_count: 'x', child_comment_count: null, user: {} }, 'C', '1')!;
        expect(json(bare).metrics).toBeUndefined(); // tak diberikan: bukan 0
    });

    test('tanpa id atau teks dilewati', () => {
        expect(instagramComment({ text: 'x' }, 'C', '1')).toBeUndefined();
        expect(instagramComment({ pk: 1, text: '' }, 'C', '1')).toBeUndefined();
        expect(instagramComment(undefined, 'C', '1')).toBeUndefined();
    });
});

const page = (...payloads: object[]) => load(`<html>${payloads.map((p) => `<script type="application/json">${JSON.stringify(p)}</script>`).join('')}</html>`);
const comment = (over: object = {}) => ({ __typename: 'Comment', legacy_fbid: '111', depth: 0, body: { text: 'Masih jauh #banjir' }, author: { id: '9', name: 'Ani', url: 'https://www.facebook.com/ani.k' }, created_time: 1796854591, feedback: { replies_fields: { total_count: 2 } }, ...over });

describe('facebook comments', () => {
    test('salinan komentar yang sama digabung; salinan berteks menang dan kedalaman dari salinan mana pun dipertahankan', () => {
        const $ = page({ a: { x: comment() }, b: [{ __typename: 'Comment', legacy_fbid: '111', body: null }] }, { c: comment({ legacy_fbid: '222', depth: undefined, body: { text: 'dua' } }) }, { d: { __typename: 'Comment', body: { text: 'tanpa id' } } });
        const nodes = commentNodes($);
        expect(nodes.map((n) => n.legacy_fbid).toSorted()).toEqual(['111', '222']);
        const a = nodes.find((n) => n.legacy_fbid === '111')!;
        expect([a.body?.text, a.depth]).toEqual(['Masih jauh #banjir', 0]);
        // salinan parsial yang datang lebih dulu tidak menghapus teks
        const reversed = commentNodes(page({ b: { __typename: 'Comment', legacy_fbid: '5', depth: 1 } }, { a: comment({ legacy_fbid: '5', depth: undefined }) }));
        expect([reversed[0].body?.text, reversed[0].depth]).toEqual(['Masih jauh #banjir', 1]);
    });

    test('item: balasan ke post, penulis dari url profil, jumlah balasan; tanpa likes karangan', () => {
        const item = facebookComment(comment(), 'https://www.facebook.com/detikcom/posts/pfbid0abc', '1739528121549763')!;
        expect(item.url).toBe('https://www.facebook.com/detikcom/posts/pfbid0abc?comment_id=111');
        const s = json(item);
        expect(s).toMatchObject({ platform: 'facebook', post_id: '111', type: 'reply', created_at: '2026-12-09T22:16:31.000Z' });
        expect(s.refs).toEqual({ reply_to: { id: '1739528121549763' } });
        expect(s.author).toEqual({ id: '9', handle: 'ani.k', name: 'Ani' });
        expect(s.metrics).toEqual({ replies: 2 });
        expect(s.hashtags).toEqual(['banjir']);
        const noCount = facebookComment(comment({ feedback: {} }), 'https://www.facebook.com/p?x=1', '1')!;
        expect(json(noCount).metrics).toBeUndefined();
        expect(noCount.url).toContain('&comment_id=111');
        expect(facebookComment(comment({ body: { text: '' } }), 'u', '1')).toBeUndefined();
        expect(facebookComment(comment({ legacy_fbid: undefined }), 'u', '1')).toBeUndefined();
    });
});

describe('rute komentar', () => {
    test('terdaftar, dilindungi kunci akses, dan menolak masukan tak sah', async () => {
        const app = createApp('secret');
        const auth = { headers: { authorization: 'Bearer secret' } };
        for (const path of ['/instagram/comments/Df147tCiAyB', '/facebook/comments/abc']) expect((await app.request(path)).status).toBe(401);
        expect((await app.request('/instagram/comments/not%20a%20code', auth)).status).toBe(400);
        expect((await app.request('/instagram/comments/Df147tCiAyB', auth)).status).toBe(503); // wajib INSTAGRAM_COOKIE
        expect((await app.request(`/facebook/comments/${encodeURIComponent('https://example.com/x')}`, auth)).status).toBe(400);
    });
});
