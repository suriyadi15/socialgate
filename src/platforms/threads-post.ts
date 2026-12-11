// Posting dan balasan Threads lewat endpoint web app (cookie sesi Instagram = THREADS_COOKIE).
import { randomUUID } from 'node:crypto';

import { getEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { request } from '../http';
import { beforeCreate, diagnosed, secretsOf } from '../publish';
import { imageSize } from './image-size';
import { mp4Info } from './mp4-info';
import { shortcodeToId } from './shortcode';
import { loadMedia, type MediaInput } from './twitter-post';

export const base = 'https://www.threads.com';
export const appId = '238260118697367';

export type PostInput = { text: string; replyTo?: string; media?: MediaInput[] };

/** `replyTo` boleh id numerik, kode, atau URL (`/@user/post/<kode>`, `/t/<kode>`). Mengembalikan id numerik (pk). */
export const threadsTargetId = (target: string): string => {
    if (/^\d+$/.test(target)) {
        return target;
    }
    let code: string | undefined;
    try {
        const { hostname, pathname } = new URL(target);
        if (hostname === 'threads.net' || hostname.endsWith('.threads.net') || hostname === 'threads.com' || hostname.endsWith('.threads.com')) {
            code = /\/(?:post|t)\/([\w-]+)/.exec(pathname)?.[1];
        }
    } catch {
        code = /^[\w-]+$/.test(target) ? target : undefined;
    }
    if (!code) {
        throw badRequest('"replyTo" must be a Threads post URL or id.');
    }
    return shortcodeToId(code);
};

/** Form body `configure_text_only_post`; balasan = `reply_id` di `text_post_app_info`. */
/** `hasMedia` memakai `configure_text_post_app_feed`: tanpa `publish_mode`, dengan `is_threads` dan `nav_chain`. */
export const buildThreadsForm = (input: PostInput, uploadId: string, sessionId: string, hasMedia = false): URLSearchParams => {
    const replyId = input.replyTo ? threadsTargetId(input.replyTo) : undefined;
    const info = {
        community_flair_id: null,
        composer_session_id: randomUUID(),
        entry_point: replyId ? 'create_reply' : 'floating_create',
        excluded_inline_media_ids: '[]',
        fediverse_composer_enabled: true,
        is_reply_approval_enabled: false,
        is_spoiler_media: false,
        link_attachment_url: null,
        reply_control: 0,
        ...(replyId && { reply_id: replyId }),
        self_thread_context_id: randomUUID(),
    };
    return new URLSearchParams({
        audience: 'default',
        caption: input.text,
        container_module: replyId ? 'ig_text_post_permalink' : 'ig_text_feed_timeline',
        creator_geo_gating_info: JSON.stringify({ whitelist_country_codes: [] }),
        is_upload_type_override_allowed: '1',
        music_failures_supported: '1',
        ...(hasMedia ? { is_threads: 'true', nav_chain: 'BarcelonaFeedColumnPage:ig_text_feed_timeline:1:via_cold_start' } : { publish_mode: 'text_post' }),
        should_include_permalink: 'true',
        text_post_app_info: JSON.stringify(info),
        upload_id: uploadId,
        web_session_id: sessionId,
    });
};

const cookieValue = (cookie: string, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie)?.[1];

export const requireCookie = () => {
    const cookie = getEnv('THREADS_COOKIE');
    if (!cookie) {
        throw needsCredential('Threads posting needs THREADS_COOKIE.');
    }
    return cookie;
};

/** Ambil csrftoken + lsd dari halaman beranda; cookie yang diperbarui dicatat ke X-Gate-Session. */
export const webTokens = async (cookie: string) => {
    const response = await request(`${base}/`, { headers: { cookie } });
    if (response.status === 401 || response.status === 403 || new URL(response.url || base).pathname.startsWith('/login')) {
        throw needsCredential('Threads refused THREADS_COOKIE, it is expired or blocked.');
    }
    const html = await response.text();
    const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1];
    const dtsg = /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html)?.[1];
    const rev = /"client_revision":(\d+)/.exec(html)?.[1];
    const bkv = /"WebBloksVersioningID",\[\],\{"versioningID":"(\w+)"/.exec(html)?.[1];
    let csrf = cookieValue(cookie, 'csrftoken');
    let next = cookie;
    for (const set of response.headers.getSetCookie()) {
        const [pair] = set.split(';');
        const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
        if (name === 'csrftoken' && value) {
            csrf = value;
        }
        if (value && !new RegExp(`(?:^|;\\s*)${name}=`).test(next)) {
            next += `; ${name}=${value}`;
        } else if (value) {
            next = next.replace(new RegExp(`(^|;\\s*)${name}=[^;]*`), `$1${name}=${value}`);
        }
    }
    if (/"is_logged_in"\s*:\s*false/.test(html)) {
        throw needsCredential('Threads refused THREADS_COOKIE, it is expired or blocked.');
    }
    if (!csrf || !lsd) {
        throw new HttpError(502, 'Threads page changed: csrftoken or lsd not found.');
    }
    if (next !== cookie) {
        recordSession({ THREADS_COOKIE: next });
    }
    return { cookie: next, csrf, lsd, dtsg, rev, bkv };
};

