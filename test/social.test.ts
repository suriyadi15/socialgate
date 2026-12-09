import { describe, expect, test } from 'bun:test';

import { toJsonFeed } from '../src/feed';
import { toItem } from '../src/platforms/twitter';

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
        expect(out.refs).toEqual({ quoted: { id: '50', handle: 'dedi' } });
    });

    test('a repost has its own id and time, references the original, repeats no numbers', () => {
        const original = tweet({ id_str: '50', user: user('dedi'), created_at: 'Sun Nov 01 08:00:00 +0000 2026' });
        const out = social(tweet({ id_str: '200', created_at: 'Mon Nov 04 12:00:00 +0000 2026', retweeted_status: original }));
        expect(out.type).toBe('repost');
        expect(out.post_id).toBe('200');
        expect(out.created_at).toBe('2026-11-04T12:00:00.000Z');
        expect(out.author.handle).toBe('ani');
        expect(out.refs).toEqual({ reposted: { id: '50', handle: 'dedi' } });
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
