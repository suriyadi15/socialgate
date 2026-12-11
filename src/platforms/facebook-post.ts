// Komentar Facebook lewat mutation GraphQL web app (cookie sesi = FACEBOOK_COOKIE).
// Posting ke timeline (composer + upload media) belum didukung: dijawab 400 yang jelas.
import { randomUUID } from 'node:crypto';

import { badRequest, HttpError } from '../errors';
import { request } from '../http';
import { jazoestOf, mapMetaError, type MetaSite, type MetaTokens, metaHeaders, metaMutation, openMeta, requireMetaCookie } from './meta-web';
import { loadMedia, type MediaInput } from './twitter-post';

export const facebookSite: MetaSite = { base: 'https://www.facebook.com', cookieName: 'FACEBOOK_COOKIE', label: 'Facebook' };

// doc_id web app; berubah bila Facebook merilis build baru
export const createCommentDocId = '29789507123974772';
export const deleteCommentDocId = '28931450023144805';

/** id postingan dari URL: /posts/<id>, /permalink/<id>, /videos/<id>, /reel/<id>, ?story_fbid=<id>, ?fbid=<id>. */
export const facebookTargetId = (target: string): string => {
    if (/^(?:pfbid)?[\w]+$/.test(target) && !target.includes('/')) {
        return target;
    }
    let id: string | undefined;
    try {
        const url = new URL(target);
        if (!(url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com') || url.hostname === 'fb.com')) {
            throw new Error('host');
        }
        id = /\/(?:posts|permalink|videos|reel|photos?)\/(?:[\w.-]+\/)?((?:pfbid)?[\w]+)\/?$/.exec(url.pathname)?.[1] ?? /\/posts\/((?:pfbid)?\w+)/.exec(url.pathname)?.[1] ?? url.searchParams.get('story_fbid') ?? url.searchParams.get('fbid') ?? undefined;
    } catch {
        id = undefined;
    }
    if (!id) {
        throw badRequest('"replyTo" must be a Facebook post URL (…/posts/<id>, /permalink/<id>, /videos/<id>, /reel/<id>, story_fbid=…).');
    }
    return id;
};

export const feedbackIdOf = (postId: string): string => Buffer.from(`feedback:${postId}`).toString('base64');

const providers = {
    __relay_internal__pv__groups_comet_use_glvrelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider: false,
    __relay_internal__pv__IsWorkUserrelayprovider: false,
    __relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinkStableIDsrelayprovider: false,
    __relay_internal__pv__ShowWorkplaceAgentAttributionrelayprovider: false,
    __relay_internal__pv__CometUFICommentAutoTranslationTyperelayprovider: 'ORIGINAL',
};

export const buildCreateCommentVariables = (actor: string, postId: string, text: string, ids: { mutation: string; idempotence: string; session: string }) => ({
    feedLocation: 'TIMELINE',
    feedbackSource: 0,
    focusCommentID: null,
    groupID: null,
    input: {
        client_mutation_id: ids.mutation,
        actor_id: actor,
        attachments: null,
        feedback_id: feedbackIdOf(postId),
        formatting_style: null,
        message: { ranges: [], text },
        is_tracking_encrypted: false,
        tracking: [],
        feedback_source: 'PROFILE',
        idempotence_token: `client:${ids.idempotence}`,
        session_id: ids.session,
    },
    inviteShortLinkKey: null,
    renderLocation: null,
    scale: 1,
    translationType: 'ORIGINAL',
    useDefaultActor: false,
    ...providers,
});

export const buildDeleteCommentVariables = (actor: string, commentId: string) => ({ groupID: null, input: { actor_id: actor, client_mutation_id: '1', comment_id: commentId, remove_location: 'MENU' } });

/** Id numerik komentar dari id base64 `comment:<post>_<komentar>`. */
export const numericCommentId = (id: string): string | undefined => /_(\d+)$/.exec(Buffer.from(id, 'base64').toString())?.[1];

/** Field form yang dikirim web app Comet; mutation trash menolak (`field_exception`) tanpa `__comet_req`, `__rev`, `__hsi`. */
export const webForm = (actor: string, t?: MetaTokens): Record<string, string> => ({ av: actor, __aaid: '0', __user: actor, __a: '1', dpr: '1', __comet_req: '15', ...(t?.rev && { __rev: t.rev }), ...(t?.hsi && { __hsi: t.hsi }) });

const userIdOf = (cookie: string) => /(?:^|;\s*)c_user=(\d+)/.exec(cookie)?.[1];

// ---- Posting ke timeline ------------------------------------------------------------------------------

export const composerDocId = '29459801053638693';
export const trashDocId = '26146132388368957';
export const uploaderConfigDocId = '9734072893355148';

export type Audience = 'public' | 'friends' | 'only_me';
export type FacebookPostInput = { text: string; replyTo?: string; media?: MediaInput[]; audience?: Audience };

// Nilai provider relay yang dikirim web app saat membuat story (gating, nilai default yang diterima server)
const composerProviders = {
    __relay_internal__pv__CometFeedShareMedia_shouldPrefetchShareImagerelayprovider: true,
    __relay_internal__pv__CometFeedStory_enable_post_permalink_white_space_clickrelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_reactor_facepilerelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_social_bubblesrelayprovider: false,
    __relay_internal__pv__CometImmersivePhotoCanUserDisable3DMotionrelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinkStableIDsrelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider: true,
    __relay_internal__pv__CometUFICommentAutoTranslationTyperelayprovider: 'AUTO_TRANSLATE',
    __relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider: false,
    __relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider: false,
    __relay_internal__pv__CometUFIShareActionMigrationrelayprovider: true,
    __relay_internal__pv__CometUFISingleLineUFIrelayprovider: true,
    __relay_internal__pv__CometUFI_dedicated_comment_routable_dialog_gkrelayprovider: true,
    __relay_internal__pv__FBReelsIFUTileContent_reelsIFUPlayOnHoverrelayprovider: true,
    __relay_internal__pv__FBReelsMediaFooter_comet_enable_reels_ads_gkrelayprovider: true,
    __relay_internal__pv__FBReels_deprecate_short_form_video_context_gkrelayprovider: true,
    __relay_internal__pv__FBReels_enable_view_dubbed_audio_type_gkrelayprovider: true,
    __relay_internal__pv__GHLShouldChangeAdIdFieldNamerelayprovider: true,
    __relay_internal__pv__GHLShouldChangeSponsoredAuctionDistanceFieldNamerelayprovider: true,
    __relay_internal__pv__GHLShouldChangeSponsoredDataFieldNamerelayprovider: true,
    __relay_internal__pv__GHLShouldUseSponsoredAuctionLabelFieldNameV1relayprovider: true,
    __relay_internal__pv__GHLShouldUseSponsoredAuctionLabelFieldNameV2relayprovider: false,
    __relay_internal__pv__GeminiUFISaveToKnowledgeHubGKrelayprovider: false,
    __relay_internal__pv__GroupsCometGYSJFeedItemHeightrelayprovider: 206,
    __relay_internal__pv__IsMergQAPollsrelayprovider: false,
    __relay_internal__pv__IsWorkUserrelayprovider: false,
    __relay_internal__pv__ShouldEnableBakedInTextStoriesrelayprovider: false,
    __relay_internal__pv__ShowWorkplaceAgentAttributionrelayprovider: false,
    __relay_internal__pv__StoriesShouldEnablePhotosensitiveContentWarningrelayprovider: false,
    __relay_internal__pv__StoriesShouldIncludeFbNotesrelayprovider: true,
    __relay_internal__pv__TestPilotShouldIncludeDemoAdUseCaserelayprovider: false,
    __relay_internal__pv__WorkCometIsEmployeeGKProviderrelayprovider: false,
    __relay_internal__pv__groups_comet_use_glvrelayprovider: false,
    __relay_internal__pv__relay_provider_comet_ufi_ssr_seo_deferrelayprovider: true,
};

/** `base_state` privasi Facebook untuk tiap audiens. */
export const privacyOf = (audience: Audience): string => ({ public: 'EVERYONE', friends: 'FRIENDS', only_me: 'SELF' })[audience];

export type Attachment = { photo: { id: string } } | { video: Record<string, unknown> };

export const photoAttachment = (id: string): Attachment => ({ photo: { id } });
export const videoAttachment = (id: string): Attachment => ({
    video: { additional_video_metadata: { translatedAudioMetadata: [] }, audio_descriptions: null, id, notify_when_processed: true, transcriptions: null, was_created_via_unified_video_flow: { was_created_via_unified_video_flow: true } },
});

export const buildComposerVariables = (actor: string, text: string, attachments: Attachment[], audience: Audience, ids: { mutation: string; idempotence: string; session: string }) => ({
    ...composerProviders,
    checkPhotosToReelsUpsellEligibility: true,
    feedLocation: 'TIMELINE',
    feedbackSource: 0,
    focusCommentID: null,
    gridMediaWidth: 230,
    groupID: null,
    input: {
        actor_id: actor,
        ai_generated_self_disclosure_metadata: { was_self_disclosed_as_ai_generated: false },
        attachments,
        audience: { privacy: { allow: [], base_state: privacyOf(audience), deny: [], tag_expansion_state: 'UNSPECIFIED' } },
        client_mutation_id: ids.mutation,
        composer_entry_point: 'inline_composer',
        composer_source_surface: 'timeline',
        composer_type: 'profile',
        event_share_metadata: { surface: 'newsfeed' },
        idempotence_token: `${ids.idempotence}_FEED`,
        inline_activities: [],
        logging: { composer_session_id: ids.session },
        message: { ranges: [], text },
        navigation_data: { attribution_id_v2: `ProfileCometTimelineListViewRoot.react,comet.profile.timeline.list,via_cold_start,${Date.now()},,,,` },
        post_publish_story_data: { reshare_post_as_sticker: 'DISABLED' },
        publishing_flow: { supported_flows: ['ASYNC_SILENT', 'ASYNC_NOTIF', 'FALLBACK'] },
        source: 'WWW',
        text_format_preset_id: '0',
        tracking: [null],
        with_tags_ids: null,
    },
    inviteShortLinkKey: null,
    isEvent: false,
    isFeed: false,
    isFunFactPost: false,
    isFundraiser: false,
    isGroup: false,
    isPageNewsFeed: false,
    isProfileReviews: false,
    isSocialLearning: false,
    isTimeline: true,
    isWorkSharedDraft: false,
    privacySelectorRenderLocation: 'COMET_STREAM',
    referringStoryRenderLocation: null,
    renderLocation: 'timeline',
    scale: 1,
    useDefaultActor: false,
});

/** id numerik postingan dari id story base64 (`S:_I<aktor>:<id>[:<id>]`). */
export const postIdOfStory = (storyId: string): string | undefined => Buffer.from(storyId, 'base64').toString().split(':').at(-1)?.match(/^\d+$/)?.[0];

/** Bentuk kanonik id story untuk trash: `S:_I<aktor>:<id>:<id>`. */
export const canonicalStoryId = (actor: string, storyId: string): string => {
    const pid = postIdOfStory(storyId);
    return pid ? Buffer.from(`S:_I${actor}:${pid}:${pid}`).toString('base64') : storyId;
};

/** Field yang dikirim web app Comet pada query upload: sama dengan mutation, ditambah token halaman. */
const uploadFields = (actor: string, t: MetaTokens) => ({ ...webForm(actor, t), ...(t.dtsg && { fb_dtsg: t.dtsg, jazoest: jazoestOf(t.dtsg) }), lsd: t.lsd });

const withoutContentType = (headers: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([k]) => k !== 'content-type'));

