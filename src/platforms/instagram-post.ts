// Komentar Instagram lewat mutation GraphQL web app (cookie sesi = INSTAGRAM_COOKIE).
// Posting feed butuh media (rupload + configure): belum didukung, dijawab 400 yang jelas.
import { randomUUID } from 'node:crypto';

import { badRequest, HttpError } from '../errors';
import { request } from '../http';
import { imageSize } from './image-size';
import { mp4Info } from './mp4-info';
import { jazoestOf, mapMetaError, type MetaSite, type MetaTokens, metaHeaders, metaMutation, openMeta, requireMetaCookie } from './meta-web';
import { beforeCreate, diagnosed, secretsOf } from '../publish';
import { shortcodeToId } from './shortcode';
import { loadMedia, type MediaInput } from './twitter-post';

export const instagramSite: MetaSite = { base: 'https://www.instagram.com', cookieName: 'INSTAGRAM_COOKIE', appId: '936619743392459', label: 'Instagram' };

// doc_id web app; berubah bila Instagram merilis build baru
export const commentDocId = '29086430320952860';
export const deleteCommentDocId = '27034318419564986';

/** `replyTo` = id media numerik atau URL `/p|reel|tv/<kode>/` (kode = 11 karakter pertama). */
export const instagramMediaId = (target: string): string => {
    if (/^\d+$/.test(target)) {
        return target;
    }
    let code: string | undefined;
    try {
        const { hostname, pathname } = new URL(target);
        if (hostname === 'instagram.com' || hostname.endsWith('.instagram.com')) {
            code = /\/(?:p|reel|reels|tv)\/([\w-]+)/.exec(pathname)?.[1];
        }
    } catch {
        code = undefined;
    }
    if (!code) {
        throw badRequest('"replyTo" must be an Instagram post or reel URL (or media id).');
    }
    return shortcodeToId(code.slice(0, 11));
};

export const buildCommentVariables = (mediaId: string, text: string) => ({ data: { comment_text: text, media_id: mediaId } });
export const buildDeleteCommentVariables = (actor: string, mediaId: string, commentId: string) => ({ input: { actor_id: actor, client_mutation_id: '1', comment_id: commentId, media_id: mediaId } });

/**
 * Instagram menerima postingan tetapi membuang captionnya bila request unggah dan terbit tidak menyerupai web app:
 * `x-ig-www-claim` asli, `x-ig-max-touch-points`, tanpa `x-fb-lsd`, dan satu identitas browser yang konsisten di semua
 * request posting. Belum diketahui header mana yang menentukan, jadi semuanya disamakan.
 */
export const instagramBrowserHeaders: Record<string, string> = {
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-prefers-color-scheme': 'light',
    'sec-ch-ua': '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
    'sec-ch-ua-full-version-list': '"Google Chrome";v="159.0.8154.58", "Not/A)Brand";v="8.0.0.0", "Chromium";v="159.0.8154.58"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-model': '""',
    'sec-ch-ua-platform': '"Linux"',
    'sec-ch-ua-platform-version': '""',
};

/** Header request terbit (`configure*`): milik web app, tanpa `x-fb-lsd`. Murni. */
export const configureHeaders = (t: MetaTokens, claim: string, session: string, extra: Record<string, string> = {}): Record<string, string> => {
    const { 'x-fb-lsd': _lsd, ...headers } = metaHeaders(instagramSite, t, {
        ...instagramBrowserHeaders,
        'x-requested-with': 'XMLHttpRequest',
        'x-ig-max-touch-points': '0',
        'x-ig-www-claim': claim,
        'x-web-session-id': session,
        ...(t.rev && { 'x-instagram-ajax': t.rev }),
        ...extra,
    });
    return headers;
};

/** Nilai `x-ig-www-claim` yang diberikan Instagram untuk sesi ini; "0" bila tidak didapat (posting tetap jalan). */
const fetchClaim = async (t: MetaTokens): Promise<string> => {
    try {
        const response = await request(`${instagramSite.base}/api/v1/web/fxcal/ig_sso_users/`, {
            method: 'POST',
            mode: 'xhr',
            retries: 0,
            timeout: 30,
            headers: configureHeaders(t, '0', webSessionId()),
        });
        return response.headers.get('x-ig-set-www-claim') || '0';
    } catch {
        return '0';
    }
};

export type InstagramPostInput = { text: string; replyTo?: string; media?: MediaInput[] };

