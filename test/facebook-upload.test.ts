import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createApp } from '../src/app';
import { describeAnswer } from '../src/platforms/facebook-post';

const app = createApp('k');
const cookie = 'c_user=100012345678901; xs=SECRETXS%3Aabc';
const home = '<script>["LSD",[],{"token":"LSDTOKEN"}]["DTSGInitialData",[],{"token":"DTSGTOKEN"}]"client_revision":123,"hsi":"456"</script>';
const png = Buffer.from('png-bytes').toString('base64');

type Call = { url: URL; headers: Record<string, string> };
const realFetch = globalThis.fetch;
const warn = spyOn(console, 'warn').mockImplementation(() => {});

afterEach(() => {
    globalThis.fetch = realFetch;
    warn.mockClear();
});

/** Facebook palsu: beranda, upload foto, lalu mutation composer. */
const fakeFacebook = (upload: () => Response, create: () => Response = () => new Response('{"data":{"story_create":{"story":{"id":"UzpfSTE6OQ==","url":"https://www.facebook.com/p/9"}}}}')) => {
    const calls: Call[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push({ url, headers: init?.headers as Record<string, string> });
        if (url.hostname === 'upload.facebook.com') {
            return upload();
        }
        return url.pathname === '/' ? new Response(home) : create();
    }) as typeof fetch;
    return calls;
};

const post = async () => {
    const response = await app.request('/facebook/post', { method: 'POST', headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify({ FACEBOOK_COOKIE: cookie }) }, body: JSON.stringify({ text: 'hi', media: [{ data: png, type: 'image/png' }] }) });
    return { status: response.status, body: (await response.json()) as any };
};

const uploaded = () => new Response('for (;;);{"__ar":1,"payload":{"photoID":"42"}}');

describe('facebook photo upload', () => {
    test('posts, with the web app fields on the upload', async () => {
        const calls = fakeFacebook(uploaded);
        expect((await post()).status).toBe(200);
        const upload = calls.find((call) => call.url.hostname === 'upload.facebook.com')!;
        expect(Object.fromEntries(upload.url.searchParams)).toMatchObject({ fb_dtsg: 'DTSGTOKEN', lsd: 'LSDTOKEN', __comet_req: '15', __rev: '123', __hsi: '456' });
        expect(upload.url.searchParams.get('jazoest')).toMatch(/^2\d+$/);
        expect(upload.headers['sec-fetch-site']).toBe('same-site');
        expect(upload.headers['content-type']).toBeUndefined();
    });

    test('an unreadable answer is a definite failure that says what came back', async () => {
        const page = '<!DOCTYPE html><html><head><title>Error</title><script>var t="DTSGTOKEN"</script></head><body>Sorry, something went wrong. Ref 100012345678901 SECRETXS%3Aabc</body></html>';
        const calls = fakeFacebook(() => new Response(page, { status: 500, headers: { 'content-type': 'text/html; charset=utf-8' } }));
        const { status, body } = await post();
        expect(status).toBe(422);
        expect(body.error.message).toStartWith('Nothing was posted on Facebook. Facebook returned an unreadable photo upload answer (HTTP 500, text/html,');
        expect(body.error.message).toContain('Sorry, something went wrong');
        expect(body.error.message).not.toMatch(/SECRETXS|DTSGTOKEN|100012345678901/);
        expect(warn.mock.calls.flat().join('\n')).toContain('HTTP 500, text/html');
        expect(calls.some((call) => call.url.pathname === '/api/graphql/')).toBe(false);
    });

    test('a readable refusal carries the status and error code', async () => {
        fakeFacebook(() => new Response('for (;;);{"__ar":1,"error":1357004,"errorSummary":"Sorry","errorDescription":"Please try closing and re-opening your browser window."}'));
        const { status, body } = await post();
        expect(status).toBe(422);
        expect(body.error.message).toContain('(photo upload, HTTP 200, error 1357004)');
    });

    test('a network error while uploading is definite', async () => {
        fakeFacebook(() => {
            throw new Error('socket closed');
        });
        const { status, body } = await post();
        expect(status).toBe(422);
        expect(body.error.message).toContain('Request to upload.facebook.com failed');
    });

    test('a refused session stays 503', async () => {
        fakeFacebook(() => new Response('for (;;);{"errorDescription":"Your session has expired."}'));
        expect((await post()).status).toBe(503);
    });

    test('an unreadable answer to the create call stays 502: the post may exist', async () => {
        fakeFacebook(uploaded, () => new Response('oops'));
        expect((await post()).status).toBe(502);
    });
});

describe('describeAnswer', () => {
    test('says when the body is empty', () => {
        expect(describeAnswer(200, null, '')).toBe('HTTP 200, no content-type, 0 chars, empty body');
    });
    test('masks long tokens and e-mail addresses and cuts the snippet', () => {
        const out = describeAnswer(403, 'text/plain', `denied for a.b@c.co token AbCdEfGhIjKlMnOpQrStUvWx ${'x '.repeat(500)}`);
        expect(out).toContain('denied for [email] token [token]');
        expect(out.length).toBeLessThan(220);
    });
});