/** Nilai rahasia sesi yang tidak boleh muncul di log atau pesan galat. */
const secretsOf = (actor: string, t: MetaTokens): string[] => [actor, t.lsd, t.dtsg, t.csrf, ...t.cookie.split(';').map((pair) => pair.slice(pair.indexOf('=') + 1).trim())].filter((v): v is string => !!v && v.length >= 4);

/**
 * Ringkasan jawaban yang tak terbaca: status, content-type, ukuran, lalu potongan teks yang sudah dibersihkan.
 * Dari halaman HTML hanya teks yang tampil (isi script/style dan atribut dibuang), token panjang dan angka id disamarkan.
 * Murni.
 */
export const describeAnswer = (status: number, contentType: string | null, text: string, secrets: string[] = []): string => {
    let snippet = /<(?:!doctype|html|head|body|title)\b/i.test(text) ? text.replace(/<(script|style)\b[\s\S]*?(?:<\/\1>|$)/gi, ' ').replace(/<[^>]*>/g, ' ') : text;
    for (const secret of secrets) {
        snippet = snippet.replaceAll(secret, '[secret]');
    }
    snippet = snippet
        .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
        .replace(/[\w+/=%:-]{20,}/g, '[token]')
        .replace(/\d{6,}/g, '[number]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
    return `HTTP ${status}, ${contentType?.split(';')[0] || 'no content-type'}, ${text.length} chars${snippet ? `: ${snippet}` : ', empty body'}`;
};

/** Baca jawaban upload (JSON berawalan `for (;;);`); jawaban lain dicatat dan dijelaskan di galat. */
const readUpload = async (response: Response, step: string, secrets: string[]): Promise<any> => {
    const text = await response.text();
    try {
        return JSON.parse(text.replace(/^for \(;;\);/, ''));
    } catch {
        const seen = describeAnswer(response.status, response.headers.get('content-type'), text, secrets);
        console.warn(`[facebook-upload] ${step}: unreadable answer, ${seen}`);
        throw new HttpError(502, `Facebook returned an unreadable ${step} answer (${seen}).`);
    }
};

/** Jawaban upload terbaca tetapi menolak: catat status dan kode galat, tanpa isi jawaban. */
const refusedUpload = (response: Response, step: string, body: any): HttpError => {
    const reason = String(body?.errorDescription ?? body?.errorSummary ?? `${step} failed`);
    const code = Number.isInteger(body?.error) ? `, error ${body.error}` : '';
    console.warn(`[facebook-upload] ${step}: refused, HTTP ${response.status}${code}`);
    return mapMetaError(facebookSite, response.status, `${reason} (${step}, HTTP ${response.status}${code})`);
};

/**
 * Semua langkah sebelum mutation composer tidak bisa membuat postingan. Kegagalan yang tadinya 502 (dibaca pemanggil
 * sebagai "mungkin sudah terbit") dilaporkan 422: pasti gagal. Status lain (400, 413, 429, 503) tetap.
 */
const beforeCreate = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
        return await work();
    } catch (error) {
        if (error instanceof HttpError && error.status !== 502) {
            throw error;
        }
        const reason = error instanceof HttpError ? error.message : `${(error as Error)?.name ?? 'Error'} while preparing the post.`;
        console.warn(`[facebook-upload] nothing was posted: ${reason}`);
        throw new HttpError(422, `Nothing was posted on Facebook. ${reason}`);
    }
};

