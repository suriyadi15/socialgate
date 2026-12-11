// Posting video TikTok lewat halaman unggah TikTok Studio dengan cookie sesi, memakai Chromium BIASA yang
// terang-terangan. Batas yang tidak boleh dilonggarkan: bukan CloakBrowser, tanpa stealth, tanpa pemalsuan
// UA/fingerprint/tanda tangan, tanpa solver (`navigator.webdriver` tetap true). Captcha, verifikasi, atau halaman
// login = berhenti.
//
// Arti galat bagi pemanggil: 503 = sesi mati; 422 = pasti tidak terbit; 502 = tombol Post sudah ditekan tetapi hasilnya
// tidak jelas (mungkin sudah terbit, jangan diulang otomatis).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type BrowserContext, chromium, type Locator, type Page } from 'playwright-core';

import { acquireBrowserSlot, createProfile, isHeaded, removeProfile } from '../browser';
import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { beforeCreate } from '../publish';
import { loadMedia, type MediaInput } from './twitter-post';

export const uploadUrl = 'https://www.tiktok.com/tiktokstudio/upload?lang=en';
const captionMax = 2200;

export type Audience = 'public' | 'friends' | 'only_me';
const audienceLabels: Record<Audience, string> = { public: 'Everyone', friends: 'Friends', only_me: 'Only you' };
const anyAudience = /^\s*(Everyone|Friends|Only you)\b/;

export type TiktokPostInput = { text: string; media?: MediaInput[]; replyTo?: string; audience?: Audience };

/** Batas waktu (ms); tes memendekkannya. `post` = batas sebelum tombol Post tidak ditekan lagi. */
export const tiktokTimeouts = { page: 45_000, upload: 300_000, settle: 10_000, confirm: 90_000, post: 420_000, poll: 500 };

export type ProxyOptions = { server: string; username?: string; password?: string };
export type TiktokLauncher = (options: { profileDir: string; proxy?: ProxyOptions }) => Promise<BrowserContext>;

/** Chromium dari sistem operasi, dengan setelan bawaan Playwright: tidak ada argumen penyamaran. */
export const launchChromium: TiktokLauncher = ({ profileDir, proxy }) =>
    chromium.launchPersistentContext(profileDir, {
        executablePath: process.env.TIKTOK_CHROMIUM_PATH || '/usr/bin/chromium',
        headless: !isHeaded(),
        // Selektor mencocokkan label bahasa Inggris
        locale: 'en-US',
        proxy,
        args: ['--disable-dev-shm-usage'],
        timeout: 30_000,
    });

let launcher: TiktokLauncher = launchChromium;
/** Kait tes. */
export const setTiktokLauncher = (next: TiktokLauncher): void => {
    launcher = next;
};

/** Proxy akun dalam bentuk Chromium. Chromium tidak bisa SOCKS berkata sandi: tolak, jangan jatuh ke IP server. */
export const chromiumProxy = (value: string | undefined): ProxyOptions | undefined => {
    if (!value) {
        return undefined;
    }
    const url = new URL(value);
    const socks = url.protocol.startsWith('socks');
    if (socks && (url.username || url.password)) {
        throw badRequest('TikTok posting cannot use a SOCKS proxy with a password (Chromium does not support it), use an http(s) proxy for this account. Nothing was posted.');
    }
    return {
        server: `${socks ? 'socks5' : url.protocol.slice(0, -1)}://${url.host}`,
        ...(url.username && { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }),
    };
};

export const tiktokCookies = (header: string) =>
    header.split(';').flatMap((pair) => {
        const at = pair.indexOf('=');
        const name = pair.slice(0, at).trim();
        return at > 0 && name ? [{ name, value: pair.slice(at + 1).trim(), domain: '.tiktok.com', path: '/', secure: true }] : [];
    });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const visible = (locator: Locator) => locator.first().isVisible().catch(() => false);
const sameText = (text: string) => text.replaceAll('​', '').replace(/\s+/g, ' ').trim();

type Blocker = 'login' | 'captcha' | 'verification';

/** Halaman yang tidak boleh dilewati otomatis. Teks hanya dicari di dalam dialog, supaya caption tidak ikut cocok. */
const blockerOf = async (page: Page): Promise<Blocker | undefined> => {
    if (/\/login/.test(new URL(page.url()).pathname) || (await visible(page.locator('#loginContainer, [data-e2e="login-modal"]')))) {
        return 'login';
    }
    const dialogs = page.locator('[role="dialog"]');
    if ((await visible(page.locator('.captcha-verify-container, [id*="captcha-verify"], .secsdk-captcha-drag-icon'))) || (await visible(dialogs.filter({ hasText: /captcha|drag the slider|verify to continue/i })))) {
        return 'captcha';
    }
    return (await visible(dialogs.filter({ hasText: /verify it.s you|verify your identity|verification code/i }))) ? 'verification' : undefined;
};

