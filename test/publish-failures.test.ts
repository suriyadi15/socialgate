import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createApp } from '../src/app';
import { clearCache } from '../src/cache';

const app = createApp('k');
const meta = '<script>["LSD",[],{"token":"LSDTOKEN"}]["DTSGInitialData",[],{"token":"DTSGTOKEN"}]"client_revision":1,"csrf_token":"CSRFTOKEN"</script>';
// PNG 1080x1080: signature + IHDR is all `imageSize` reads
const png = (() => {
    const b = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b);
    b.writeUInt32BE(1080, 16);
    b.writeUInt32BE(1080, 20);
    return b.toString('base64');
})();

const realFetch = globalThis.fetch;
const warn = spyOn(console, 'warn').mockImplementation(() => {});

afterEach(() => {
    globalThis.fetch = realFetch;
    warn.mockClear();
    clearCache();
});

const page = () => new Response('<html><title>Error</title><body>Sorry, something went wrong with your session SECRETSESSION</body></html>', { status: 500, headers: { 'content-type': 'text/html' } });

/** Platform palsu: `broken` memilih tahap yang menjawab halaman galat 500. */
const fake = (broken: 'upload' | 'create') => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const upload = url.pathname.includes('rupload') || url.hostname === 'upload.facebook.com';
        if (url.pathname === '/') {
            return new Response(meta, { headers: { 'set-cookie': 'csrftoken=CSRFTOKEN' } });
        }
        if ((init?.method ?? 'GET') === 'GET') {
            return new Response('{}');
        }
        if (upload) {
            return broken === 'upload' ? page() : new Response(url.hostname === 'upload.facebook.com' ? '{"payload":{"photoID":"1"}}' : '{"status":"ok"}');
        }
        return page();
    }) as typeof fetch;
};

const post = async (platform: 'instagram' | 'threads' | 'facebook') => {
    const cookie = { instagram: { INSTAGRAM_COOKIE: 'sessionid=SECRETSESSION' }, threads: { THREADS_COOKIE: 'sessionid=SECRETSESSION' }, facebook: { FACEBOOK_COOKIE: 'c_user=100012345; xs=SECRETSESSION' } }[platform];
    const response = await app.request(`/${platform}/post`, { method: 'POST', headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify(cookie) }, body: JSON.stringify({ text: 'hi', media: [{ data: png, type: 'image/png' }] }) });
    return { status: response.status, message: ((await response.json()) as any).error?.message as string };
};

for (const [platform, label] of [['instagram', 'Instagram'], ['threads', 'Threads'], ['facebook', 'Facebook']] as const) {
    describe(`${platform} post failures`, () => {
        test('a failed upload is definite and describes the answer without the session', async () => {
            fake('upload');
            const out = await post(platform);
            expect(out.status).toBe(422);
            expect(out.message).toStartWith(`Nothing was posted on ${label}.`);
            expect(out.message).toContain('HTTP 500, text/html');
            expect(out.message).not.toContain('SECRETSESSION');
        });
        test('an unreadable answer to the create call stays 502: the post may exist', async () => {
            fake('create');
            const out = await post(platform);
            expect(out.status).toBe(502);
            expect(out.message).toContain('HTTP 500, text/html');
            expect(out.message).not.toContain('SECRETSESSION');
        });
    });
}
