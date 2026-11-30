// Posting dan balasan Threads lewat endpoint web app (cookie sesi Instagram = THREADS_COOKIE).
import { randomUUID } from 'node:crypto';

import { getEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential } from '../errors';
import { request } from '../http';
import { shortcodeToId } from './shortcode';

const base = 'https://www.threads.com';
const appId = '238260118697367';

export type PostInput = { text: string; replyTo?: string };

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
export const buildThreadsForm = (input: PostInput, uploadId: string, sessionId: string): URLSearchParams => {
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
        publish_mode: 'text_post',
        should_include_permalink: 'true',
        text_post_app_info: JSON.stringify(info),
        upload_id: uploadId,
        web_session_id: sessionId,
    });
};

const cookieValue = (cookie: string, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie)?.[1];

const requireCookie = () => {
    const cookie = getEnv('THREADS_COOKIE');
    if (!cookie) {
        throw needsCredential('Threads posting needs THREADS_COOKIE.');
    }
    return cookie;
};

/** Ambil csrftoken + lsd dari halaman beranda; cookie yang diperbarui dicatat ke X-Gate-Session. */
const webTokens = async (cookie: string) => {
    const response = await request(`${base}/`, { headers: { cookie } });
    if (response.status === 401 || response.status === 403 || new URL(response.url || base).pathname.startsWith('/login')) {
        throw needsCredential('Threads refused THREADS_COOKIE, it is expired or blocked.');
    }
    const html = await response.text();
    const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1];
    const dtsg = /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html)?.[1];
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
    return { cookie: next, csrf, lsd, dtsg };
};

const headersOf = (t: { cookie: string; csrf: string; lsd: string; dtsg?: string }) => ({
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

export const postThreads = async (input: PostInput) => {
    if (!input.text.trim()) {
        throw badRequest('A Threads post needs "text".');
    }
    if (input.text.length > 500) {
        throw badRequest('A Threads post is at most 500 characters.');
    }
    const cookie = requireCookie();
    const form = (sessionId: string) => buildThreadsForm(input, String(Date.now()), sessionId);
    const tokens = await webTokens(cookie);
    const response = await request(`${base}/api/v1/media/configure_text_only_post/`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        headers: headersOf(tokens),
        body: form(randomUUID().slice(0, 6)),
    });
    const body: any = await response.json().catch(() => ({}));
    if (!response.ok || body.status !== 'ok') {
        throw mapThreadsError(response.status, body);
    }
    const media = body.media ?? {};
    const code = media.code as string | undefined;
    const username = media.user?.username as string | undefined;
    const id = String(media.pk ?? media.id ?? '').split('_')[0];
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
