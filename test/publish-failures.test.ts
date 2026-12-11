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

describe('media from our own storage', () => {
    const seen: Array<{ host: string; proxy?: string; redirect?: string }> = [];
    const proxy = 'http://proxy.example:8080';
    const tunnel = () => Object.assign(new Error('Proxy refused to open a tunnel'), { code: 'ERR_PROXY_TUNNEL' });
    /** `refused` = host yang tunnel proxy-nya ditolak; `media` = jawaban penyimpanan. */
    const gate = (refused: string, media = () => new Response(Buffer.from(png, 'base64'), { headers: { 'content-type': 'image/png' } })) => {
        seen.length = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
            const url = new URL(String(input));
            seen.push({ host: url.host, proxy: init?.proxy, redirect: init?.redirect });
            if (init?.proxy && url.host === refused) {
                throw tunnel();
            }
            if (url.host.startsWith('media.')) {
                return media();
            }
            if (url.pathname === '/') {
                return new Response(meta, { headers: { 'set-cookie': 'csrftoken=CSRFTOKEN' } });
            }
            return new Response(url.hostname === 'upload.facebook.com' ? '{"payload":{"photoID":"1"}}' : '{"data":{"story_create":{"story":{"id":"UzpfSTE6OQ=="}}}}');
        }) as typeof fetch;
    };
    const send = async (mediaHost: string) => {
        const config = { FACEBOOK_COOKIE: 'c_user=100012345; xs=SECRETSESSION', PROXY_URI: proxy };
        const response = await app.request('/facebook/post', { method: 'POST', headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify(config) }, body: JSON.stringify({ text: 'hi', media: [{ url: `http://${mediaHost}/media/a.png`, type: 'image/png' }] }) });
        return { status: response.status, message: ((await response.json()) as any).error?.message as string };
    };
    afterEach(() => {
        delete process.env.MEDIA_DIRECT_HOSTS;
    });

    test('a listed host is read without the proxy, platforms still through it', async () => {
        process.env.MEDIA_DIRECT_HOSTS = 'media.internal:8333';
        gate('media.internal:8333');
        expect((await send('media.internal:8333')).status).toBe(200);
        expect(seen.find((c) => c.host === 'media.internal:8333')).toEqual({ host: 'media.internal:8333', proxy: undefined, redirect: 'manual' });
        expect(seen.filter((c) => c.host.endsWith('facebook.com')).every((c) => c.proxy === proxy)).toBe(true);
    });
    test('any other host keeps using the proxy, and a refused tunnel is definite', async () => {
        process.env.MEDIA_DIRECT_HOSTS = 'media.internal:8333';
        gate('media.internal:9999');
        const out = await send('media.internal:9999');
        expect(out.status).toBe(422);
        expect(out.message).toStartWith('Nothing was posted on Facebook. Request to media.internal:9999 failed');
        expect(seen.every((c) => c.proxy === proxy)).toBe(true);
    });
    test('a redirect from a listed host is not followed', async () => {
        process.env.MEDIA_DIRECT_HOSTS = 'media.internal';
        gate('', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }));
        const out = await send('media.internal');
        expect(out.status).toBe(400);
        expect(seen.some((c) => c.host === 'elsewhere.example')).toBe(false);
    });
    test('a tunnel refused on the create call is definite: nothing was sent', async () => {
        process.env.MEDIA_DIRECT_HOSTS = 'media.internal';
        gate('');
        const base = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input).includes('www.facebook.com/api/graphql')) {
                throw tunnel();
            }
            return base(input, init);
        }) as typeof fetch;
        const out = await send('media.internal');
        expect(out.status).toBe(422);
        expect(out.message).toStartWith('Nothing was sent. Request to www.facebook.com failed');
    });
});