/**
 * Instagram bisa menerima postingan (200 `ok`) tetapi membuang captionnya. Objek media lengkap (punya `caption_is_edited`)
 * tanpa `caption.text` berarti dibuang; jawaban ringkas tanpa keduanya tidak disimpulkan apa pun. Murni.
 */
export const captionDropped = (media: any, caption: string): boolean => Boolean(caption.trim()) && media !== undefined && ('caption' in media || 'caption_is_edited' in media) && !media.caption?.text;

const published = (media: any, caption: string, path: 'p' | 'reel') => {
    const dropped = captionDropped(media, caption);
    if (dropped) {
        console.warn(`[instagram-post] caption dropped by Instagram (media ${media.id}, review ${String(media.integrity_review_decision ?? '?')})`);
    }
    return { id: String(media.id), url: `${instagramSite.base}/${path}/${media.code}/`, ...(dropped && { captionDropped: true }) };
};

/** Rasio sisi feed yang diterima Instagram (lebar/tinggi): 4:5 sampai 1.91:1. */
export const feedAspectOk = (width: number, height: number): boolean => {
    const ratio = width / height;
    return ratio >= 0.8 && ratio <= 1.91;
};

export const buildConfigureForm = (uploadId: string, caption: string, t: Pick<MetaTokens, 'dtsg'>): URLSearchParams =>
    new URLSearchParams({
        archive_only: 'false',
        caption,
        clips_share_preview_to_feed: '1',
        disable_comments: '0',
        disable_oa_reuse: 'false',
        like_and_view_counts_disabled: '0',
        media_share_flow: 'creation_flow',
        source_type: 'library',
        upload_id: uploadId,
        video_subtitles_enabled: '0',
        ...(t.dtsg && { fb_dtsg: t.dtsg, jazoest: jazoestOf(t.dtsg) }),
    });

export const photoRuploadParams = (uploadId: string, dims: { width: number; height: number }, mediaType: 1 | 2 = 1, sidecar = false) => ({
    ...(mediaType === 1 && !sidecar && { share_type: 'feed' }),
    media_type: mediaType,
    upload_id: uploadId,
    upload_media_height: dims.height,
    upload_media_width: dims.width,
    provenance_metadata: JSON.stringify({ origin: ['EXTERNAL'] }),
});

export const reelRuploadParams = (uploadId: string, info: { width: number; height: number; durationMs: number }) => ({
    'client-passthrough': '1',
    is_clips_video: '1',
    for_album: false,
    is_sidecar: '0',
    media_type: 2,
    upload_id: uploadId,
    upload_media_duration_ms: info.durationMs,
    upload_media_height: info.height,
    upload_media_width: info.width,
    video_edit_params: { crop_height: info.height, crop_width: info.width, crop_x1: 0, crop_y1: 0, mute: false, trim_end: Math.round(info.durationMs) / 1000, trim_start: 0 },
    video_format: '',
    video_transform: null,
    provenance_metadata: JSON.stringify({ origin: ['EXTERNAL'] }),
});

export const ruploadHeaders = (uploadId: string, size: number, type: string, params: object, rev: string | undefined, session: string): Record<string, string> => ({
    ...instagramBrowserHeaders,
    accept: '*/*',
    'content-type': type,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    offset: '0',
    'x-asbd-id': '359341',
    'x-entity-length': String(size),
    'x-entity-name': `fb_uploader_${uploadId}`,
    'x-entity-type': type,
    'x-ig-app-id': instagramSite.appId!,
    'x-ig-max-touch-points': '0',
    ...(rev && { 'x-instagram-ajax': rev }),
    'x-instagram-rupload-params': JSON.stringify(params),
    'x-web-session-id': session,
});

/** Body `configure_to_clips`: sama dengan configure ditambah `signed_body` (tanda tangan literal "SIGNATURE.") dan field Comet. */
export const buildClipsForm = (uploadId: string, caption: string, t: Partial<Pick<MetaTokens, 'dtsg' | 'lsd' | 'rev' | 'hsi'>>): URLSearchParams => {
    const form = buildConfigureForm(uploadId, caption, t);
    // Tanpa field Comet ini Instagram menjawab "Log in to continue"
    for (const [key, value] of Object.entries({ __d: 'www', __user: '0', __a: '1', dpr: '1', __comet_req: '7', __rev: t.rev, __hsi: t.hsi, lsd: t.lsd })) {
        if (value) {
            form.set(key, value);
        }
    }
    form.set('qpl_active_flow_ids', '379199405');
    form.set('signed_body', `SIGNATURE.${JSON.stringify({ archive_only: false, caption, clips_share_preview_to_feed: '1', disable_comments: '0', disable_oa_reuse: false, like_and_view_counts_disabled: '0', media_share_flow: 'creation_flow', source_type: 'library', upload_id: uploadId, video_subtitles_enabled: '0' })}`);
    return form;
};