/** Unggah satu foto ke composer; mengembalikan photoID. */
export const uploadPhoto = async (actor: string, t: MetaTokens, bytes: Uint8Array, type: string): Promise<string> => {
    const form = new FormData();
    form.set('source', '8');
    form.set('profile_id', actor);
    form.set('waterfallxapp', 'comet');
    form.set('farr', new Blob([bytes as BlobPart], { type }), `photo.${type.split('/')[1] ?? 'jpg'}`);
    form.set('upload_id', `jsc_c_${Math.floor(Math.random() * 1e6).toString(36)}`);
    const response = await request(`https://upload.facebook.com/ajax/react_composer/attachments/photo/upload?${new URLSearchParams(uploadFields(actor, t))}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 120,
        // www → upload.facebook.com adalah same-site, bukan same-origin
        headers: { ...withoutContentType(metaHeaders(facebookSite, t)), 'sec-fetch-site': 'same-site' },
        body: form,
    });
    const body = await readUpload(response, 'photo upload', secretsOf(actor, t));
    const id = body?.payload?.photoID as string | undefined;
    if (!id) {
        throw refusedUpload(response, 'photo upload', body);
    }
    return String(id);
};

/**
 * Unggah satu video lewat start → rupload → receive; mengembalikan video_id.
 * Web app mengirim seluruh file dalam satu request rupload; `start_offset`/`end_offset` dari jawaban `start`
 * hanya muncul di header dan akhiran URL (mis. 1 MB untuk file 7 MB), `receive` memakai ukuran file.
 */
export const uploadVideo = async (actor: string, t: MetaTokens, bytes: Uint8Array, type: string): Promise<string> => {    const cfgRes = await metaMutation(facebookSite, t, 'CometComposerVideoUploaderConfigQuery', uploaderConfigDocId, { actorID: actor, entryPoint: 'timeline', targetID: '' }, '/api/graphql/', { av: actor, __user: actor, __a: '1' });
    let cfg: any = {};
    try {
        cfg = JSON.parse(cfgRes.body?.data?.viewer?.comet_composer_video_uploader_config ?? '{}');
    } catch {
        cfg = {};
    }
    const startUri: string = cfg.chunk_start_uri ?? 'https://vupload-edge.facebook.com/ajax/video/upload/requests/start/';
    const receiveUri: string = cfg.chunk_receive_uri ?? 'https://vupload-edge.facebook.com/ajax/video/upload/requests/receive/';
    const ruploadHost = `${cfg.resumable_service_name ?? 'rupload.up'}.${cfg.resumable_service_domain ?? 'facebook.com'}`;
    const waterfall = randomUUID();
    const ext = type.split('/')[1] === 'quicktime' ? 'mov' : (type.split('/')[1] ?? 'mp4');
    const common = { waterfall_id: waterfall, target_id: actor, source: 'composer', composer_entry_point_ref: 'timeline', supports_chunking: 'true' };
    const post = async (url: string, step: string, fields: Record<string, string>) => {
        const response = await request(`${url}?${new URLSearchParams({ av: actor })}`, {
            method: 'POST',
            mode: 'xhr',
            retries: 0,
            timeout: 120,
            headers: { ...metaHeaders(facebookSite, t), X_FB_VIDEO_WATERFALL_ID: waterfall },
            body: new URLSearchParams({ ...fields, ...uploadFields(actor, t) }),
        });
        const body = await readUpload(response, step, secretsOf(actor, t));
        if (!body?.payload) {
            throw refusedUpload(response, step, body);
        }
        return body.payload;
    };
    const started = await post(startUri, 'video upload start', { ...common, supports_file_api: 'true', file_size: String(bytes.length), file_extension: ext, partition_start_offset: '0', partition_end_offset: String(bytes.length), has_file_been_replaced: 'false' });
    const videoId = String(started.video_id ?? '');
    const sessionId = String(started.upload_session_id ?? '');
    if (!videoId || !sessionId) {
        throw new HttpError(502, 'Facebook did not start the video upload.');
    }
    const from = Number(started.start_offset ?? 0);
    const to = Number(started.end_offset ?? bytes.length);
    const t0 = Date.now();
    const rupload = await request(`https://${ruploadHost}/fb_video/${randomUUID().replaceAll('-', '')}-${from}-${to}?dpr=1`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        timeout: 300,
        headers: {
            ...metaHeaders(facebookSite, t),
            'content-type': 'application/octet-stream',
            offset: String(from),
            'x-entity-length': String(bytes.length),
            'x-entity-name': `video.${ext}`,
            'x-entity-type': type,
            'x-total-asset-size': String(bytes.length),
            composer_session_id: randomUUID(),
            end_offset: String(to),
            id: sessionId,
            product_media_id: videoId,
            start_offset: String(from),
        },
        body: from > 0 ? bytes.slice(from) : bytes,
    });
    const answer = await rupload.text();
    let chunk: string | undefined;
    try {
        chunk = JSON.parse(answer)?.h;
    } catch {
        chunk = undefined;
    }
    if (!rupload.ok || !chunk) {
        const seen = describeAnswer(rupload.status, rupload.headers.get('content-type'), answer, secretsOf(actor, t));
        console.warn(`[facebook-upload] video bytes: refused, ${seen}`);
        throw new HttpError(502, `Facebook refused the video bytes (${seen}).`);
    }
    const elapsed = Math.max(Date.now() - t0, 1) / 1000;
    const received = await post(receiveUri, 'video upload finish', { ...common, video_id: videoId, supports_upload_service: 'true', partition_start_offset: '0', partition_end_offset: String(bytes.length), start_offset: '0', end_offset: String(bytes.length), upload_speed: String(bytes.length / elapsed), fbuploader_video_file_chunk: chunk, has_file_been_replaced: 'false' });
    if (Number(received.end_offset) !== bytes.length) {
        throw new HttpError(502, 'Facebook did not confirm the whole video.');
    }
    return videoId;
};

