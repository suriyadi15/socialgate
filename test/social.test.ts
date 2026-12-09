import { describe, expect, test } from 'bun:test';

import { toJsonFeed } from '../src/feed';
import { renderItem as instagramItem } from '../src/platforms/instagram';
import { toItem as threadsItem } from '../src/platforms/threads';
import { socialOf as facebookSocial } from '../src/platforms/facebook';
import { videoToItem as tiktokItem } from '../src/platforms/tiktok';
import { toItem } from '../src/platforms/twitter';
import { exactViewsOf, toItem as youtubeItem } from '../src/platforms/youtube';

const user = (screen: string, extra: object = {}) => ({ id_str: `id-${screen}`, name: screen.toUpperCase(), screen_name: screen, followers_count: 1200, verified: false, created_at: 'Wed Oct 10 20:19:24 +0000 2018', ...extra });

const tweet = (over: object = {}) => ({
    id_str: '100',
    user_id_str: 'id-ani',
    user: user('ani'),
    full_text: 'halo #isu @budi',
    created_at: 'Mon Nov 04 10:00:00 +0000 2026',
    favorite_count: 7,
    reply_count: 2,
    retweet_count: 3,
    quote_count: 1,
    views_count: 900,
    entities: { hashtags: [{ text: 'isu' }], user_mentions: [{ screen_name: 'budi' }], urls: [] },
    ...over,
});

const social = (legacy: object) => (toJsonFeed({ title: 't', url: 'u', items: [toItem(legacy)] }).items[0] as any)._socialgate;

describe('_socialgate extension (X)', () => {
    test('a plain tweet carries author, metrics, tags and mentions', () => {
        expect(social(tweet())).toEqual({
            platform: 'x',
            post_id: '100',
            type: 'post',
            created_at: '2026-11-04T10:00:00.000Z',
            author: { id: 'id-ani', handle: 'ani', name: 'ANI', followers: 1200, verified: false, created_at: '2018-10-10T20:19:24.000Z' },
            metrics: { likes: 7, replies: 2, reposts: 3, quotes: 1, views: 900 },
            hashtags: ['isu'],
            mentions: ['budi'],
        });
    });

    test('a reply points to its parent', () => {
        const out = social(tweet({ in_reply_to_status_id_str: '99', in_reply_to_screen_name: 'cici' }));
        expect(out.type).toBe('reply');
        expect(out.refs).toEqual({ reply_to: { id: '99', handle: 'cici' } });
    });

    test('a quote points to the quoted post', () => {
        const out = social(tweet({ is_quote_status: true, quoted_status: tweet({ id_str: '50', user: user('dedi') }) }));
        expect(out.type).toBe('quote');
        expect(out.refs).toEqual({ quoted: { id: '50', handle: 'dedi', created_at: '2026-11-04T10:00:00.000Z' } });
    });

    test('a repost has its own id and time, references the original, repeats no numbers', () => {
        const original = tweet({ id_str: '50', user: user('dedi'), created_at: 'Sun Nov 01 08:00:00 +0000 2026' });
        const out = social(tweet({ id_str: '200', created_at: 'Mon Nov 04 12:00:00 +0000 2026', retweeted_status: original }));
        expect(out.type).toBe('repost');
        expect(out.post_id).toBe('200');
        expect(out.created_at).toBe('2026-11-04T12:00:00.000Z');
        expect(out.author.handle).toBe('ani');
        expect(out.refs).toEqual({ reposted: { id: '50', handle: 'dedi', created_at: '2026-11-01T08:00:00.000Z' } });
        expect(out.metrics).toBeUndefined();
        expect(out.hashtags).toBeUndefined();
    });

    test('missing facts are dropped, never invented', () => {
        const out = social({ id_str: '1', user: { screen_name: 'x' }, full_text: 'a', created_at: 'Mon Nov 04 10:00:00 +0000 2026' });
        expect(out.author).toEqual({ handle: 'x' });
        expect(out.metrics).toBeUndefined();
    });

    test('items without social meta stay as before', () => {
        const feed = toJsonFeed({ title: 't', url: 'u', items: [{ url: 'https://e.com/1', title: 'a', contentHtml: 'b' }] });
        expect((feed.items[0] as any)._socialgate).toBeUndefined();
    });
});