const webSessionId = () => [0, 0, 0].map(() => randomUUID().slice(0, 6)).join(':');

const igSecrets = (t: MetaTokens) => secretsOf(t.cookie, t.lsd, t.dtsg, t.csrf);

const parseLoose = (text: string): any => {
    try {
        return JSON.parse(text.replace(/^for \(;;\);/, ''));
    } catch {
        return undefined;
    }
};

/** Validasi dan unggah satu foto; `sidecar` = bagian carousel (params tanpa `share_type`). Mengembalikan upload_id. */
const uploadPhoto = async (tokens: MetaTokens, media: { bytes: Uint8Array; type: string }, session: string, sidecar: boolean, seq: number): Promise<string> => {
    if (!['image/jpeg', 'image/png'].includes(media.type)) {
        throw badRequest('Instagram photos must be JPEG or PNG.');
    }
    const dims = imageSize(media.bytes);
    if (!dims) {
        throw badRequest('Could not read the image size (JPEG or PNG expected).');
    }
    if (!feedAspectOk(dims.width, dims.height)) {
        throw badRequest(`Instagram feed photos need an aspect ratio between 4:5 and 1.91:1 (got ${dims.width}x${dims.height}); crop the image first.`);
    }
    const uploadId = String(Date.now() + seq);
    const up = await request(`https://i.instagram.com/rupload_igphoto/fb_uploader_${uploadId}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 120,
        headers: { ...ruploadHeaders(uploadId, media.bytes.length, media.type, photoRuploadParams(uploadId, dims, 1, sidecar), tokens.rev, session), origin: instagramSite.base, referer: `${instagramSite.base}/`, cookie: tokens.cookie },
        body: media.bytes,
    });
    const answer = await up.text();
    const upBody = parseLoose(answer);
    if (!up.ok || upBody?.status !== 'ok') {
        throw diagnosed(mapMetaError(instagramSite, up.status, String(upBody?.message ?? upBody?.debug_info?.message ?? 'photo upload failed')), up, answer, igSecrets(tokens));
    }
    return uploadId;
};

const postPhoto = async (tokens: MetaTokens, caption: string, media: { bytes: Uint8Array; type: string }) => {
    const session = webSessionId();
    const uploadId = await beforeCreate('Instagram', () => uploadPhoto(tokens, media, session, false, 0));
    const response = await request(`${instagramSite.base}/api/v1/media/configure/`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 60,
        headers: configureHeaders(tokens, await fetchClaim(tokens), session),
        body: buildConfigureForm(uploadId, caption, tokens),
    });
    const answer = await response.text();
    const body = parseLoose(answer);
    const mediaOut = body?.media;
    if (!response.ok || !mediaOut?.id) {
        throw diagnosed(mapMetaError(instagramSite, response.status, String(body?.message ?? body?.feedback_message ?? 'configure failed')), response, answer, igSecrets(tokens));
    }
    return published(mediaOut, caption, 'p');
};

/** Body JSON `configure_sidecar` (carousel): `jazoest` dan `fb_dtsg` ikut di dalam JSON. */
export const buildSidecarBody = (uploadIds: string[], caption: string, t: Pick<MetaTokens, 'dtsg'>, clientId: string): string =>
    JSON.stringify({
        archive_only: false,
        caption,
        children_metadata: uploadIds.map((id) => ({ upload_id: id })),
        client_sidecar_id: clientId,
        disable_comments: '0',
        like_and_view_counts_disabled: 0,
        media_share_flow: 'creation_flow',
        source_type: 'library',
        ...(t.dtsg && { jazoest: jazoestOf(t.dtsg), fb_dtsg: t.dtsg }),
    });

const postCarousel = async (tokens: MetaTokens, caption: string, items: Array<{ bytes: Uint8Array; type: string }>) => {
    const session = webSessionId();
    const uploadIds: string[] = [];
    for (const [index, item] of items.entries()) {
        // eslint-disable-next-line no-await-in-loop
        uploadIds.push(await beforeCreate('Instagram', () => uploadPhoto(tokens, item, session, true, index)));
    }
    const response = await request(`${instagramSite.base}/api/v1/media/configure_sidecar/`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 60,
        headers: configureHeaders(tokens, await fetchClaim(tokens), session, { 'content-type': 'application/json' }),
        body: buildSidecarBody(uploadIds, caption, tokens, String(Date.now())),
    });
    const answer = await response.text();
    const body = parseLoose(answer);
    const mediaOut = body?.media;
    if (!response.ok || !mediaOut?.id) {
        throw diagnosed(mapMetaError(instagramSite, response.status, String(body?.message ?? body?.feedback_message ?? 'carousel configure failed')), response, answer, igSecrets(tokens));
    }
    return published(mediaOut, caption, 'p');
};

const ruploadTo = async (url: string, tokens: MetaTokens, headers: Record<string, string>, body: Uint8Array, what: string) => {
    const response = await request(url, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 600,
        headers: { ...headers, origin: instagramSite.base, referer: `${instagramSite.base}/`, cookie: tokens.cookie },
        body,
    });
    const answer = await response.text();
    const parsed = parseLoose(answer);
    if (!response.ok || parsed?.status !== 'ok') {
        throw diagnosed(mapMetaError(instagramSite, response.status, String(parsed?.message ?? parsed?.debug_info?.message ?? `${what} upload failed`)), response, answer, igSecrets(tokens));
    }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reel: rupload_igvideo → (cover opsional) → configure_to_clips diulang selama Instagram menjawab 202 (masih memproses). */
const postReel = async (tokens: MetaTokens, caption: string, video: { bytes: Uint8Array; type: string }, cover?: { bytes: Uint8Array; type: string }, pollMs = 3000) => {
    const info = mp4Info(video.bytes);
    if (!info) {
        throw badRequest('Could not read the video (MP4/H.264 expected).');
    }
    const uploadId = String(Date.now());
    const session = webSessionId();
    await beforeCreate('Instagram', () => ruploadTo(`https://i.instagram.com/rupload_igvideo/fb_uploader_${uploadId}`, tokens, ruploadHeaders(uploadId, video.bytes.length, video.type, reelRuploadParams(uploadId, info), tokens.rev, session), video.bytes, 'video'));
    if (cover) {
        const dims = imageSize(cover.bytes);
        if (!dims || !['image/jpeg', 'image/png'].includes(cover.type)) {
            throw badRequest('The reel cover must be a JPEG or PNG image.');
        }
        await beforeCreate('Instagram', () => ruploadTo(`https://i.instagram.com/rupload_igphoto/fb_uploader_${uploadId}`, tokens, ruploadHeaders(uploadId, cover.bytes.length, cover.type, photoRuploadParams(uploadId, dims, 2), tokens.rev, session), cover.bytes, 'cover'));
    }
    const claim = await fetchClaim(tokens);
    for (let attempt = 0; attempt < 30; attempt++) {
        // eslint-disable-next-line no-await-in-loop
        const response = await request(`${instagramSite.base}/api/v1/media/configure_to_clips/`, {
            method: 'POST',
            mode: 'xhr',
            retries: 0,
            timeout: 60,
            headers: configureHeaders(tokens, claim, session, { 'x-ig-d': 'www', 'x-fb-qpl-active-flows': '379199405' }),
            body: buildClipsForm(uploadId, caption, tokens),
        }).catch((error: unknown) => {
            if (attempt > 0 && error instanceof HttpError) {
                error.notSent = false;
            }
            throw error;
        });
        // eslint-disable-next-line no-await-in-loop
        const answer = await response.text();
        const body = parseLoose(answer);
        const media = body?.payload?.media ?? body?.media;
        if (media?.id) {
            return published(media, caption, 'reel');
        }
        if (body?.payload?.statusCode !== 202) {
            throw diagnosed(mapMetaError(instagramSite, response.status, String(body?.message ?? body?.payload?.message ?? 'reel configure failed')), response, answer, igSecrets(tokens));
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(pollMs);
    }
    throw new HttpError(502, 'Instagram kept processing the reel; check the profile before retrying.');
};

export const postInstagram = async (input: InstagramPostInput) => {
    if (input.text.length > 2200) {
        throw badRequest('An Instagram caption or comment is at most 2200 characters.');
    }
    if (input.replyTo) {
        return commentInstagram(input as Required<Pick<InstagramPostInput, 'replyTo'>> & InstagramPostInput);
    }
    const media = input.media ?? [];
    if (media.length === 0) {
        throw badRequest('An Instagram post needs "media": one image, 2 to 10 images (carousel), or one video (reel) with an optional image cover.');
    }
    const loaded = await beforeCreate('Instagram', async () => {
        const items = [];
        for (const item of media) {
            // eslint-disable-next-line no-await-in-loop
            items.push(await loadMedia(item));
        }
        return items;
    });
    const videos = loaded.filter((m) => m.category === 'tweet_video');
    if (videos.length > 1 || (videos.length === 1 && (loaded.length > 2 || (loaded.length === 2 && loaded[0].category !== 'tweet_video')))) {
        throw badRequest('Send one video first, optionally followed by one image as its cover.');
    }
    if (videos.length === 0 && loaded.length > 10) {
        throw badRequest('A carousel holds at most 10 images.');
    }
    const tokens = await beforeCreate('Instagram', () => openMeta(instagramSite, requireMetaCookie(instagramSite), instagramBrowserHeaders));
    if (videos.length === 1) {
        return postReel(tokens, input.text, loaded[0], loaded[1]);
    }
    return loaded.length > 1 ? postCarousel(tokens, input.text, loaded) : postPhoto(tokens, input.text, loaded[0]);
};

const commentInstagram = async (input: InstagramPostInput & { replyTo: string }) => {
    if (!input.text.trim()) {
        throw badRequest('An Instagram comment needs "text".');
    }
    const mediaId = instagramMediaId(input.replyTo);
    const tokens = await beforeCreate('Instagram', () => openMeta(instagramSite, requireMetaCookie(instagramSite)));
    const { status, body } = await metaMutation(instagramSite, tokens, 'PolarisPostCommentInputRevampedMutation', commentDocId, buildCommentVariables(mediaId, input.text));
    const created = body?.data?.xig_comment_create;
    const pk = created?.comment?.pk as string | undefined;
    if (created?.__typename !== 'XIGCommentCreateMutationSuccessResponse' || !pk) {
        const message = String(created?.message ?? created?.error_message ?? body?.errors?.[0]?.message ?? created?.__typename ?? `HTTP ${status}`);
        throw mapMetaError(instagramSite, status, message);
    }
    const base = /^https?:/.test(input.replyTo) ? input.replyTo.replace(/\/?$/, '/') : undefined;
    return { id: pk, url: base ? `${base}c/${pk}/` : `${instagramSite.base}/` };
};

/** `:id` = id media `<pk>_<userId>` (hapus postingan) atau id komentar numerik + `?media=` (hapus komentar). */
export const deleteInstagram = async (id: string, media: string | undefined) => {
    const tokens = await openMeta(instagramSite, requireMetaCookie(instagramSite));
    if (/^\d+_\d+$/.test(id)) {
        const response = await request(`${instagramSite.base}/api/v1/web/create/${id}/delete/`, {
            method: 'POST',
            mode: 'xhr',
            retries: 0,
            headers: metaHeaders(instagramSite, tokens, { 'x-ig-d': 'www', 'x-requested-with': 'XMLHttpRequest' }),
            body: new URLSearchParams({ __d: 'www', __user: '0', __a: '1', dpr: '1', ...(tokens.dtsg && { fb_dtsg: tokens.dtsg, jazoest: jazoestOf(tokens.dtsg) }), lsd: tokens.lsd }),
        });
        const body = parseLoose(await response.text());
        if (body?.payload?.did_delete !== true) {
            throw mapMetaError(instagramSite, response.status, String(body?.message ?? `HTTP ${response.status}`));
        }
        return { id, deleted: true };
    }
    if (!/^\d+$/.test(id)) {
        throw badRequest('The id must be a media id (<pk>_<userId>) or a numeric comment id.');
    }
    if (!media) {
        throw badRequest('Deleting an Instagram comment needs ?media=<post URL or media id>.');
    }
    if (!tokens.actor) {
        throw new HttpError(502, 'Instagram page changed: actor id not found.');
    }
    const { status, body } = await metaMutation(instagramSite, tokens, 'usePolarisDeleteCommentMutation', deleteCommentDocId, buildDeleteCommentVariables(tokens.actor, instagramMediaId(media), id));
    if (body?.data?.xig_comment_delete?.__typename !== 'XIGCommentDeleteMutationSuccessResponse') {
        throw mapMetaError(instagramSite, status, String(body?.errors?.[0]?.message ?? body?.data?.xig_comment_delete?.__typename ?? `HTTP ${status}`));
    }
    return { id, deleted: true };
};
