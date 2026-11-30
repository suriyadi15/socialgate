import { describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { buildComposerVariables, buildCreateCommentVariables, buildDeleteCommentVariables, canonicalStoryId, facebookTargetId, feedbackIdOf, numericCommentId, photoAttachment, postIdOfStory, privacyOf, videoAttachment } from '../src/platforms/facebook-post';
import { buildCommentVariables, buildDeleteCommentVariables as igDelete, instagramMediaId } from '../src/platforms/instagram-post';
import { mapMetaError, mergeCookies, tokensFromHtml } from '../src/platforms/meta-web';

const app = createApp('k');
const auth = { authorization: 'Bearer k', 'content-type': 'application/json' };
const gate = (name: string, value: string) => ({ 'x-gate-config': JSON.stringify({ [name]: value }) });

describe('meta-web', () => {
    test('mergeCookies mengganti dan menambah', () => {
        expect(mergeCookies('a=1; b=2', ['b=3; Path=/', 'c=4; Secure', 'd=deleted'])).toBe('a=1; b=3; c=4');
    });
    test('tokensFromHtml', () => {
        const html = '"LSD",[],{"token":"L1"} "DTSGInitialData",[],{"token":"D1"} "actorID":"123"';
        expect(tokensFromHtml(html)).toMatchObject({ lsd: 'L1', dtsg: 'D1', actor: '123' });
    });
    test('mapMetaError', () => {
        const site = { base: 'x', cookieName: 'INSTAGRAM_COOKIE', label: 'IG' } as const;
        expect(mapMetaError(site, 403, 'login_required').status).toBe(503);
        expect(mapMetaError(site, 400, 'Please wait a few minutes').status).toBe(429);
        expect(mapMetaError(site, 400, 'media not found').status).toBe(404);
        expect(mapMetaError(site, 400, 'feedback_required').status).toBe(422);
        expect(mapMetaError(site, 500, 'boom').status).toBe(502);
    });
});

describe('instagram', () => {
    test('media id dari URL dan 11 karakter pertama', () => {
        expect(instagramMediaId('https://www.instagram.com/p/CVK9eZ2v-be/')).toBe('2687230497863493342');
        expect(instagramMediaId('https://www.instagram.com/suriyadi15/p/CVK9eZ2v-beNSCCf02Dq5tCE_TU1sY8zMEvvXk0/')).toBe('2687230497863493342');
        expect(instagramMediaId('2687230497863493342')).toBe('2687230497863493342');
        expect(() => instagramMediaId('https://x.com/a/status/1')).toThrow('Instagram post');
    });
    test('variabel', () => {
        expect(buildCommentVariables('1', 'hai')).toEqual({ data: { comment_text: 'hai', media_id: '1' } });
        expect(igDelete('9', '1', '2').input).toMatchObject({ actor_id: '9', media_id: '1', comment_id: '2' });
    });
    test('post feed ditolak 400, tanpa cookie 503', async () => {
        const feed = await app.request('/instagram/post', { method: 'POST', headers: { ...auth, ...gate('INSTAGRAM_COOKIE', 'sessionid=a') }, body: JSON.stringify({ text: 'hai' }) });
        expect(feed.status).toBe(400);
        const none = await app.request('/instagram/post', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'hai', replyTo: 'https://www.instagram.com/p/CVK9eZ2v-be/' }) });
        expect(none.status).toBe(503);
    });
});

describe('facebook', () => {
    test('id postingan dari URL', () => {
        expect(facebookTargetId('https://www.facebook.com/Suriyadi15/posts/pfbid02abc')).toBe('pfbid02abc');
        expect(facebookTargetId('https://www.facebook.com/permalink.php?story_fbid=123&id=9')).toBe('123');
        expect(facebookTargetId('https://www.facebook.com/reel/555')).toBe('555');
        expect(() => facebookTargetId('https://x.com/a/status/1')).toThrow('Facebook post URL');
    });
    test('feedback id base64 dan id komentar', () => {
        expect(Buffer.from(feedbackIdOf('pfbid02abc'), 'base64').toString()).toBe('feedback:pfbid02abc');
        expect(numericCommentId(Buffer.from('comment:402_1196').toString('base64'))).toBe('1196');
    });
    test('variabel memuat provider relay wajib', () => {
        const v = buildCreateCommentVariables('9', '1', 'hai', { mutation: 'm', idempotence: 'i', session: 's' });
        expect(v.input.message.text).toBe('hai');
        expect(Object.keys(v).filter((k) => k.startsWith('__relay_internal__pv__'))).toHaveLength(7);
        expect(buildDeleteCommentVariables('9', 'c').input.comment_id).toBe('c');
    });
    test('composer: audiens, lampiran, id story', () => {
        expect(privacyOf('only_me')).toBe('SELF');
        expect(privacyOf('public')).toBe('EVERYONE');
        const v = buildComposerVariables('9', 'hai', [photoAttachment('1'), videoAttachment('2')], 'only_me', { mutation: 'm', idempotence: 'i', session: 's' });
        expect(v.input.audience.privacy.base_state).toBe('SELF');
        expect(v.input.attachments).toHaveLength(2);
        expect(v.input.message.text).toBe('hai');
        expect(Object.keys(v).filter((k) => k.startsWith('__relay_internal__pv__')).length).toBeGreaterThan(30);
        const story = Buffer.from('S:_I9:777').toString('base64');
        expect(postIdOfStory(story)).toBe('777');
        expect(Buffer.from(canonicalStoryId('9', story), 'base64').toString()).toBe('S:_I9:777:777');
    });
    test('route: 400 tanpa teks/media, 400 body salah, 503 tanpa cookie, 400 id hapus salah', async () => {
        const cfg = gate('FACEBOOK_COOKIE', 'c_user=9; xs=1');
        expect((await app.request('/facebook/post', { method: 'POST', headers: { ...auth, ...cfg }, body: JSON.stringify({ text: ' ' }) })).status).toBe(400);
        expect((await app.request('/facebook/post', { method: 'POST', headers: { ...auth, ...cfg }, body: JSON.stringify({ text: 'a', audience: 'semua' }) })).status).toBe(400);
        expect((await app.request('/facebook/post', { method: 'POST', headers: { ...auth, ...cfg }, body: JSON.stringify({ text: 'a', media: [{ url: 'bukan-url' }] }) })).status).toBe(400);
        expect((await app.request('/facebook/post', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'hai', replyTo: 'https://www.facebook.com/a/posts/1' }) })).status).toBe(503);
        expect((await app.request('/facebook/post/abc', { method: 'DELETE', headers: { ...auth, ...cfg } })).status).toBe(400);
    });
});