/** Sebelum tombol Post: berhenti dengan galat yang pasti. */
const stopOnBlocker = async (page: Page): Promise<void> => {
    const blocker = await blockerOf(page);
    if (blocker === 'login') {
        throw needsCredential('TikTok showed the login page: TIKTOK_COOKIE is expired or blocked. Nothing was posted.');
    }
    if (blocker) {
        throw new HttpError(422, `Nothing was posted on TikTok. TikTok asked for a ${blocker}, which the gateway does not solve: post this video yourself, or sign in with a browser and try again later.`);
    }
};

/** Dialog pengantar yang aman ditutup (tur fitur, tawaran cek otomatis). Dialog lain dibiarkan. */
const dismissIntro = async (page: Page): Promise<void> => {
    const offer = page.locator('[role="dialog"]').filter({ hasText: /automatic content check/i }).getByRole('button', { name: /cancel|not now/i });
    for (const button of [offer, page.getByRole('button', { name: 'Got it', exact: true })]) {
        if (await visible(button)) {
            await button.first().click({ timeout: 5_000 }).catch(() => undefined);
        }
    }
};

const waitFor = async (page: Page, ready: () => Promise<boolean>, timeoutMs: number, missing: string): Promise<void> => {
    const until = Date.now() + timeoutMs;
    for (;;) {
        await stopOnBlocker(page);
        await dismissIntro(page);
        if (await ready()) {
            return;
        }
        if (Date.now() > until) {
            throw new HttpError(422, `Nothing was posted on TikTok. ${missing}`);
        }
        await sleep(tiktokTimeouts.poll);
    }
};

const postButtonOf = (page: Page) => page.locator('button[data-e2e="post_video_button"]').or(page.getByRole('button', { name: 'Post', exact: true })).first();

/** Unggah selesai: tombol Post aktif, tak ada "Uploading", dan "Uploaded" tampil (atau tombol tetap aktif cukup lama). */
const waitForUpload = async (page: Page): Promise<void> => {
    let readySince = 0;
    await waitFor(
        page,
        async () => {
            const button = postButtonOf(page);
            const ready = (await visible(button)) && (await button.isEnabled().catch(() => false)) && !(await visible(page.getByText(/^uploading/i)));
            if (!ready) {
                readySince = 0;
                return false;
            }
            readySince ||= Date.now();
            return (await visible(page.getByText(/^uploaded/i))) || Date.now() - readySince >= tiktokTimeouts.settle;
        },
        tiktokTimeouts.upload,
        'The video did not finish uploading in time (or TikTok rejected the file).'
    );
};

const writeCaption = async (page: Page, caption: string): Promise<void> => {
    const editor = page.locator('[contenteditable="true"]').first();
    // TikTok mengisi caption dengan nama berkas: kosongkan dulu
    await editor.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    for (const [index, line] of caption.split('\n').entries()) {
        if (index > 0) {
            await page.keyboard.press('Enter');
        }
        if (line) {
            await page.keyboard.insertText(line);
        }
    }
    // Menutup saran tagar/sebutan yang menutupi halaman
    await page.keyboard.press('Escape');
    if (sameText(await editor.innerText()) !== sameText(caption)) {
        throw new HttpError(422, 'Nothing was posted on TikTok. The caption in the editor does not match the requested text.');
    }
};

/** Pilih visibilitas lalu pastikan benar terpasang: tidak pernah menekan Post dengan penonton yang lain. */
const chooseAudience = async (page: Page, audience: Audience): Promise<void> => {
    const label = audienceLabels[audience];
    const trigger = page.locator('button, [role="combobox"]').filter({ hasText: anyAudience }).first();
    await waitFor(page, () => visible(trigger), tiktokTimeouts.page, 'The "Who can see this post" control was not found.');
    const chosen = async () => sameText(await trigger.innerText()).startsWith(label);
    if (!(await chosen())) {
        await trigger.click();
        const option = page.getByRole('option').filter({ hasText: new RegExp(`^\\s*${label}\\b`) }).first();
        await waitFor(page, () => visible(option), tiktokTimeouts.page, `The audience "${label}" is not offered for this account.`);
        await option.click();
        await waitFor(page, chosen, tiktokTimeouts.page, `The audience could not be set to "${label}".`);
    }
};

/** Id video dari jawaban pembuatan postingan, di mana pun letaknya. Murni. */
export const postedIdOf = (body: unknown): string | undefined => {
    if (!body || typeof body !== 'object') {
        return undefined;
    }
    for (const [key, value] of Object.entries(body)) {
        if ((key === 'item_id' || key === 'aweme_id') && /^\d{15,25}$/.test(String(value))) {
            return String(value);
        }
        const nested = postedIdOf(value);
        if (nested) {
            return nested;
        }
    }
    return undefined;
};

