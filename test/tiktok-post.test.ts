// Alur posting TikTok dijalankan di Chromium sungguhan terhadap halaman tiruan (semua permintaan ke tiktok.com
// dicegat): tanpa akun, tanpa jaringan ke TikTok. Dilewati bila tak ada Chromium (`TIKTOK_CHROMIUM_PATH`).
import { existsSync } from 'node:fs';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { type BrowserContext, chromium } from 'playwright-core';

import { createApp } from '../src/app';
import { resetBrowserPool } from '../src/browser';
import { chromiumProxy, launchChromium, postedIdOf, setTiktokLauncher, tiktokCookies, tiktokTimeouts } from '../src/platforms/tiktok-post';

const app = createApp('k');
const binary = [process.env.TIKTOK_CHROMIUM_PATH, '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p): p is string => !!p && existsSync(p));

type Scenario = {
    audiences?: string[];
    onPost?: 'accept' | 'reload' | 'silent' | 'captcha' | 'warning';
    upload?: 'ok' | 'never' | 'captcha';
    login?: boolean;
    sticky?: boolean;
};

const html = (s: Scenario) => `<!doctype html><meta charset="utf-8"><body>
<input type="file" accept="video/*">
<div id="form" hidden>
  <div id="status">Uploading 10%</div>
  <div id="caption" contenteditable="true">upload</div>
  <h3>Who can see this post</h3>
  <button type="button" id="who">Everyone</button>
  <div id="list" role="listbox" hidden>${(s.audiences ?? ['Everyone', 'Friends', 'Only you']).map((a) => `<div role="option">${a}</div>`).join('')}</div>
  <button type="button" data-e2e="post_video_button" disabled>Post</button>
</div>
<script>
const $ = (q) => document.querySelector(q);
const dialog = (text) => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.textContent = text; document.body.append(d); };
$('input').onchange = () => {
  $('#form').hidden = false;
  if (${JSON.stringify(s.upload ?? 'ok')} === 'captcha') return dialog('Drag the slider to verify to continue');
  if (${JSON.stringify(s.upload ?? 'ok')} === 'ok') setTimeout(() => { $('#status').textContent = 'Uploaded'; $('[data-e2e]').disabled = false; }, 100);
};
$('#who').onclick = () => { $('#list').hidden = false; };
for (const o of document.querySelectorAll('[role=option]')) o.onclick = () => { if (!${!!s.sticky}) $('#who').textContent = o.textContent; $('#list').hidden = true; };
$('[data-e2e]').onclick = async () => {
  const mode = ${JSON.stringify(s.onPost ?? 'accept')};
  if (mode === 'captcha') return dialog('Verify to continue');
  if (mode === 'warning') return dialog('Continue to post? Your content may be restricted');
  const sent = { caption: $('#caption').innerText, audience: $('#who').textContent };
  await fetch('/tiktok/web/project/post/v1/', { method: 'POST', body: JSON.stringify(sent) });
  // seperti SPA (alamat berganti di tempat) atau pemuatan halaman baru (jawaban POST bisa terbuang)
  if (mode === 'accept') history.pushState({}, '', '/tiktokstudio/content');
  if (mode === 'reload') location.href = '/tiktokstudio/content';
};
</script>`;

let video: Buffer;
let sent: { caption: string; audience: string }[] = [];
let posts = 0;

const serve = (scenario: Scenario) => {
    setTiktokLauncher(async ({ profileDir }) => {
        const context: BrowserContext = await chromium.launchPersistentContext(profileDir, { executablePath: binary, headless: true, locale: 'en-US' });
        await context.route('**/*', async (route) => {
            const url = new URL(route.request().url());
            if (url.pathname.startsWith('/tiktok/web/project/post')) {
                posts++;
                sent.push(JSON.parse(route.request().postData() ?? '{}'));
                return scenario.onPost === 'silent' ? route.fulfill({ body: 'x' }) : route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status_code: 0, single_post_resp_list: [{ item_id: '7300000000000000001' }] }) });
            }
            if (url.pathname === '/tiktokstudio/upload') {
                if (scenario.login) {
                    return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("/login?redirect=1")</script>' });
                }
                return route.fulfill({ contentType: 'text/html', body: html(scenario) });
            }
            return route.fulfill({ contentType: 'text/html', body: '<body>ok</body>' });
        });
        return context;
    });
};

const post = async (body: Record<string, unknown> = {}, env: Record<string, string> = { TIKTOK_COOKIE: 'sessionid=fake; sid_tt=fake' }) => {
    const response = await app.request('/tiktok/post', {
        method: 'POST',
        headers: { authorization: 'Bearer k', 'x-gate-config': JSON.stringify(env) },
        body: JSON.stringify({ text: 'Menu sekolah pekan ini.\nCek posko #InfoContoh', media: [{ data: video.toString('base64'), type: 'video/mp4' }], ...body }),
    });
    const json = (await response.json()) as any;
    return { status: response.status, json, message: String(json.error?.message ?? '') };
};

