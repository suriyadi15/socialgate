// Write side of X (post, delete, me, session), ported from postgate. It shares the session handling (cookies, query ids,
// x-client-transaction-id) with the read routes in ./twitter, so one account has one session.
import { getEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { request } from '../http';
import { beforeCreate, diagnosed, secretsOf } from '../publish';
import { avatarUrlOf } from '../profile';
import { apiUrl, bearerToken, cookieString, getCookies, getQueryIds, getTransactionId, renewCsrf, requireCredential, twitterGet } from './twitter';

const uploadUrl = 'https://upload.x.com/i/media/upload.json';

const createTweetFeatures = {
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: true,
    rweb_cashtags_composer_attachment_enabled: true,
    responsive_web_jetfuel_frame: true,
    rweb_sports_post_context_enabled: true,
    x_elections_post_context_enabled: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    rweb_conversational_replies_downvote_enabled: false,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    responsive_web_nested_quote_preview_enabled: true,
    articles_preview_enabled: true,
    rweb_cashtags_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
};
const userFeatures = {
    hidden_profile_subscriptions_enabled: true,
    rweb_tipjar_consumption_enabled: true,
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    subscriptions_verification_info_is_identity_verified_enabled: true,
    subscriptions_verification_info_verified_since_enabled: true,
    highlights_tweets_tab_ui_enabled: true,
    responsive_web_twitter_article_notes_tab_enabled: true,
    subscriptions_feature_can_gift_premium: true,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    responsive_web_graphql_timeline_navigation_enabled: true,
};


type Call = {
    method?: 'GET' | 'POST';
    json?: unknown;
    body?: FormData | URLSearchParams;
    /** Path signed into x-client-transaction-id, the web client sends one with every mutation. */
    transactionPath?: string;
    timeout?: number;
    /** Skip the cached cookies and bootstrap again (used by the session check). */
    refreshCookies?: boolean;
    /** The page the web app would be on when it makes this call. */
    referer?: string;
};

/** A call to the web API as the logged-in account. A 404 that comes with a transaction id is retried once with fresh keys. */
export const twitterCall = async (url: string, call: Call = {}, refreshTransactionId = false, csrfRetried = false): Promise<Response> => {
    const cookies = await getCookies(call.refreshCookies);
    const method = call.method ?? 'GET';
    const transactionId = call.transactionPath ? await getTransactionId(method, call.transactionPath, refreshTransactionId) : undefined;
    const response = await request(url, {
        method,
        json: call.json,
        body: call.body,
        timeout: call.timeout,
        retries: 0,
        // The web app's own XHR/fetch calls carry no navigation headers (accept: text/html, sec-fetch-user, ...)
        mode: 'xhr',
        headers: {
            accept: '*/*',
            authorization: bearerToken,
            'cache-control': 'no-cache',
            cookie: cookieString(cookies),
            // Reads look like the web app's own calls (same as the feed routes); writes also go to upload.x.com
            ...(method === 'POST' && { origin: 'https://x.com' }),
            referer: call.referer ?? 'https://x.com/home',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            // x.com/i/api is the page's own origin; only the media host (upload.x.com) is a sibling site
            'sec-fetch-site': new URL(url).hostname === 'x.com' ? 'same-origin' : 'same-site',
            'x-csrf-token': cookies.ct0,
            'x-twitter-active-user': 'yes',
            'x-twitter-auth-type': 'OAuth2Session',
            'x-twitter-client-language': 'en',
            ...(transactionId && { 'x-client-transaction-id': transactionId }),
        },
    });
    // X rotates cookies (ct0, ...) now and then: report the new jar to the caller so it can store it
    const rotated = { ...cookies };
    for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const index = pair.indexOf('=');
        if (index > 0 && pair.slice(index + 1) !== '') {
            rotated[pair.slice(0, index)] = pair.slice(index + 1);
        }
    }
    if (cookieString(rotated) !== cookieString(cookies)) {
        recordSession({ TWITTER_COOKIE: cookieString(rotated) });
    }
    // A rejected transaction id never reaches the action, so repeating the call cannot post twice
    if (response.status === 404 && transactionId && !refreshTransactionId) {
        return twitterCall(url, call, true, csrfRetried);
    }
    // A stale csrf cookie is refused before the action runs, so repeating the call with the fresh one cannot post twice
    if ((response.status === 401 || response.status === 403) && !csrfRetried && renewCsrf(cookies, response)) {
        return twitterCall(url, { ...call, refreshCookies: false }, refreshTransactionId, true);
    }
    if (response.status === 401 || response.status === 403) {
        throw needsCredential('Twitter refused the credential (TWITTER_AUTH_TOKEN / TWITTER_COOKIE), it is expired, locked or blocked.');
    }
    if (response.status === 429) {
        throw new HttpError(429, 'Twitter rate limit reached for this account, try again later.');
    }
    return response;
};

