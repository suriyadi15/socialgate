import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { clearCache } from '../src/cache';

const app = createApp('k');
const meta = '<script>["LSD",[],{"token":"LSDTOKEN"}]["DTSGInitialData",[],{"token":"DTSGTOKEN"}]"client_revision":7,"csrf_token":"CSRFTOKEN"</script>';
// PNG 1080x1080: signature + IHDR is all `imageSize` reads
const png = (() => {
    const b = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b);
    b.writeUInt32BE(1080, 16);
    b.writeUInt32BE(1080, 20);
    return b.toString('base64');
})();

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
    clearCache();
});

const run = async (claim: string | undefined) => {
    const seen: Record<string, Record<string, string>> = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (pathname === '/') {
            seen.home = headers;
            return new Response(meta, { headers: { 'set-cookie': 'csrftoken=CSRFTOKEN' } });
        }
        if (pathname.includes('fxcal')) {
            return new Response('{}', { headers: claim ? { 'x-ig-set-www-claim': claim } : {} });
        }
        if (pathname.includes('rupload')) {
            seen.upload = headers;
            return new Response('{"status":"ok"}');
        }
        seen.configure = headers;
        return new Response('{"status":"ok","media":{"id":"1_2","code":"abc","caption":{"text":"halo"}}}');
    }) as typeof fetch;
    const response = await app.request('/instagram/post', {
        method: 'POST',
        headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify({ INSTAGRAM_COOKIE: 'sessionid=S' }) },
        body: JSON.stringify({ text: 'halo', media: [{ data: png, type: 'image/png' }] }),
    });
    return { response, seen };
};

describe('header posting Instagram', () => {
    test('configure memakai claim asli, max-touch-points, tanpa x-fb-lsd, identitas browser sama', async () => {
        const { response, seen } = await run('hmac.CLAIM');
        expect(response.status).toBe(200);
        expect(seen.configure['x-ig-www-claim']).toBe('hmac.CLAIM');
        expect(seen.configure['x-ig-max-touch-points']).toBe('0');
        expect(seen.configure['x-instagram-ajax']).toBe('7');
        expect(seen.configure).not.toHaveProperty('x-fb-lsd');
        expect(seen.upload['content-type']).toBe('image/png');
        expect(seen.upload['sec-fetch-site']).toBe('same-site');
        for (const request of [seen.home, seen.upload, seen.configure]) {
            expect(request['user-agent']).toContain('Chrome/159');
            expect(request['sec-ch-ua-platform']).toBe('"Linux"');
        }
        expect(seen.upload['x-web-session-id']).toBe(seen.configure['x-web-session-id']);
    });
    test('tanpa claim posting tetap jalan dengan "0"', async () => {
        const { response, seen } = await run(undefined);
        expect(response.status).toBe(200);
        expect(seen.configure['x-ig-www-claim']).toBe('0');
    });
});