describe('pembantu', () => {
    test('proxy: http dengan sandi, socks tanpa sandi; socks bersandi ditolak', () => {
        expect(chromiumProxy('http://u:p%40ss@host:8080')).toEqual({ server: 'http://host:8080', username: 'u', password: 'p@ss' });
        expect(chromiumProxy('socks5h://host:1080')).toEqual({ server: 'socks5://host:1080' });
        expect(() => chromiumProxy('socks5://u:p@host:1080')).toThrow('SOCKS');
    });
    test('cookie hanya untuk tiktok.com', () => {
        expect(tiktokCookies('sessionid=a=b; ; rusak')).toEqual([{ name: 'sessionid', value: 'a=b', domain: '.tiktok.com', path: '/', secure: true }]);
    });
    test('id postingan dicari di mana pun; angka pendek diabaikan', () => {
        expect(postedIdOf({ a: [{ item_id: '7300000000000000001' }] })).toBe('7300000000000000001');
        expect(postedIdOf({ item_id: '0' })).toBeUndefined();
    });
    test('permintaan tak sah ditolak sebelum browser dibuka', async () => {
        video = Buffer.from('x');
        for (const [body, status] of [[{ media: [] }, 400], [{ replyTo: 'x' }, 400], [{ text: 'a'.repeat(2201) }, 400], [{ audience: 'all' }, 400]] as const) {
            expect((await post(body)).status).toBe(status);
        }
        expect((await post({}, {})).status).toBe(503);
    });
});

describe.skipIf(!binary)('POST /tiktok/post di Chromium dengan halaman tiruan', () => {
    const saved = { ...tiktokTimeouts };
    beforeAll(() => {
        video = Buffer.from('bukan video sungguhan, halaman tiruan tidak membacanya');
        Object.assign(tiktokTimeouts, { page: 4_000, upload: 3_000, confirm: 2_000, poll: 100, settle: 60_000 });
    });
    afterAll(() => {
        Object.assign(tiktokTimeouts, saved);
        setTiktokLauncher(launchChromium);
    });
    afterEach(() => {
        sent = [];
        posts = 0;
        resetBrowserPool();
    });

    test('caption dan visibilitas terpasang, id dikembalikan', async () => {
        serve({});
        const { status, json } = await post({ audience: 'only_me' });
        expect(json).toEqual({ id: '7300000000000000001', posted: true });
        expect(status).toBe(200);
        expect(posts).toBe(1);
        expect(sent[0]!.audience).toBe('Only you');
        expect(sent[0]!.caption.replace(/\s+/g, ' ').trim()).toBe('Menu sekolah pekan ini. Cek posko #InfoContoh');
    }, 30_000);

    test('daftar postingan tampil walau id tak terbaca: tetap terbit', async () => {
        serve({ onPost: 'reload' });
        const { status, json } = await post();
        expect(status).toBe(200);
        expect(json.posted).toBe(true);
    }, 30_000);

    test('halaman login = sesi mati (503), tidak ada yang dikirim', async () => {
        serve({ login: true });
        const { status, message } = await post();
        expect(status).toBe(503);
        expect(message).toContain('login');
        expect(posts).toBe(0);
    }, 30_000);

    for (const [name, scenario, text] of [
        ['captcha saat unggah', { upload: 'captcha' }, 'captcha'],
        ['unggah tak selesai', { upload: 'never' }, 'did not finish'],
        ['visibilitas tak ditawarkan', { audiences: ['Everyone'] }, 'not offered'],
        ['visibilitas tak terpasang', { sticky: true }, 'could not be set'],
        ['peringatan konten setelah Post', { onPost: 'warning' }, 'restricted'],
    ] as const) {
        test(`422 pasti gagal: ${name}`, async () => {
            serve(scenario as Scenario);
            const { status, message } = await post({ audience: 'only_me' });
            expect(message).toContain(text);
            expect(status).toBe(422);
            expect(posts).toBe(0);
        }, 30_000);
    }

    for (const [name, scenario] of [
        ['tanpa jawaban yang jelas', { onPost: 'silent' }],
        ['captcha setelah Post', { onPost: 'captcha' }],
    ] as const) {
        test(`502 mungkin sudah terbit: ${name}`, async () => {
            serve(scenario as Scenario);
            const { status, message } = await post();
            expect(message).toContain('may have been posted');
            expect(status).toBe(502);
        }, 30_000);
    }
});

describe('GET /tiktok/session', () => {
    const real = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = real;
    });
    const session = async (status: number, body: string) => {
        globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
        return (await app.request('/tiktok/session', { headers: { authorization: 'Bearer k', 'x-gate-config': '{"TIKTOK_COOKIE":"sessionid=fake"}' } })).status;
    };

    test('hidup hanya bila TikTok menyebut akunnya; mati hanya bila TikTok sendiri bilang begitu', async () => {
        expect(await session(200, '{"data":{"user_id_str":"7","username":"a"},"message":"success"}')).toBe(200);
        // jawaban asli TikTok untuk cookie yang sudah keluar
        expect(await session(200, '{"data":{"error_code":13,"name":"session_expired"},"message":"error"}')).toBe(503);
        expect(await session(200, '<html>please verify</html>')).toBe(502);
    });
});
