import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { toJsonFeed } from '../src/feed';
import { countOf, getChannelFeed } from '../src/platforms/telegram';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

const message = (id: number, inner: string, time = '2026-12-09T03:04:05+00:00', views = '1.45M') =>
    `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="berita_id/${id}">${inner}<div class="tgme_widget_message_footer"><span class="tgme_widget_message_views">${views}</span><a class="tgme_widget_message_date" href="https://t.me/berita_id/${id}"><time datetime="${time}"></time></a></div></div></div>`;

const page = (messages: string) =>
    `<html><div class="tgme_channel_info"><div class="tgme_channel_info_header"><div class="tgme_channel_info_header_title"><span>Berita ID</span></div><div class="tgme_channel_info_header_labels"><i class="verified-icon"></i></div></div><div class="tgme_channel_info_counters"><div class="tgme_channel_info_counter"><span class="counter_value">12.3K</span> <span class="counter_type">subscribers</span></div></div><div class="tgme_channel_info_description">Kanal contoh</div></div>${messages}</html>`;

const serve = (body: string, status = 200, headers: Record<string, string> = {}) => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        seen.push(input.toString());
        return new Response(body, { status, headers });
    }) as unknown as typeof fetch;
    return seen;
};

describe('telegram channel', () => {
    test('countOf: dibulatkan K/M dibaca, bentuk lain dibuang', () => {
        expect(countOf('874')).toBe(874);
        expect(countOf('3.1K')).toBe(3100);
        expect(countOf('1.45M')).toBe(1450000);
        expect(countOf('12,345')).toBeUndefined();
        expect(countOf('')).toBeUndefined();
        expect(countOf(undefined)).toBeUndefined();
    });

    test('item: teks, tagar, sebutan, waktu, views, penulis = kanal; terbaru dulu', async () => {
        serve(page(message(10, '<div class="tgme_widget_message_text">Banjir <b>besar</b> #jakarta<br>cc @bnpb_id</div>') + message(11, '<div class="tgme_widget_message_text">Surut</div>', '2026-12-09T05:00:00+00:00', '874')));
        const json = toJsonFeed(await getChannelFeed('@Berita_ID'), 10) as { items: any[]; title: string };
        expect(json.items.map((i) => i._socialgate.post_id)).toEqual(['11', '10']);
        const first = json.items[1];
        expect(first.url).toBe('https://t.me/berita_id/10');
        expect(first.date_published).toBe('2026-12-09T03:04:05.000Z');
        expect(first._socialgate).toMatchObject({ platform: 'telegram', type: 'post', created_at: '2026-12-09T03:04:05.000Z' });
        expect(first._socialgate.author).toEqual({ id: 'berita_id', handle: 'berita_id', name: 'Berita ID', followers: 12300, verified: true });
        expect(first._socialgate.metrics).toEqual({ views: 1450000 });
        expect(first._socialgate.hashtags).toEqual(['jakarta']);
        expect(first._socialgate.mentions).toEqual(['bnpb_id']);
        expect(json.items[0]._socialgate.metrics).toEqual({ views: 874 });
        expect(json.title).toContain('@berita_id');
    });

    test('forward dari kanal publik = repost tanpa angka sendiri; dari sumber tersembunyi = post', async () => {
        const fwd = '<div class="tgme_widget_message_forwarded_from">Forwarded from <a class="tgme_widget_message_forwarded_from_name" href="https://t.me/Sumber_Asli/77"><span>Sumber</span></a></div><div class="tgme_widget_message_text">kabar</div>';
        const hidden = '<div class="tgme_widget_message_forwarded_from">Forwarded from <span class="tgme_widget_message_forwarded_from_name"><span></span></span></div><div class="tgme_widget_message_text">kabar lain</div>';
        serve(page(message(1, fwd) + message(2, hidden)));
        const json = toJsonFeed(await getChannelFeed('berita_id'), 10) as { items: any[] };
        const byId = Object.fromEntries(json.items.map((i) => [i._socialgate.post_id, i._socialgate]));
        expect(byId['1'].type).toBe('repost');
        expect(byId['1'].refs).toEqual({ reposted: { id: '77', handle: 'sumber_asli' } });
        expect(byId['1'].metrics).toBeUndefined();
        expect(byId['2'].type).toBe('post'); // asalnya tidak diketahui
        expect(byId['2'].refs).toBeUndefined();
    });

    test('balasan menunjuk pesan yang dibalas; pesan tanpa teks dilewati', async () => {
        const reply = '<a class="tgme_widget_message_reply" href="https://t.me/berita_id/5"><span>x</span></a><div class="tgme_widget_message_text">setuju</div>';
        serve(page(message(6, reply) + message(7, '<div class="tgme_widget_message_photo_wrap"></div>')));
        const json = toJsonFeed(await getChannelFeed('berita_id'), 10) as { items: any[] };
        expect(json.items).toHaveLength(1);
        expect(json.items[0]._socialgate.type).toBe('reply');
        expect(json.items[0]._socialgate.refs).toEqual({ reply_to: { id: '5', handle: 'berita_id' } });
    });

    test('before dikirim ke halaman pratinjau; nilai tak sah ditolak sebelum memanggil Telegram', async () => {
        const seen = serve(page(message(3, '<div class="tgme_widget_message_text">a</div>')));
        await getChannelFeed('berita_id', '441');
        expect(seen[0]).toBe('https://t.me/s/berita_id?before=441');
        await expect(getChannelFeed('berita_id', '1;x')).rejects.toMatchObject({ status: 400 });
        await expect(getChannelFeed('a b')).rejects.toMatchObject({ status: 400 });
        await expect(getChannelFeed('ab')).rejects.toMatchObject({ status: 400 });
        expect(seen).toHaveLength(1);
    });

    test('redirect = kanal tak ada/pratinjau mati (404), bentuk tak dikenal = 502', async () => {
        serve('', 302, { location: 'https://t.me/berita_id' });
        await expect(getChannelFeed('berita_id')).rejects.toMatchObject({ status: 404 });
        serve('<html>aneh</html>');
        await expect(getChannelFeed('berita_id')).rejects.toMatchObject({ status: 502 });
        serve('', 429);
        await expect(getChannelFeed('berita_id')).rejects.toMatchObject({ status: 429 });
    });

    test('rute /telegram/channel/:name terdaftar dan dilindungi kunci akses', async () => {
        const app = createApp('secret');
        expect((await app.request('/telegram/channel/berita_id')).status).toBe(401);
        expect((await app.request('/telegram/channel/ab', { headers: { authorization: 'Bearer secret' } })).status).toBe(400);
    });
});