describe('_socialgate extension (Threads)', () => {
    const post = (over: object = {}) => ({
        pk: '4041705953351071810',
        code: 'DgXBiaUEnhC',
        taken_at: 1793700000,
        user: { pk: '77', username: 'ani', full_name: 'Ani', is_verified: false },
        caption: { text: 'halo #isu @budi. dan @cici' },
        like_count: 9,
        text_post_app_info: { direct_reply_count: 2, repost_count: 3, quote_count: 1 },
        ...over,
    });
    const out = (p: object) => (toJsonFeed({ title: 't', url: 'u', items: [threadsItem(p)] }).items[0] as any)._socialgate;

    test('a plain post carries author, metrics, tags and clean mentions', () => {
        const s = out(post());
        expect(s.platform).toBe('threads');
        expect(s.type).toBe('post');
        expect(s.author).toEqual({ id: '77', handle: 'ani', name: 'Ani', verified: false });
        expect(s.metrics).toEqual({ likes: 9, replies: 2, reposts: 3, quotes: 1 });
        expect(s.hashtags).toEqual(['isu']);
        expect(s.mentions).toEqual(['budi', 'cici']); // trailing dot of "@budi." is punctuation
    });

    test('a reply points to the parent', () => {
        const s = out(post({ text_post_app_info: { reply_to_author: { username: 'cici' }, reply_to_post_id: '55' } }));
        expect(s.type).toBe('reply');
        expect(s.refs).toEqual({ reply_to: { id: '55', handle: 'cici' } });
    });

    test('a repost references the original and repeats no numbers', () => {
        const s = out(post({ text_post_app_info: { share_info: { reposted_post: { pk: '50', code: 'X', taken_at: 1761984000, user: { username: 'dedi' }, caption: { text: 'asli' } } } } }));
        expect(s.type).toBe('repost');
        expect(s.refs).toEqual({ reposted: { id: '50', handle: 'dedi', created_at: '2025-11-01T08:00:00.000Z' } });
        expect(s.metrics).toBeUndefined();
    });
});

describe('_socialgate extension (Instagram)', () => {
    const node = (over: object = {}) => ({
        pk: '3000',
        code: 'Cabc',
        product_type: 'feed',
        taken_at: 1793700000,
        user: { pk: '5', username: 'ani', full_name: 'Ani' },
        caption: { text: 'pagi #isu @budi' },
        like_count: 40,
        comment_count: 6,
        image_versions2: { candidates: [{ url: 'https://i/x.jpg', width: 10, height: 10 }] },
        ...over,
    });
    const out = (n: object) => (toJsonFeed({ title: 't', url: 'u', items: [instagramItem(n)] }).items[0] as any)._socialgate;

    test('a post carries author, counters and tags; a reel adds views', () => {
        const s = out(node());
        expect(s).toMatchObject({ platform: 'instagram', post_id: '3000', type: 'post', hashtags: ['isu'], mentions: ['budi'] });
        expect(s.author).toEqual({ id: '5', handle: 'ani', name: 'Ani' });
        expect(s.metrics).toEqual({ likes: 40, replies: 6 });
        expect(out(node({ product_type: 'clips', video_versions: [{ url: 'https://v/x.mp4' }], play_count: 1234 })).metrics.views).toBe(1234);
    });
});

