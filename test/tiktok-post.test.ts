// Alur posting TikTok terhadap halaman tiruan berskenario (menggantikan browser): tanpa Chrome, tanpa akun, tanpa
// jaringan. Chrome dan extension sungguhan diuji di test/tiktok-e2e.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { resetBrowserPool } from '../src/browser';
import type { ElementState, ExtensionPage } from '../src/chrome/driver';
import { postedIdOf, setTiktokLauncher, tiktokCookies, tiktokTimeouts } from '../src/platforms/tiktok-post';
import type { Scenario } from './fixtures/tiktok-upload';

const app = createApp('k');

let video: Buffer;
let sent: { caption: string; audience: string }[] = [];
let posts = 0;
let closed = 0;

const state = (visible: boolean, extra: Partial<ElementState> = {}): ElementState | null => (visible ? { visible: true, enabled: true, text: '', ...extra } : null);
const hasText = (selector: string) => {
    const [, pattern, flags] = selector.match(/:has-text\(\/(.*)\/([a-z]*)\)/s)!;
    return new RegExp(pattern!, flags);
};

/** Halaman unggah tiruan: menjawab selektor yang dipakai tiktok-post.ts menurut skenario. */
const serve = (s: Scenario) => {
    setTiktokLauncher(async () => {
        const audiences = s.audiences ?? ['Everyone', 'Friends', 'Only you'];
        let url = 'about:blank';
        let file: 'none' | 'uploading' | 'done' = 'none';
        let caption = 'upload';
        let audience = 'Everyone';
        let listOpen = false;
        let dialog = '';
        let answer: (url: string, body: string) => void = () => undefined;
        const inspect = async (selector: string): Promise<ElementState | null> => {
            if (selector.startsWith('[role="dialog"]')) return state(!!dialog && hasText(selector).test(dialog));
            if (selector === 'input[type="file"]') return state(!url.includes('/login'));
            if (selector === 'button[data-e2e="post_video_button"]') return state(file !== 'none', { enabled: file === 'done' });
            if (selector === 'text=/^uploading/i') return state(file === 'uploading');
            if (selector === 'text=/^uploaded/i') return state(file === 'done');
            if (selector === '[contenteditable="true"]') return state(true, { text: caption });
            if (selector.startsWith('button, [role="combobox"]')) return state(true, { text: audience });
            if (selector.startsWith('[role="option"]')) return state(listOpen && audiences.some((a) => hasText(selector).test(a)));
            return null;
        };
        const click = async ([selector]: string[]): Promise<boolean> => {
            if (selector!.startsWith('button, [role="combobox"]')) listOpen = true;
            else if (selector!.startsWith('[role="option"]')) {
                if (!s.sticky) audience = audiences.find((a) => hasText(selector!).test(a))!;
                listOpen = false;
            } else return false;
            return true;
        };
        return {
            setCookies: async () => undefined,
            watchJson: async (_matches, _pattern, listener) => void (answer = listener),
            goto: async (to) => void (url = s.login ? 'https://www.tiktok.com/login?redirect=1' : to),
            url: () => url,
            inspect,
            click,
            upload: async () => {
                if (s.upload === 'captcha') dialog = 'Drag the slider to verify to continue';
                else file = s.upload === 'never' ? 'uploading' : 'done';
            },
            editText: async (_selector, text) => void (caption = text),
            press: async () => undefined,
            clickStrict: async () => {
                const mode = s.onPost ?? 'accept';
                if (mode === 'captcha') dialog = 'Verify to continue';
                else if (mode === 'warning') dialog = 'Continue to post? Your content may be restricted';
                else {
                    posts++;
                    sent.push({ caption, audience });
                    if (mode === 'accept') answer('https://www.tiktok.com/tiktok/web/project/post/v1/', JSON.stringify({ status_code: 0, single_post_resp_list: [{ item_id: '7300000000000000001' }] }));
                    if (mode !== 'silent') url = 'https://www.tiktok.com/tiktokstudio/content';
                }
                return true;
            },
            close: async () => void closed++,
        } as Partial<ExtensionPage> as ExtensionPage;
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

describe('POST /tiktok/post dengan halaman tiruan', () => {
    const saved = { ...tiktokTimeouts };
    beforeAll(() => {
        video = Buffer.from('bukan video sungguhan, halaman tiruan tidak membacanya');
        Object.assign(tiktokTimeouts, { page: 4_000, upload: 3_000, confirm: 2_000, poll: 100, settle: 60_000 });
    });
    afterAll(() => {
        Object.assign(tiktokTimeouts, saved);
        setTiktokLauncher();
    });
    afterEach(() => {
        sent = [];
        posts = 0;
        closed = 0;
        resetBrowserPool();
    });

    test('caption dan visibilitas terpasang, id dikembalikan', async () => {
        serve({});
        const { status, json } = await post({ audience: 'only_me' });
        expect(json).toEqual({ id: '7300000000000000001', posted: true });
        expect(status).toBe(200);
        expect(posts).toBe(1);
        expect(closed).toBe(1);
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
    const sessionReply = async (status: number, body: string) => {
        globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
        return app.request('/tiktok/session', { headers: { authorization: 'Bearer k', 'x-gate-config': '{"TIKTOK_COOKIE":"sessionid=fake"}' } });
    };
    const session = async (status: number, body: string) => (await sessionReply(status, body)).status;

    test('hidup hanya bila TikTok menyebut akunnya; mati hanya bila TikTok sendiri bilang begitu', async () => {
        expect(await session(200, '{"data":{"user_id_str":"7","username":"a"},"message":"success"}')).toBe(200);
        // jawaban asli TikTok untuk cookie yang sudah keluar
        expect(await session(200, '{"data":{"error_code":13,"name":"session_expired"},"message":"error"}')).toBe(503);
        expect(await session(200, '<html>please verify</html>')).toBe(502);
    });

    test('avatar_url ikut dari jawaban yang sama bila https; selain itu dilepas', async () => {
        const withAvatar = await sessionReply(200, '{"data":{"user_id_str":"7","username":"a","avatar_url":"https://p16.example/a.jpeg"}}');
        expect(await withAvatar.json()).toEqual({ account: { id: '7', username: 'a', avatar_url: 'https://p16.example/a.jpeg' } });
        const without = await sessionReply(200, '{"data":{"user_id_str":"7","username":"a","avatar_url":"javascript:1"}}');
        expect(await without.json()).toEqual({ account: { id: '7', username: 'a' } });
    });
});