const unclear = (reason: string) => new HttpError(502, `${reason} The video may have been posted on TikTok: check the account before trying again.`);

/** Tekan Post sekali, lalu tunggu bukti. Tanpa bukti = tidak jelas, bukan gagal. */
const publish = async (page: Page): Promise<{ id: string | null; posted: true }> => {
    let id: string | undefined;
    let refusal = '';
    let reading: Promise<unknown> = Promise.resolve();
    page.on('response', (response) => {
        if (response.request().method() !== 'POST' || !/\/(project\/post|post\/publish)\b/.test(new URL(response.url()).pathname)) {
            return;
        }
        reading = response
            .json()
            .then((body: any) => {
                if (body?.status_code === 0) {
                    id = postedIdOf(body);
                } else if (body?.status_code !== undefined) {
                    refusal = `TikTok answered status ${Number(body.status_code)}.`;
                }
            })
            .catch(() => undefined);
    });
    try {
        await postButtonOf(page).click({ timeout: 10_000 });
        const until = Date.now() + tiktokTimeouts.confirm;
        while (Date.now() < until) {
            // Daftar postingan = TikTok sudah menerima
            if (id || /\/tiktokstudio\/content/.test(new URL(page.url()).pathname)) {
                // tunggu sebentar jawaban yang membawa id (halaman sudah pindah, bisa saja tak terbaca)
                await sleep(tiktokTimeouts.poll);
                await Promise.race([reading, sleep(5_000)]);
                return { id: id ?? null, posted: true };
            }
            const blocker = await blockerOf(page);
            if (blocker) {
                throw unclear(`TikTok showed a ${blocker} page after the Post button.`);
            }
            // Peringatan konten sebelum kirim: keputusan manusia, tidak pernah diiyakan otomatis
            const warning = page.locator('[role="dialog"]').filter({ hasText: /continue to post|content may be restricted/i });
            if (await visible(warning)) {
                throw new HttpError(422, 'Nothing was posted on TikTok. TikTok warns that this content may be restricted: review the video and post it yourself if it is fine.');
            }
            await sleep(tiktokTimeouts.poll);
        }
    } catch (error) {
        if (error instanceof HttpError) {
            throw error;
        }
        throw unclear(`${(error as Error)?.name ?? 'Error'} after pressing Post.`);
    }
    throw unclear(refusal || 'TikTok did not confirm the post.');
};

export const postTiktok = async (input: TiktokPostInput) => {
    const cookie = getEnv('TIKTOK_COOKIE');
    if (!cookie) {
        throw needsCredential('Posting to TikTok needs TIKTOK_COOKIE.');
    }
    if (input.replyTo) {
        throw badRequest('TikTok comments are not supported, only video posts.');
    }
    const media = input.media ?? [];
    if (media.length !== 1) {
        throw badRequest('A TikTok post needs exactly one video.');
    }
    const caption = input.text.replace(/\r\n?/g, '\n').trim();
    if (caption.length > captionMax) {
        throw badRequest(`A TikTok caption is at most ${captionMax} characters.`);
    }
    const proxy = chromiumProxy(getEnv('PROXY_URI'));
    const video = await beforeCreate('TikTok', () => loadMedia(media[0]!));
    if (video.category !== 'tweet_video') {
        throw badRequest('A TikTok post needs a video.');
    }

    const started = Date.now();
    const release = await acquireBrowserSlot();
    let context: BrowserContext | undefined;
    let profileDir: string | undefined;
    try {
        const page = await beforeCreate('TikTok', async () => {
            profileDir = createProfile();
            const file = join(profileDir, video.type === 'video/quicktime' ? 'upload.mov' : 'upload.mp4');
            writeFileSync(file, video.bytes);
            context = await launcher({ profileDir, proxy });
            await context.addCookies(tiktokCookies(cookie));
            const tab = context.pages()[0] ?? (await context.newPage());
            await tab.goto(uploadUrl, { waitUntil: 'domcontentloaded', timeout: tiktokTimeouts.page });
            const fileField = tab.locator('input[type="file"]').first();
            await waitFor(tab, async () => (await fileField.count()) > 0, tiktokTimeouts.page, 'The upload page has no file field, TikTok may have changed it.');
            await fileField.setInputFiles(file);
            await waitForUpload(tab);
            await writeCaption(tab, caption);
            await chooseAudience(tab, input.audience ?? 'public');
            await stopOnBlocker(tab);
            if (Date.now() - started > tiktokTimeouts.post) {
                // pemanggil sudah hampir menyerah: menekan Post sekarang berarti hasilnya tak sampai
                throw new HttpError(422, 'Nothing was posted on TikTok. Preparing the post took too long.');
            }
            return tab;
        });
        return await publish(page);
    } finally {
        await context?.close().catch(() => undefined);
        if (profileDir) {
            removeProfile(profileDir);
        }
        release();
    }
};