const checkFacebookMedia = (kinds: string[]) => {
    const videos = kinds.filter((k) => k === 'tweet_video').length;
    if (kinds.some((k) => k === 'tweet_gif')) {
        throw badRequest('GIF is not supported for Facebook posts yet; use an image or a video.');
    }
    if (videos > 1 || (videos === 1 && kinds.length > 1)) {
        throw badRequest('A Facebook post carries either up to 10 images or one video.');
    }
    if (kinds.length > 10) {
        throw badRequest('A Facebook post carries at most 10 images.');
    }
};

export const postFacebook = async (input: FacebookPostInput) => {
    const cookie = requireMetaCookie(facebookSite);
    const actor = userIdOf(cookie);
    if (!actor) {
        throw badRequest('FACEBOOK_COOKIE must contain c_user.');
    }
    if (input.replyTo) {
        return commentFacebook(input, cookie, actor);
    }
    const media = input.media ?? [];
    if (!input.text.trim() && media.length === 0) {
        throw badRequest('A Facebook post needs "text" or "media".');
    }
    if (input.text.length > 63_000) {
        throw badRequest('A Facebook post is at most 63000 characters.');
    }
    const { tokens, attachments } = await beforeCreate(async () => {
        const loaded = [];
        for (const item of media) {
            // eslint-disable-next-line no-await-in-loop
            loaded.push(await loadMedia(item));
        }
        checkFacebookMedia(loaded.map((m) => m.category));
        const tokens = await openMeta(facebookSite, cookie);
        const attachments: Attachment[] = [];
        for (const item of loaded) {
            // eslint-disable-next-line no-await-in-loop
            attachments.push(item.category === 'tweet_video' ? videoAttachment(await uploadVideo(actor, tokens, item.bytes, item.type)) : photoAttachment(await uploadPhoto(actor, tokens, item.bytes, item.type)));
        }
        return { tokens, attachments };
    });
    const { status, body } = await metaMutation(facebookSite, tokens, 'ComposerStoryCreateMutation', composerDocId, buildComposerVariables(actor, input.text, attachments, input.audience ?? 'public', { mutation: '1', idempotence: randomUUID(), session: randomUUID() }), '/api/graphql/', webForm(actor, tokens));
    const created = body?.data?.story_create;
    const storyId = (created?.story?.id ?? created?.story_id) as string | undefined;
    if (!storyId) {
        throw mapMetaError(facebookSite, status, String(body?.errors?.[0]?.message ?? 'Facebook did not create the post'));
    }
    const pid = postIdOfStory(storyId);
    const url = (created?.story?.url as string | undefined) ?? (pid ? `${facebookSite.base}/permalink.php?story_fbid=${pid}&id=${actor}` : `${facebookSite.base}/${actor}`);
    return { id: storyId, url };
};

