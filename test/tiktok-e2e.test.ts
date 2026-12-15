// Posting TikTok dengan Google Chrome dan extension sungguhan terhadap halaman tiruan lokal. Hanya jalan dengan
// BROWSER_E2E=1 (butuh Chrome dan hak menulis policy, mis. di dalam container).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { setTiktokLauncher, tiktokTimeouts, tiktokUrls } from '../src/platforms/tiktok-post';
import { uploadHtml } from './fixtures/tiktok-upload';

describe.skipIf(process.env.BROWSER_E2E !== '1')('POST /tiktok/post di Chrome dengan extension', () => {
    const app = createApp('k');
    const sent: { caption: string; audience: string; file: number }[] = [];
    let site: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
        setTiktokLauncher();
        site = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            async fetch(request) {
                const { pathname } = new URL(request.url);
                if (pathname.startsWith('/tiktok/web/project/post')) {
                    sent.push((await request.json()) as (typeof sent)[number]);
                    return Response.json({ status_code: 0, single_post_resp_list: [{ item_id: '7300000000000000001' }] });
                }
                const html = pathname === '/tiktokstudio/upload' ? uploadHtml({}) : '<body>ok</body>';
                return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
            },
        });
        tiktokUrls.upload = `http://127.0.0.1:${site.port}/tiktokstudio/upload`;
        Object.assign(tiktokTimeouts, { settle: 60_000 });
    });
    afterAll(() => site.stop(true));

    test('unggah bertahap, caption dua baris, visibilitas, dan id dari jawaban halaman', async () => {
        // lebih dari satu potongan unggah
        const video = Buffer.alloc(7 * 1024 * 1024, 1);
        const response = await app.request('/tiktok/post', {
            method: 'POST',
            headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify({ TIKTOK_COOKIE: 'sessionid=fake' }) },
            body: JSON.stringify({ text: 'Menu sekolah pekan ini.\nCek posko #InfoContoh', audience: 'only_me', media: [{ data: video.toString('base64'), type: 'video/mp4' }] }),
        });
        expect(await response.json()).toEqual({ id: '7300000000000000001', posted: true });
        expect(sent).toHaveLength(1);
        expect(sent[0]!.audience).toBe('Only you');
        expect(sent[0]!.file).toBe(video.length);
        expect(sent[0]!.caption.replace(/\s+/g, ' ').trim()).toBe('Menu sekolah pekan ini. Cek posko #InfoContoh');
    }, 180_000);
});