/** Twitter answers 200 with `errors` for most refusals, the codes decide what the caller should do. */
export const mapGraphqlError = (errors: Array<{ code?: number; message?: string }>): HttpError => {
    const first = errors[0] ?? {};
    const message = `Twitter: ${first.message ?? 'unknown error'}${first.code ? ` (code ${first.code})` : ''}`;
    switch (first.code) {
        case 187: // duplicate status
            return new HttpError(409, message);
        case 186: // too long
        case 189: // tweet cannot be found to reply to / quote
            return new HttpError(400, message);
        case 144: // status does not exist
            return notFound(message);
        case 64: // suspended
        case 32: // could not authenticate
        case 89: // invalid or expired token
        case 326: // account locked, needs verification
            return needsCredential(message);
        case 88: // rate limit
        case 185: // daily post limit
            return new HttpError(429, message);
        case 226: // looks automated
        case 344: // limit reached
        case 220: // not allowed to act on this tweet
            return new HttpError(422, message);
        default:
            return new HttpError(502, message);
    }
};

const xSecrets = () => secretsOf(getEnv('TWITTER_COOKIE'), getEnv('TWITTER_AUTH_TOKEN'));

const graphql = async (operation: 'CreateTweet' | 'DeleteTweet', variables: unknown, features: unknown, referer?: string) => {
    const ids = await getQueryIds();
    const path = `/graphql/${ids[operation]}/${operation}`;
    const response = await twitterCall(`${apiUrl}${path}`, { method: 'POST', json: { variables, features, queryId: ids[operation] }, transactionPath: `/i/api${path}`, referer });
    const answer = await response.text();
    let data: any;
    try {
        data = JSON.parse(answer);
    } catch {
        throw diagnosed(new HttpError(502, `Twitter answered ${response.status} without JSON.`), response, answer, xSecrets());
    }
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
        throw diagnosed(mapGraphqlError(data.errors), response, answer, xSecrets());
    }
    if (!response.ok) {
        throw diagnosed(new HttpError(502, `Twitter answered ${response.status}.`), response, answer, xSecrets());
    }
    return data;
};

// --- media ---
export type MediaInput = { url?: string; data?: string; type?: string };
type Category = 'tweet_image' | 'tweet_gif' | 'tweet_video';

const limits: Record<Category, number> = { tweet_image: 5 * 1024 * 1024, tweet_gif: 15 * 1024 * 1024, tweet_video: 512 * 1024 * 1024 };
const chunkSize = 4 * 1024 * 1024;

export const categoryOf = (type: string): Category => {
    if (type === 'image/gif') {
        return 'tweet_gif';
    }
    if (type.startsWith('image/')) {
        return 'tweet_image';
    }
    if (type.startsWith('video/')) {
        return 'tweet_video';
    }
    throw badRequest(`Unsupported media type "${type}", expected an image, a GIF or a video.`);
};

export const chunks = (bytes: Uint8Array, size = chunkSize): Uint8Array[] => {
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += size) {
        parts.push(bytes.subarray(offset, offset + size));
    }
    return parts;
};

