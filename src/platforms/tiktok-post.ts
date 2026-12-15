// Posting video TikTok lewat halaman unggah TikTok Studio dengan cookie sesi, memakai Google Chrome biasa yang
// dikendalikan extension gateway (`../chrome/driver.ts`), apa pun nilai BROWSER_DRIVER. Batas yang tidak boleh
// dilonggarkan: bukan CloakBrowser, tanpa pemalsuan UA/fingerprint/tanda tangan, tanpa solver. Captcha, verifikasi,
// atau halaman login = berhenti.
//
// Arti galat bagi pemanggil: 503 = sesi mati; 422 = pasti tidak terbit; 502 = tombol Post sudah ditekan tetapi hasilnya
// tidak jelas (mungkin sudah terbit, jangan diulang otomatis).
import { acquireBrowserSlot } from '../browser';
import { launchExtension, type ExtensionPage } from '../chrome/driver';
import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { beforeCreate } from '../publish';
import { loadMedia, type MediaInput } from './twitter-post';

/** Bisa diganti tes (halaman tiruan). */
export const tiktokUrls = { upload: 'https://www.tiktok.com/tiktokstudio/upload?lang=en' };
const captionMax = 2200;

export type Audience = 'public' | 'friends' | 'only_me';
const audienceLabels: Record<Audience, string> = { public: 'Everyone', friends: 'Friends', only_me: 'Only you' };
const anyAudience = /^\s*(Everyone|Friends|Only you)\b/;
const postAnswer = /\/(project\/post|post\/publish)\b/;

export type TiktokPostInput = { text: string; media?: MediaInput[]; replyTo?: string; audience?: Audience };

/** Batas waktu (ms); tes memendekkannya. `post` = batas sebelum tombol Post tidak ditekan lagi. */
export const tiktokTimeouts = { page: 45_000, upload: 300_000, settle: 10_000, confirm: 90_000, post: 420_000, poll: 500 };

export type TiktokLauncher = (options: { proxy?: string }) => Promise<ExtensionPage>;

let launcher: TiktokLauncher | undefined;
/** Kait tes; tanpa argumen kembali ke browser sungguhan. */
export const setTiktokLauncher = (next?: TiktokLauncher): void => {
    launcher = next;
};

export const tiktokCookies = (header: string) =>
    header.split(';').flatMap((pair) => {
        const at = pair.indexOf('=');
        const name = pair.slice(0, at).trim();
        return at > 0 && name ? [{ name, value: pair.slice(at + 1).trim(), domain: '.tiktok.com', path: '/', secure: true }] : [];
    });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const inspect = (page: ExtensionPage, selector: string) => page.inspect(selector).catch(() => null);
const visible = async (page: ExtensionPage, selector: string) => (await inspect(page, selector))?.visible ?? false;
const sameText = (text: string) => text.replaceAll('\u200b', '').replace(/\s+/g, ' ').trim();

type Blocker = 'login' | 'captcha' | 'verification';

const dialog = (pattern: RegExp) => `[role="dialog"]:has-text(${pattern})`;

/** Halaman yang tidak boleh dilewati otomatis. Teks hanya dicari di dalam dialog, supaya caption tidak ikut cocok. */
const blockerOf = async (page: ExtensionPage): Promise<Blocker | undefined> => {
    if (/\/login/.test(new URL(page.url()).pathname) || (await visible(page, '#loginContainer, [data-e2e="login-modal"]'))) {
        return 'login';
    }
    if ((await visible(page, '.captcha-verify-container, [id*="captcha-verify"], .secsdk-captcha-drag-icon')) || (await visible(page, dialog(/captcha|drag the slider|verify to continue/i)))) {
        return 'captcha';
    }
    return (await visible(page, dialog(/verify it.s you|verify your identity|verification code/i))) ? 'verification' : undefined;
};

/** Sebelum tombol Post: berhenti dengan galat yang pasti. */
const stopOnBlocker = async (page: ExtensionPage): Promise<void> => {
    const blocker = await blockerOf(page);
    if (blocker === 'login') {
        throw needsCredential('TikTok showed the login page: TIKTOK_COOKIE is expired or blocked. Nothing was posted.');
    }
    if (blocker) {
        throw new HttpError(422, `Nothing was posted on TikTok. TikTok asked for a ${blocker}, which the gateway does not solve: post this video yourself, or sign in with a browser and try again later.`);
    }
};

/** Dialog pengantar yang aman ditutup (tur fitur, tawaran cek otomatis). Dialog lain dibiarkan. */
const dismissIntro = async (page: ExtensionPage): Promise<void> => {
    await page.click([`${dialog(/automatic content check/i)} >> role=button[name=/cancel|not now/i]`]);
    await page.click(['role=button[name="Got it"]']);
};