const commentFacebook = async (input: FacebookPostInput, cookie: string, actor: string) => {
    if (!input.text.trim()) {
        throw badRequest('A Facebook comment needs "text".');
    }
    if (input.text.length > 8000) {
        throw badRequest('A Facebook comment is at most 8000 characters.');
    }
    const postId = facebookTargetId(input.replyTo!);
    const tokens = await openMeta(facebookSite, cookie);
    const { status, body } = await metaMutation(facebookSite, tokens, 'useCometUFICreateCommentMutation', createCommentDocId, buildCreateCommentVariables(actor, postId, input.text, { mutation: '1', idempotence: randomUUID(), session: randomUUID() }), '/api/graphql/', webForm(actor, tokens));
    const id = /"id":"(Y29tbWVudDo[A-Za-z0-9=]+)"/.exec(JSON.stringify(body?.data?.comment_create ?? {}))?.[1];
    if (!id) {
        throw mapMetaError(facebookSite, status, String(body?.errors?.[0]?.message ?? body?.data?.comment_create?.error?.message ?? `HTTP ${status}`));
    }
    const numeric = numericCommentId(id);
    const url = new URL(input.replyTo!.startsWith('http') ? input.replyTo! : `${facebookSite.base}/${postId}`);
    if (numeric) {
        url.searchParams.set('comment_id', numeric);
    }
    return { id, url: url.toString() };
};