/** `MEDIA_DIRECT_HOSTS` (process environment only, never a request header): exact `host` or `host:port`, comma separated. */
export const isDirectMediaHost = (url: URL): boolean =>
    (process.env.MEDIA_DIRECT_HOSTS ?? '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .includes(url.host);

export const loadMedia = async (media: MediaInput): Promise<{ bytes: Uint8Array; type: string; category: Category }> => {
    let bytes: Uint8Array;
    let type: string;
    if (media.url) {
        let url: URL;
        try {
            url = new URL(media.url);
        } catch {
            throw badRequest(`media.url "${media.url}" is not a URL.`);
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            throw badRequest('media.url must be http or https.');
        }
        // The operator's own media storage is read directly: a slow account proxy must not stop a post there.
        // Redirects are not followed then, so the listed host cannot send the server's address elsewhere.
        const direct = isDirectMediaHost(url);
        const response = await request(url.toString(), { timeout: 120, retries: 1, ...(direct && { direct, redirect: 'manual' as const }) });
        if (!response.ok) {
            throw badRequest(`media.url answered ${response.status}.`);
        }
        type = (media.type ?? response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        bytes = new Uint8Array(await response.arrayBuffer());
    } else if (media.data) {
        if (!media.type) {
            throw badRequest('media.type is required with media.data, for example "image/png".');
        }
        type = media.type.toLowerCase();
        bytes = new Uint8Array(Buffer.from(media.data, 'base64'));
    } else {
        throw badRequest('Each media needs "url" or "data" with "type".');
    }
    const category = categoryOf(type);
    if (bytes.length === 0) {
        throw badRequest('The media is empty.');
    }
    if (bytes.length > limits[category]) {
        throw new HttpError(413, `The ${category.replace('tweet_', '')} is larger than ${limits[category] / 1024 / 1024} MB.`);
    }
    return { bytes, type, category };
};

const upload = async (command: Record<string, string>, extra?: { index: number; chunk: Uint8Array }) => {
    let response: Response;
    if (extra) {
        const form = new FormData();
        for (const [k, v] of Object.entries(command)) {
            form.set(k, v);
        }
        form.set('segment_index', String(extra.index));
        form.set('media', new Blob([extra.chunk as BlobPart]), 'blob');
        response = await twitterCall(uploadUrl, { method: 'POST', body: form, timeout: 120 });
    } else if (command.command === 'STATUS') {
        response = await twitterCall(`${uploadUrl}?${new URLSearchParams(command)}`);
    } else {
        response = await twitterCall(uploadUrl, { method: 'POST', body: new URLSearchParams(command) });
    }
    if (!response.ok) {
        const answer = await response.text().catch(() => '');
        throw diagnosed(new HttpError(502, `Twitter media upload (${command.command}) answered ${response.status}.`), response, answer, xSecrets());
    }
    const text = await response.text();
    return text ? JSON.parse(text) : {};
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Loaded = Awaited<ReturnType<typeof loadMedia>>;

const uploadMedia = async ({ bytes, type, category }: Loaded): Promise<string> => {
    const init = await upload({ command: 'INIT', total_bytes: String(bytes.length), media_type: type, media_category: category });
    const id: string = init.media_id_string;
    if (!id) {
        throw new HttpError(502, 'Twitter media upload did not return a media id.');
    }
    for (const [index, chunk] of chunks(bytes).entries()) {
        // eslint-disable-next-line no-await-in-loop
        await upload({ command: 'APPEND', media_id: id }, { index, chunk });
    }
    let info = (await upload({ command: 'FINALIZE', media_id: id })).processing_info;
    const deadline = Date.now() + 120_000;
    while (info && (info.state === 'pending' || info.state === 'in_progress')) {
        if (Date.now() > deadline) {
            throw new HttpError(502, 'Twitter took too long to process the media.');
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(Math.max(1, info.check_after_secs ?? 2) * 1000);
        // eslint-disable-next-line no-await-in-loop
        info = (await upload({ command: 'STATUS', media_id: id })).processing_info;
    }
    if (info?.state === 'failed') {
        throw badRequest(`Twitter rejected the media: ${info.error?.message ?? 'processing failed'}.`);
    }
    return id;
};

// --- tweets ---
export type TweetInput = { text: string; replyTo?: string; quoteUrl?: string; sensitive?: boolean; media?: MediaInput[]; /** false = do not open the target tweet first (tests); default true for replies. */ warmup?: boolean };

/** Accepts a tweet id or a tweet URL. */
export const tweetIdOf = (value: string): string => {
    const id = value.match(/^\d{1,25}$/)?.[0] ?? value.match(/\/status(?:es)?\/(\d{1,25})/)?.[0].replace(/\D/g, '');
    if (!id) {
        throw badRequest(`"${value}" is not a tweet id or tweet URL.`);
    }
    return id;
};

export const buildCreateTweetVariables = (input: TweetInput, mediaIds: string[] = []) => ({
    tweet_text: input.text,
    dark_request: false,
    media: { media_entities: mediaIds.map((media_id) => ({ media_id, tagged_users: [] })), possibly_sensitive: input.sensitive ?? false },
    semantic_annotation_ids: [],
    ...(input.replyTo && { reply: { in_reply_to_tweet_id: tweetIdOf(input.replyTo), exclude_reply_user_ids: [] } }),
    disallowed_reply_options: null,
    ...(input.quoteUrl && { attachment_url: input.quoteUrl }),
});

/** A tweet takes up to 4 images, or exactly one GIF or video. */
export const checkMedia = (categories: Category[]) => {
    if (categories.length > 4) {
        throw badRequest('A tweet takes at most 4 media.');
    }
    if (categories.length > 1 && categories.some((c) => c !== 'tweet_image')) {
        throw badRequest('A GIF or a video cannot be combined with other media.');
    }
};

/** Pause between opening the target tweet and sending the reply, in ms. A person reads before answering. */
export const replyWarmupMs = [2000, 6000] as const;
export const pickWarmupMs = (rng: () => number = Math.random) => Math.round(replyWarmupMs[0] + rng() * (replyWarmupMs[1] - replyWarmupMs[0]));

/** True when a TweetDetail answer lists the focal tweet (a missing one means deleted or not visible to this account). */
export const showsTweet = (data: any, id: string): boolean => {
    const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions;
    if (!Array.isArray(instructions)) {
        return true; // unknown shape: do not block the reply on a guess
    }
    const entries = instructions.flatMap((i: any) => i?.entries ?? []);
    return entries.some((e: any) => e?.entryId === `tweet-${id}`);
};

/**
 * Opens the tweet a reply goes to, as the web app does before its composer is used (read only, same call as /tweet/:id/status/:status).
 * It also catches a target that is gone before anything is posted. A read that fails for another reason does not block the reply.
 */
export const warmReply = async (replyTo: string, sleepFn: (ms: number) => Promise<void> = sleep, rng?: () => number) => {
    const id = tweetIdOf(replyTo);
    try {
        const data = await twitterGet('TweetDetail', { focalTweetId: id, with_rux_injections: false, includePromotedContent: true, withCommunity: true, withQuickPromoteEligibilityTweetFields: true, withBirdwatchNotes: true, withVoice: true, withV2Timeline: true });
        if (!showsTweet(data, id)) {
            throw badRequest(`The tweet ${id} is not visible to this account (deleted, protected or blocked).`);
        }
    } catch (error) {
        if (error instanceof HttpError && (error.status === 400 || error.status === 429 || error.status === 503)) {
            throw error;
        }
        // any other failure of the read: carry on
    }
    await sleepFn(pickWarmupMs(rng));
};

export const postTweet = async (input: TweetInput) => {
    requireCredential();
    if ((input.media?.length ?? 0) > 4) {
        throw badRequest('A tweet takes at most 4 media.');
    }
    if (!input.text.trim() && !input.media?.length) {
        throw badRequest('Send "text", "media" or both.');
    }
    if (input.quoteUrl && !/^https?:\/\/(?:[\w.-]+\.)?(?:x|twitter)\.com\/.+\/status\/\d+/.test(input.quoteUrl)) {
        throw badRequest('"quoteUrl" must be the URL of a tweet.');
    }
    if (input.replyTo) {
        tweetIdOf(input.replyTo);
    }
    // Everything up to CreateTweet cannot publish: a failure here is reported as definite
    const mediaIds = await beforeCreate('X', async () => {
        if (input.replyTo && input.warmup !== false) {
            await warmReply(input.replyTo);
        }
        // Everything is downloaded and checked before the first byte is uploaded
        const loaded: Loaded[] = [];
        for (const media of input.media ?? []) {
            // eslint-disable-next-line no-await-in-loop
            loaded.push(await loadMedia(media));
        }
        checkMedia(loaded.map((m) => m.category));
        const ids: string[] = [];
        for (const media of loaded) {
            // Upload one by one, the order of the array is the order in the tweet
            // eslint-disable-next-line no-await-in-loop
            ids.push(await uploadMedia(media));
        }
        // Cookies and signing keys are fetched now (and cached), so failing to get them is not "maybe posted"
        await getCookies();
        await getTransactionId('POST', '/i/api/graphql/CreateTweet', false);
        return ids;
    });
    const data = await graphql('CreateTweet', buildCreateTweetVariables(input, mediaIds), createTweetFeatures, input.replyTo ? `https://x.com/i/status/${tweetIdOf(input.replyTo)}` : undefined);
    const result = data?.data?.create_tweet?.tweet_results?.result;
    const id: string | undefined = result?.rest_id ?? result?.tweet?.rest_id;
    if (!id) {
        throw new HttpError(502, 'Twitter did not return the new tweet.');
    }
    const username: string | undefined = result?.core?.user_results?.result?.core?.screen_name ?? result?.core?.user_results?.result?.legacy?.screen_name;
    return { id, url: `https://x.com/${username ?? 'i/web'}/status/${id}` };
};

export const deleteTweet = async (idOrUrl: string) => {
    const id = tweetIdOf(idOrUrl);
    const data = await graphql('DeleteTweet', { tweet_id: id, dark_request: false }, {});
    if (!data?.data?.delete_tweet?.tweet_results) {
        throw new HttpError(502, 'Twitter did not confirm the deletion.');
    }
    return { id, deleted: true };
};

/** The numeric id of the account, from the `twid` cookie (`u%3D<id>`) a logged-in jar carries. */
const accountIdOf = (jar: Record<string, string>): string | undefined => decodeURIComponent(jar.twid ?? '').match(/^u=(\d+)$/)?.[1];

/**
 * Who the credential belongs to, proven by a logged-in GraphQL read (the 1.1 account endpoints answer 404 on the web API now).
 * With `username` the read is UserByScreenName, the same call the feed routes make and the one X accepts reliably; without it
 * the id comes from the `twid` cookie (UserByRestId, whose live query id is not always accepted). 401/403 become 503.
 */
export const getMe = async (refreshCookies = false, username?: string) => {
    requireCredential();
    const jar = await getCookies(refreshCookies);
    const id = accountIdOf(jar);
    if (!username && !id) {
        // A jar built from a bare auth_token has no twid: ct0 was handed out, but the account is not known
        return { id: undefined, username: undefined, name: undefined };
    }
    const data = username
        ? await twitterGet('UserByScreenName', { screen_name: username.replace(/^@/, ''), withSafetyModeUserFields: true })
        : await twitterGet('UserByRestId', { userId: id, withSafetyModeUserFields: true });
    const user = data?.data?.user?.result;
    if (!user?.rest_id) {
        throw needsCredential('Twitter did not return the account of the credential.');
    }
    return { id: user.rest_id as string, username: (user.core?.screen_name ?? user.legacy?.screen_name) as string | undefined, name: (user.core?.name ?? user.legacy?.name) as string | undefined, avatar_url: avatarOf(user) };
};

/**
 * The profile picture link in the user object the check already read (no request of its own). X serves the 48 px
 * `_normal` size by default; `_400x400` is the documented size for a display picture. Left out when X gives none.
 */
export const avatarOf = (user: any): string | undefined => {
    const url = avatarUrlOf(user?.avatar?.image_url ?? user?.legacy?.profile_image_url_https);
    return url?.replace(/_normal(\.\w+)$/, '_400x400$1');
};

/** Health of the credential: the account it belongs to, checked live. 503 = expired/locked, 429 = limited. */
export const getSession = async (username?: string) => ({ account: await getMe(true, username) });
