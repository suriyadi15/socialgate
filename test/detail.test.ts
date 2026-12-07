import { describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { detailFromRelay, parseCount } from '../src/platforms/facebook';
import { instagramCodeOf } from '../src/platforms/instagram';
import { tiktokVideoIdOf } from '../src/platforms/tiktok';
import { detailOf } from '../src/platforms/twitter';
import { youtubeVideoIdOf } from '../src/platforms/youtube';
import { compactPost, type PostDetail } from '../src/post';

const app = createApp('k');
const auth = { authorization: 'Bearer k' };

describe('post id parsers', () => {
    test('instagram: shortcode, URL, media id', () => {
        expect(instagramCodeOf('DgdXP7MBPFz')).toBe('DgdXP7MBPFz');
        expect(instagramCodeOf('https://www.instagram.com/reel/DgdXP7MBPFz/')).toBe('DgdXP7MBPFz');
        expect(instagramCodeOf('https://www.instagram.com/p/DgdXP7MBPFz/?img_index=2')).toBe('DgdXP7MBPFz');
        expect(instagramCodeOf('4043490289862898035')).toBe(instagramCodeOf('4043490289862898035_25025320'));
        expect(() => instagramCodeOf('https://example.com/p/abc')).toThrow();
    });
    test('tiktok: id and URL', () => {
        expect(tiktokVideoIdOf('7106594312292453675')).toBe('7106594312292453675');
        expect(tiktokVideoIdOf('https://www.tiktok.com/@tiktok/video/7106594312292453675?lang=en')).toBe('7106594312292453675');
        expect(() => tiktokVideoIdOf('123')).toThrow();
    });
    test('youtube: id, watch, shorts, youtu.be', () => {
        expect(youtubeVideoIdOf('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youtubeVideoIdOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5')).toBe('dQw4w9WgXcQ');
        expect(youtubeVideoIdOf('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youtubeVideoIdOf('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(() => youtubeVideoIdOf('https://example.com/watch?v=dQw4w9WgXcQ')).toThrow();
    });
});

describe('compactPost', () => {
    const base: PostDetail = { platform: 'threads', id: '1', url: 'u', text: '', author: { username: 'a', name: undefined }, media: [{ type: 'image', url: 'x', width: undefined }], metrics: { likes: 3, views: undefined }, hashtags: [], raw: { a: 1 } };
    test('drops empty fields and raw, keeps required ones', () => {
        const out: any = compactPost(base);
        expect(out).toEqual({ platform: 'threads', id: '1', url: 'u', text: '', author: { username: 'a' }, media: [{ type: 'image', url: 'x' }], metrics: { likes: 3 } });
    });
});

describe('twitter detail', () => {
    const legacy = {
        id_str: '20',
        user_id_str: '12',
        full_text: 'just setting up my twttr https://t.co/abc',
        created_at: 'Tue Mar 21 20:50:14 +0000 2006',
        favorite_count: 5,
        reply_count: 2,
        retweet_count: 3,
        quote_count: 1,
        lang: 'en',
        entities: { urls: [{ url: 'https://t.co/abc', expanded_url: 'https://example.com/x' }], hashtags: [{ text: 'tag' }], user_mentions: [{ screen_name: 'bob' }] },
        user: { name: 'jack', screen_name: 'jack', profile_image_url_https: 'https://pbs.twimg.com/a.jpg' },
        extended_entities: { media: [{ type: 'video', url: 'https://t.co/m', media_url_https: 'https://pbs.twimg.com/t.jpg', original_info: { width: 640, height: 360 }, video_info: { duration_millis: 2000, variants: [{ content_type: 'video/mp4', bitrate: 100, url: 'https://v/low.mp4' }, { content_type: 'video/mp4', bitrate: 900, url: 'https://v/high.mp4' }, { content_type: 'application/x-mpegURL', url: 'https://v/m.m3u8' }] } }] },
    };
    test('maps text, metrics, media and entities', () => {
        const out = compactPost(detailOf(legacy, { views: { count: '1234' }, core: { user_results: { result: { is_blue_verified: true } } } }));
        expect(out.platform).toBe('twitter');
        expect(out.url).toBe('https://x.com/jack/status/20');
        expect(out.text).toBe('just setting up my twttr https://example.com/x');
        expect(out.metrics).toEqual({ likes: 5, replies: 2, reposts: 3, quotes: 1, views: 1234 });
        expect(out.media).toEqual([{ type: 'video', url: 'https://v/high.mp4', thumbnail: 'https://pbs.twimg.com/t.jpg', width: 640, height: 360, durationInSeconds: 2 }]);
        expect(out.hashtags).toEqual(['tag']);
        expect(out.mentions).toEqual(['bob']);
        expect(out.author).toEqual({ id: '12', username: 'jack', name: 'jack', avatar: 'https://pbs.twimg.com/a.jpg', verified: true });
        expect(out.createdAt).toBe('2006-03-21T20:50:14.000Z');
    });
    test('retweet and reply', () => {
        const rt: any = detailOf({ ...legacy, id_str: '21', user_id_str: '99', user: { name: 'Zed', screen_name: 'zed' }, retweeted_status: legacy });
        expect([rt.type, rt.id, rt.url, rt.author.username, rt.quoted.id, rt.quoted.author.username]).toEqual(['retweet', '21', 'https://x.com/zed/status/21', 'zed', '20', 'jack']);
        expect(detailOf({ ...legacy, in_reply_to_status_id_str: '19', in_reply_to_screen_name: 'x' }).replyTo).toEqual({ id: '19', username: 'x' });
    });
});

describe('facebook detail', () => {
    test('parseCount reads plain, localized and abbreviated counts', () => {
        expect(parseCount('15')).toBe(15);
        expect(parseCount('1.234')).toBe(1234);
        expect(parseCount('8,8\u00a0rb')).toBe(8800);
        expect(parseCount('1.2K')).toBe(1200);
        expect(parseCount('2M')).toBe(2_000_000);
        expect(parseCount('n/a')).toBeUndefined();
        expect(parseCount(7)).toBe(7);
    });
    test('a reel is put together from separate payload nodes', () => {
        const nodes = [
            { post_id: '9', creation_time: 1796656033, message: { text: 'hello reel' }, video: { id: '55', owner: { id: '7' } }, feedback: { id: 'fb1' } },
            { id: '55', browser_native_hd_url: 'https://v/hd.mp4', browser_native_sd_url: 'https://v/sd.mp4' },
            { id: '55', length_in_second: 12.5 },
            { preferred_thumbnail: { image: { uri: 'https://i/t.jpg' } } },
            { id: '7', name: 'Muse' },
            { id: '7', name: 'Muse', url: 'https://www.facebook.com/muse', is_verified: true },
            { id: 'fb1', likers: { count: 68 } },
            { id: 'fb1', total_comment_count: 21, share_count_reduced: '15' },
        ];
        const out: any = compactPost(detailFromRelay(nodes, '55', 'https://www.facebook.com/reel/55/', () => undefined)!);
        expect(out.type).toBe('reel');
        expect(out.id).toBe('55');
        expect(out.text).toBe('hello reel');
        expect(out.createdAt).toBe('2026-12-07T15:07:13.000Z');
        expect(out.author).toEqual({ id: '7', name: 'Muse', username: 'muse', verified: true });
        expect(out.media).toEqual([{ type: 'video', url: 'https://v/hd.mp4', thumbnail: 'https://i/t.jpg', durationInSeconds: 12.5 }]);
        expect(out.metrics).toEqual({ likes: 68, replies: 21, shares: 15 });
    });
    test('nothing recognizable gives undefined', () => {
        expect(detailFromRelay([{ a: 1 }], '1', 'u', () => undefined)).toBeUndefined();
    });
});

describe('detail routes', () => {
    test('need the access key', async () => {
        expect((await app.request('/youtube/video/dQw4w9WgXcQ')).status).toBe(401);
    });
    test('bad ids are 400 without touching the network', async () => {
        for (const path of ['/youtube/video/abc', '/tiktok/video/123', '/twitter/tweet/notanid', '/instagram/post/%25%25', '/facebook/post/https%3A%2F%2Fexample.com%2Fx']) {
            expect((await app.request(path, { headers: auth })).status).toBe(400);
        }
    });
    test('a tweet needs a credential', async () => {
        expect((await app.request('/twitter/tweet/20', { headers: auth })).status).toBe(503);
    });
});