/** Hapus komentar (id `Y29tbWVudDo…`) atau pindahkan postingan ke trash (id story base64 `UzpfSTEw…`). */
export const deleteFacebook = async (id: string) => {
    const cookie = requireMetaCookie(facebookSite);
    const actor = userIdOf(cookie);
    if (!actor) {
        throw badRequest('FACEBOOK_COOKIE must contain c_user.');
    }
    const comment = /^Y29tbWVudDo[A-Za-z0-9=]+$/.test(id);
    if (!comment && !/^UzpfS[A-Za-z0-9=]+$/.test(id)) {
        throw badRequest('The id must be the comment id (Y29tbWVudDo…) or the post id (UzpfSTEw…) returned by the post call.');
    }
    const tokens = await openMeta(facebookSite, cookie);
    if (comment) {
        const { status, body } = await metaMutation(facebookSite, tokens, 'useCometUFIDeleteCommentMutation', deleteCommentDocId, buildDeleteCommentVariables(actor, id), '/api/graphql/', webForm(actor, tokens));
        if (!body?.data?.comment_delete?.deleted_comment_id) {
            throw mapMetaError(facebookSite, status, String(body?.errors?.[0]?.message ?? `HTTP ${status}`));
        }
        return { id, deleted: true };
    }
    const { status, body } = await metaMutation(facebookSite, tokens, 'useCometTrashPostMutation', trashDocId, { input: { story_id: canonicalStoryId(actor, id), story_location: 'TIMELINE', actor_id: actor, client_mutation_id: '1' } }, '/api/graphql/', webForm(actor, tokens));
    if (body?.data?.move_to_trash_story?.success !== true) {
        throw mapMetaError(facebookSite, status, String(body?.errors?.[0]?.message ?? `HTTP ${status}`));
    }
    return { id, deleted: true, trashed: true };
};
