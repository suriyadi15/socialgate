import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { clearCache } from '../src/cache';
import { getSessionUpdates, parseConfigHeader, recordSession, runWithEnv } from '../src/context';
import { HttpError } from '../src/errors';
import { buildCreateTweetVariables, categoryOf, checkMedia, chunks, mapGraphqlError, pickWarmupMs, replyWarmupMs, showsTweet, tweetIdOf } from '../src/platforms/twitter-post';
import { clientHints } from '../src/http';
import { cookieString, parseJar, renewCsrf } from '../src/platforms/twitter';

const app = createApp('k');
const auth = { authorization: 'Bearer k' };

afterEach(clearCache);

describe('write routes', () => {
    test('401 without the key', async () => {
        expect((await app.request('/twitter/me')).status).toBe(401);
    });
    test('503 without a credential', async () => {
        expect((await app.request('/twitter/me', { headers: auth })).status).toBe(503);
        expect((await app.request('/twitter/session', { headers: auth })).status).toBe(503);
    });
    test('400 on a body that is not JSON', async () => {
        const response = await app.request('/twitter/tweet', { method: 'POST', headers: { ...auth, 'x-gate-config': '{"TWITTER_AUTH_TOKEN":"t"}' }, body: 'x' });
        expect(response.status).toBe(400);
    });
    test('400 on an empty tweet', async () => {
        const response = await app.request('/twitter/tweet', { method: 'POST', headers: { ...auth, 'x-gate-config': '{"TWITTER_AUTH_TOKEN":"t"}' }, body: '{"text":" "}' });
        expect(response.status).toBe(400);
    });
    test('the old header names still work', async () => {
        for (const name of ['x-rssgate-config', 'x-postgate-config']) {
            const response = await app.request('/twitter/tweet', { method: 'POST', headers: { ...auth, [name]: '{"TWITTER_AUTH_TOKEN":"t"}' }, body: '{"text":" "}' });
            expect(response.status).toBe(400); // the credential was read: the empty tweet is what fails
        }
    });
    test('session routes exist for every platform that has accounts', async () => {
        for (const platform of ['instagram', 'facebook', 'threads', 'tiktok']) {
            expect((await app.request(`/${platform}/session`, { headers: auth })).status).toBe(503);
        }
    });
});

describe('session', () => {
    test('TWITTER_COOKIE is an accepted credential', () => {
        expect(parseConfigHeader('{"TWITTER_COOKIE":"auth_token=a; ct0=b"}')).toEqual({ TWITTER_COOKIE: 'auth_token=a; ct0=b' });
    });
    test('cookie jar round trip', () => {
        const jar = parseJar('auth_token=a; ct0=b=c; guest_id=1');
        expect(jar).toEqual({ auth_token: 'a', ct0: 'b=c', guest_id: '1' });
        expect(cookieString(jar)).toBe('auth_token=a; ct0=b=c; guest_id=1');
    });
    test('changes of the credential are collected per request', () => {
        runWithEnv({}, () => {
            expect(getSessionUpdates()).toEqual({});
            recordSession({ TWITTER_COOKIE: 'auth_token=a; ct0=new' });
            expect(getSessionUpdates()).toEqual({ TWITTER_COOKIE: 'auth_token=a; ct0=new' });
        });
        runWithEnv({}, () => expect(getSessionUpdates()).toEqual({}));
    });
});

describe('tweet variables', () => {
    test('plain text', () => {
        expect(buildCreateTweetVariables({ text: 'hi' })).toEqual({ tweet_text: 'hi', dark_request: false, media: { media_entities: [], possibly_sensitive: false }, semantic_annotation_ids: [], disallowed_reply_options: null });
    });
    test('reply, quote, media and sensitive', () => {
        const v = buildCreateTweetVariables({ text: 'hi', replyTo: 'https://x.com/jack/status/20', quoteUrl: 'https://x.com/a/status/1', sensitive: true }, ['111', '222']);
        expect(v.reply).toEqual({ in_reply_to_tweet_id: '20', exclude_reply_user_ids: [] });
        expect(v.attachment_url).toBe('https://x.com/a/status/1');
        expect(v.media).toEqual({ media_entities: [{ media_id: '111', tagged_users: [] }, { media_id: '222', tagged_users: [] }], possibly_sensitive: true });
    });
    test('tweet ids', () => {
        expect(tweetIdOf('123')).toBe('123');
        expect(tweetIdOf('https://x.com/jack/status/20?s=1')).toBe('20');
        expect(() => tweetIdOf('abc')).toThrow();
    });
});