const waitFor = async (page: ExtensionPage, ready: () => Promise<boolean>, timeoutMs: number, missing: string): Promise<void> => {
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

const postButtons = ['button[data-e2e="post_video_button"]', 'role=button[name="Post"]'];

const postButtonReady = async (page: ExtensionPage): Promise<boolean> => {
    for (const selector of postButtons) {
        const state = await inspect(page, selector);
        if (state) {
            return state.visible && state.enabled;
        }
    }
    return false;
};

/** Unggah selesai: tombol Post aktif, tak ada "Uploading", dan "Uploaded" tampil (atau tombol tetap aktif cukup lama). */
const waitForUpload = async (page: ExtensionPage): Promise<void> => {
    let readySince = 0;
    await waitFor(
        page,
        async () => {
            if (!(await postButtonReady(page)) || (await visible(page, 'text=/^uploading/i'))) {
                readySince = 0;
                return false;
            }
            readySince ||= Date.now();
            return (await visible(page, 'text=/^uploaded/i')) || Date.now() - readySince >= tiktokTimeouts.settle;
        },
        tiktokTimeouts.upload,
        'The video did not finish uploading in time (or TikTok rejected the file).'
    );
};

const editorSelector = '[contenteditable="true"]';

const writeCaption = async (page: ExtensionPage, caption: string): Promise<void> => {
    // TikTok mengisi caption dengan nama berkas: editText menggantinya
    await page.editText(editorSelector, caption);
    // Menutup saran tagar/sebutan yang menutupi halaman
    await page.press('Escape');
    if (sameText((await inspect(page, editorSelector))?.text ?? '') !== sameText(caption)) {
        throw new HttpError(422, 'Nothing was posted on TikTok. The caption in the editor does not match the requested text.');
    }
};

/** Pilih visibilitas lalu pastikan benar terpasang: tidak pernah menekan Post dengan penonton yang lain. */
const chooseAudience = async (page: ExtensionPage, audience: Audience): Promise<void> => {
    const label = audienceLabels[audience];
    const trigger = `button, [role="combobox"]:has-text(${anyAudience})`;
    await waitFor(page, () => visible(page, trigger), tiktokTimeouts.page, 'The "Who can see this post" control was not found.');
    const chosen = async () => sameText((await inspect(page, trigger))?.text ?? '').startsWith(label);
    if (!(await chosen())) {
        await page.click([trigger]);
        const option = `[role="option"]:has-text(/^\\s*${label}\\b/)`;
        await waitFor(page, () => visible(page, option), tiktokTimeouts.page, `The audience "${label}" is not offered for this account.`);
        await page.click([option]);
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

/** Jawaban TikTok atas pembuatan postingan, diisi selagi halaman hidup. */
type Answer = { id?: string; refusal?: string };

const readAnswer = (answer: Answer) => (_url: string, text: string) => {
    try {
        const body = JSON.parse(text);
        if (body?.status_code === 0) {
            answer.id = postedIdOf(body);
        } else if (body?.status_code !== undefined) {
            answer.refusal = `TikTok answered status ${Number(body.status_code)}.`;
        }
    } catch {
        // bukan JSON: tidak membuktikan apa-apa
    }
};

/** Tekan Post sekali, lalu tunggu bukti. Tanpa bukti = tidak jelas, bukan gagal. */
const publish = async (page: ExtensionPage, answer: Answer): Promise<{ id: string | null; posted: true }> => {
    try {
        // Jawaban klik yang hilang (halaman pindah) bukan bukti gagal: tetap tunggu buktinya
        const pressed = await page.clickStrict(postButtons).catch(() => true);
        if (!pressed) {
            throw new HttpError(422, 'Nothing was posted on TikTok. The Post button could not be pressed.');
        }
        const until = Date.now() + tiktokTimeouts.confirm;
        while (Date.now() < until) {
            // Daftar postingan = TikTok sudah menerima
            if (answer.id || /\/tiktokstudio\/content/.test(new URL(page.url()).pathname)) {
                // tunggu sebentar jawaban yang membawa id (halaman sudah pindah, bisa saja tak terbaca)
                for (let waited = 0; !answer.id && waited < 2_000; waited += 100) {
                    await sleep(100);
                }
                return { id: answer.id ?? null, posted: true };
            }
            const blocker = await blockerOf(page);
            if (blocker) {
                throw unclear(`TikTok showed a ${blocker} page after the Post button.`);
            }
            // Peringatan konten sebelum kirim: keputusan manusia, tidak pernah diiyakan otomatis
            if (await visible(page, dialog(/continue to post|content may be restricted/i))) {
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
    throw unclear(answer.refusal || 'TikTok did not confirm the post.');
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
    const video = await beforeCreate('TikTok', () => loadMedia(media[0]!));
    if (video.category !== 'tweet_video') {
        throw badRequest('A TikTok post needs a video.');
    }

    const started = Date.now();
    const release = await acquireBrowserSlot();
    let page: ExtensionPage | undefined;
    const answer: Answer = {};
    try {
        const tab = await beforeCreate('TikTok', async () => {
            page = await (launcher ?? launchExtension)({ proxy: getEnv('PROXY_URI') });
            await page.setCookies(tiktokCookies(cookie));
            const { hostname } = new URL(tiktokUrls.upload);
            await page.watchJson([hostname.endsWith('tiktok.com') ? '*://*.tiktok.com/*' : `*://${hostname}/*`], postAnswer, readAnswer(answer));
            await page.goto(tiktokUrls.upload);
            const fileField = 'input[type="file"]';
            await waitFor(page, async () => (await inspect(page!, fileField)) !== null, tiktokTimeouts.page, 'The upload page has no file field, TikTok may have changed it.');
            const quicktime = video.type === 'video/quicktime';
            await page.upload(fileField, { name: quicktime ? 'upload.mov' : 'upload.mp4', type: video.type, bytes: video.bytes });
            await waitForUpload(page);
            await writeCaption(page, caption);
            await chooseAudience(page, input.audience ?? 'public');
            await stopOnBlocker(page);
            if (Date.now() - started > tiktokTimeouts.post) {
                // pemanggil sudah hampir menyerah: menekan Post sekarang berarti hasilnya tak sampai
                throw new HttpError(422, 'Nothing was posted on TikTok. Preparing the post took too long.');
            }
            return page;
        });
        return await publish(tab, answer);
    } finally {
        await page?.close().catch(() => undefined);
        release();
    }
};