export const headersOf = (t: { cookie: string; csrf: string; lsd: string; dtsg?: string; rev?: string }) => ({
    accept: '*/*',
    'content-type': 'application/x-www-form-urlencoded',
    origin: base,
    referer: `${base}/`,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'x-asbd-id': '359341',
    'x-csrftoken': t.csrf,
    'x-fb-lsd': t.lsd,
    'x-ig-app-id': appId,
    cookie: t.cookie,
});

/** Petakan jawaban Threads ke status HTTP yang sama dengan X. */
export const mapThreadsError = (status: number, body: any): HttpError => {
    const message = String(body?.message ?? body?.error_title ?? `Threads returned ${status}`);
    if (status === 401 || status === 403 || body?.message === 'login_required' || body?.require_login || body?.message === 'checkpoint_required') {
        return needsCredential(`Threads refused the session: ${message}`);
    }
    if (status === 429 || /rate|limit|wait a few minutes/i.test(message)) {
        return new HttpError(429, `Threads rate limit: ${message}`);
    }
    if (status === 404 || /not found|media_not_found/i.test(message)) {
        return new HttpError(404, `Threads target not found: ${message}`);
    }
    if (/duplicate/i.test(message)) {
        return new HttpError(409, `Threads duplicate: ${message}`);
    }
    if (/spam|automated|restrict|blocked|feedback_required|challenge/i.test(message)) {
        return new HttpError(422, `Threads refused the post: ${message}`);
    }
    return new HttpError(status >= 400 && status < 500 ? 400 : 502, `Threads post failed: ${message}`);
};

export const ruploadParams = (kind: 'image' | 'video', uploadId: string, dims: { width: number; height: number }) => ({
    ...(kind === 'video' && { extract_cover_frame: '1' }),
    is_sidecar: '0',
    is_threads: '1',
    media_type: kind === 'video' ? 2 : 1,
    upload_id: uploadId,
    upload_media_height: dims.height,
    upload_media_width: dims.width,
});

const threadsSecrets = (t: { cookie: string; csrf: string; lsd: string; dtsg?: string }) => secretsOf(t.cookie, t.lsd, t.dtsg, t.csrf);