describe('errors', () => {
    test.each([
        [187, 409],
        [186, 400],
        [185, 429],
        [226, 422],
        [326, 503],
        [999, 502],
    ])('code %i becomes %i', (code, status) => {
        const error = mapGraphqlError([{ code, message: 'm' }]);
        expect(error).toBeInstanceOf(HttpError);
        expect(error.status).toBe(status as 400);
    });
});

describe('media', () => {
    test('categories', () => {
        expect(categoryOf('image/png')).toBe('tweet_image');
        expect(categoryOf('image/gif')).toBe('tweet_gif');
        expect(categoryOf('video/mp4')).toBe('tweet_video');
        expect(() => categoryOf('text/plain')).toThrow();
    });
    test('combinations', () => {
        expect(() => checkMedia(['tweet_image', 'tweet_image', 'tweet_image', 'tweet_image'])).not.toThrow();
        expect(() => checkMedia(['tweet_image', 'tweet_image', 'tweet_image', 'tweet_image', 'tweet_image'])).toThrow();
        expect(() => checkMedia(['tweet_video', 'tweet_image'])).toThrow();
        expect(() => checkMedia(['tweet_video'])).not.toThrow();
    });
    test('chunks', () => {
        const parts = chunks(new Uint8Array(10), 4);
        expect(parts.map((p) => p.length)).toEqual([4, 4, 2]);
    });
});

describe('stale csrf', () => {
    test('a fresh ct0 in the refusal is adopted and reported once', () => {
        const refused = new Response('', { status: 403, headers: { 'set-cookie': 'ct0=newvalue; Path=/; Secure' } });
        runWithEnv({}, () => {
            const jar = renewCsrf({ auth_token: 'a', ct0: 'old' }, refused);
            expect(jar).toEqual({ auth_token: 'a', ct0: 'newvalue' });
            expect(getSessionUpdates()).toEqual({ TWITTER_COOKIE: 'auth_token=a; ct0=newvalue' });
        });
    });
    test('nothing to renew when the refusal brings no new ct0', () => {
        runWithEnv({}, () => {
            expect(renewCsrf({ auth_token: 'a', ct0: 'same' }, new Response('', { status: 403 }))).toBeUndefined();
            const same = new Response('', { status: 403, headers: { 'set-cookie': 'ct0=same; Path=/' } });
            expect(renewCsrf({ auth_token: 'a', ct0: 'same' }, same)).toBeUndefined();
            expect(getSessionUpdates()).toEqual({});
        });
    });
});

describe('looks like the web app', () => {
    const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
    test('client hints follow the user agent', () => {
        expect(clientHints(chrome)).toEqual({ 'sec-ch-ua': '"Not;A=Brand";v="99", "Google Chrome";v="142", "Chromium";v="142"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"macOS"' });
        expect(clientHints('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36')['sec-ch-ua-mobile']).toBe('?1');
    });
    test('Firefox and Safari send no client hints', () => {
        expect(clientHints('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toEqual({});
        expect(clientHints('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15')).toEqual({});
    });
    test('TWITTER_USER_AGENT is accepted, one line only', () => {
        expect(parseConfigHeader(JSON.stringify({ TWITTER_USER_AGENT: chrome }))).toEqual({ TWITTER_USER_AGENT: chrome });
        expect(() => parseConfigHeader(JSON.stringify({ TWITTER_USER_AGENT: 'a\nb' }))).toThrow();
    });
    test('the reply pause stays inside its bounds', () => {
        expect(pickWarmupMs(() => 0)).toBe(replyWarmupMs[0]);
        expect(pickWarmupMs(() => 1)).toBe(replyWarmupMs[1]);
    });
    test('the target tweet must be listed by TweetDetail', () => {
        const data = { data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineAddEntries', entries: [{ entryId: 'tweet-20' }] }] } } };
        expect(showsTweet(data, '20')).toBe(true);
        expect(showsTweet(data, '21')).toBe(false);
        expect(showsTweet({}, '20')).toBe(true); // unknown shape never blocks
    });
});