describe('_socialgate extension (Facebook)', () => {
    const node = (over: object = {}) => ({
        post_id: '1234567890',
        creation_time: 1793700000,
        permalink_url: 'https://www.facebook.com/ani/posts/1234567890',
        actors: [{ id: '100', name: 'Ani', url: 'https://www.facebook.com/ani.page' }],
        comet_sections: { content: { story: {} } },
        ...over,
    });
    const out = (n: object, text?: string) => (toJsonFeed({ title: 't', url: 'u', items: [{ url: 'u', title: 't', contentHtml: '', social: facebookSocial(n, text) }] }).items[0] as any)._socialgate;

    test('a post carries id, time, author and hashtags, but no counters', () => {
        const s = out(node(), 'kabar #isu dan #Isu lagi #banjir');
        expect(s).toEqual({ platform: 'facebook', post_id: '1234567890', type: 'post', created_at: '2026-11-03T10:00:00.000Z', author: { id: '100', handle: 'ani.page', name: 'Ani' }, hashtags: ['isu', 'banjir'] });
        expect(s.metrics).toBeUndefined();
    });

    test('a shared post is a quote of the original', () => {
        const s = out(node({ comet_sections: { content: { story: { attached_story: { post_id: '55', actors: [{ id: '9', url: 'https://www.facebook.com/dedi' }] } } } } }));
        expect(s.type).toBe('quote');
        expect(s.refs).toEqual({ quoted: { id: '55', handle: 'dedi' } });
    });

    test('a profile.php author has an id but no handle; missing facts are dropped', () => {
        const s = out({ comet_sections: { content: { story: {} } }, actors: [{ id: '7', name: 'Budi', url: 'https://www.facebook.com/profile.php?id=7' }] });
        expect(s.author).toEqual({ id: '7', name: 'Budi' });
        expect(s.post_id).toBeUndefined();
        expect(s.created_at).toBeUndefined();
    });
});

describe('_socialgate extension (TikTok)', () => {
    const user = { id: '6', uniqueId: 'ani', nickname: 'Ani', verified: true, followerCount: 5000 };
    const video = { id: '7000000000000000000', desc: 'lucu #fyp @budi_x', authorUniqueId: 'ani', coverUrl: 'https://c/x.jpg', playAddr: 'https://v/x.mp4', playCount: 321 };
    const out = (v: object, u: object = user) => (toJsonFeed({ title: 't', url: 'u', items: [tiktokItem(v, u)] }).items[0] as any)._socialgate;

    test('an embed video carries author, plays, tags and a time from the id', () => {
        const s = out(video);
        expect(s).toMatchObject({ platform: 'tiktok', post_id: '7000000000000000000', type: 'post', hashtags: ['fyp'], mentions: ['budi_x'] });
        expect(s.created_at).toBe(new Date(Number(BigInt('7000000000000000000') >> 32n) * 1000).toISOString());
        expect(s.author).toEqual({ id: '6', handle: 'ani', name: 'Ani', followers: 5000, verified: true });
        expect(s.metrics).toEqual({ views: 321 });
    });

    test('numbers the payload does not give are left out, never 0', () => {
        const s = out({ ...video, playCount: undefined }, { uniqueId: 'ani', nickname: 'Ani' });
        expect(s.metrics).toBeUndefined();
        expect(s.author).toEqual({ handle: 'ani', name: 'Ani' });
    });
});

describe('_socialgate extension (YouTube)', () => {
    const lockup = (parts: string[][]) => ({
        content_id: 'dQw4w9WgXcQ',
        metadata: { title: { text: 'Judul #isu' }, metadata: { metadata_rows: parts.map((row) => ({ metadata_parts: row.map((text) => ({ text: { text } })) })) } },
        duration: { seconds: 60 },
    });
    const out = (video: object, channelId?: string) => (toJsonFeed({ title: 't', url: 'u', items: [youtubeItem(video as any, channelId)] }).items[0] as any)._socialgate;

    test('a video carries id, channel, name and exact views', () => {
        const s = out(lockup([['Kanal Ani'], ['1,234 views', '3 days ago']]), 'UC' + 'a'.repeat(22));
        expect(s).toEqual({ platform: 'youtube', post_id: 'dQw4w9WgXcQ', type: 'post', author: { id: 'UC' + 'a'.repeat(22), name: 'Kanal Ani' }, metrics: { views: 1234 }, hashtags: ['isu'] });
    });

    test('rounded views and the relative time are not turned into numbers', () => {
        const s = out(lockup([['Kanal Ani'], ['1.2K views', '3 days ago']]));
        expect(s.metrics).toBeUndefined();
        expect(s.created_at).toBeUndefined();
        expect(s.author.id).toBeUndefined();
    });

    test('exactViewsOf', () => {
        expect(exactViewsOf(['1 view'])).toBe(1);
        expect(exactViewsOf(['12K views', 'x'])).toBeUndefined();
    });
});