const parseAnswer = (text: string): any => {
    try {
        return JSON.parse(text.replace(/^for \(;;\);/, '')) ?? {};
    } catch {
        return {};
    }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Tokens = Awaited<ReturnType<typeof webTokens>>;

/** Unggah satu gambar/video ke rupload Threads; video: Instagram mengambil cover sendiri (`extract_cover_frame`). */
const uploadMedia = async (tokens: Tokens, media: { bytes: Uint8Array; type: string; category: string }, session: string): Promise<string> => {
    const video = media.category === 'tweet_video';
    let dims: { width: number; height: number } | undefined;
    if (video) {
        dims = mp4Info(media.bytes);
        if (!dims) {
            throw badRequest('Could not read the video (MP4/H.264 expected).');
        }
    } else {
        if (!['image/jpeg', 'image/png'].includes(media.type)) {
            throw badRequest('Threads images must be JPEG or PNG.');
        }
        dims = imageSize(media.bytes);
        if (!dims) {
            throw badRequest('Could not read the image size (JPEG or PNG expected).');
        }
    }
    const uploadId = String(Date.now());
    const response = await request(`${base}/${video ? 'rupload_igvideo' : 'rupload_igphoto'}/fb_uploader_${uploadId}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 600,
        headers: {
            accept: '*/*',
            origin: base,
            referer: `${base}/`,
            offset: '0',
            'x-asbd-id': '359341',
            'x-entity-length': String(media.bytes.length),
            'x-entity-name': `fb_uploader_${uploadId}`,
            'x-entity-type': media.type,
            'x-ig-app-id': appId,
            ...(tokens.rev && { 'x-instagram-ajax': tokens.rev }),
            'x-instagram-rupload-params': JSON.stringify(ruploadParams(video ? 'video' : 'image', uploadId, dims)),
            'x-web-session-id': session,
            ...(video && { 'enable-video-processing-forwarding': '1' }),
            cookie: tokens.cookie,
        },
        body: media.bytes,
    });
    const answer = await response.text();
    const body = parseAnswer(answer);
    if (!response.ok || body.status !== 'ok') {
        throw diagnosed(mapThreadsError(response.status, body), response, answer, threadsSecrets(tokens));
    }
    return uploadId;
};

const configure = async (tokens: Tokens, path: string, form: () => URLSearchParams, video: boolean) => {
    // Video yang belum selesai diproses dijawab 400 "Media not found"; ulangi sebentar sebelum menyerah
    for (let attempt = 0; attempt < (video ? 20 : 1); attempt++) {
        // eslint-disable-next-line no-await-in-loop
        const response = await request(`${base}${path}`, { method: 'POST', mode: 'xhr', retries: 0, headers: headersOf(tokens), body: form() });
        // eslint-disable-next-line no-await-in-loop
        const answer = await response.text();
        const body = parseAnswer(answer);
        if (response.ok && body.status === 'ok') {
            return body;
        }
        if (!(video && response.status === 400 && /not found|transcode/i.test(String(body?.message ?? '')))) {
            throw diagnosed(mapThreadsError(response.status, body), response, answer, threadsSecrets(tokens));
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(3000);
    }
    throw new HttpError(502, 'Threads kept processing the video; check the profile before retrying.');
};

export const postThreads = async (input: PostInput) => {
    const media = input.media ?? [];
    if (!input.text.trim() && media.length === 0) {
        throw badRequest('A Threads post needs "text" or "media".');
    }
    if (input.text.length > 500) {
        throw badRequest('A Threads post is at most 500 characters.');
    }
    if (media.length > 1) {
        throw badRequest('Send one image or one video; carousels are not supported yet.');
    }
    const loaded = media.length === 1 ? await beforeCreate('Threads', () => loadMedia(media[0])) : undefined;
    if (loaded?.category === 'tweet_gif') {
        throw badRequest('GIF is not supported for Threads posts yet.');
    }
    const cookie = requireCookie();
    const tokens = await beforeCreate('Threads', () => webTokens(cookie));
    const session = randomUUID().slice(0, 6);
    const uploadId = loaded ? await beforeCreate('Threads', () => uploadMedia(tokens, loaded, session)) : String(Date.now());
    const body = await configure(tokens, loaded ? '/api/v1/media/configure_text_post_app_feed/' : '/api/v1/media/configure_text_only_post/', () => buildThreadsForm(input, uploadId, loaded ? session : randomUUID().slice(0, 6), !!loaded), loaded?.category === 'tweet_video');
    const created = body.media ?? {};
    const code = created.code as string | undefined;
    const username = created.user?.username as string | undefined;
    const id = String(created.pk ?? created.id ?? '').split('_')[0];
    if (!id) {
        throw new HttpError(502, 'Threads accepted the post but returned no id.');
    }
    return { id, url: code ? `${base}/@${username ?? '_'}/post/${code}` : `${base}/t/${id}` };
};

/** Mutation GraphQL `useBarcelonaDeletePostWWWMutation` (doc_id web app; berubah bila Threads merilis build baru). */
export const deleteDocId = '28942555515373321';

export const buildDeleteForm = (id: string, tokens: { lsd: string; dtsg?: string }): URLSearchParams =>
    new URLSearchParams({
        lsd: tokens.lsd,
        ...(tokens.dtsg && { fb_dtsg: tokens.dtsg }),
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: 'useBarcelonaDeletePostWWWMutation',
        variables: JSON.stringify({ mediaID: id }),
        server_timestamps: 'true',
        doc_id: deleteDocId,
    });

export const deleteThreads = async (id: string) => {
    if (!/^\d+$/.test(id)) {
        throw badRequest('The Threads post id must be numeric.');
    }
    const tokens = await webTokens(requireCookie());
    const response = await request(`${base}/api/graphql`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        headers: { ...headersOf(tokens), 'x-fb-friendly-name': 'useBarcelonaDeletePostWWWMutation' },
        body: buildDeleteForm(id, tokens),
    });
    const body: any = await response.json().catch(() => ({}));
    if (!response.ok || body?.data?.data?.did_delete !== true) {
        throw mapThreadsError(response.status, body?.errors?.[0] ?? body);
    }
    return { id, deleted: true };
};
