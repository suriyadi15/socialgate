// Ported from RSSHub lib/routes/instagram/index.ts, web-api/utils.ts and templates/render.ts (user feed only)
import { CookieJar } from 'tough-cookie';

import { tryGet } from '../cache';
import { getEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import type { Feed, Item } from '../feed';
import { escapeHtml, img, textToHtml, video } from '../html';
import { request, requestWithin } from '../http';
import type { PostDetail, PostMedia } from '../post';
import { parseDate } from '../time';
import { isShortcode, openGraph } from './post-url';
import { idToShortcode, shortcodeToId } from './shortcode';

const baseUrl = 'https://www.instagram.com';

// Persisted query ids of the web app, they change when Instagram ships a new build
const docIds = {
    PolarisLoggedOutDesktopWWWPostRootContentQuery: '28459077533770840',
    PolarisLoggedOutDesktopWWWProfilePostsTabContentQuery_connection: '28904005159232689',
    PolarisProfilePageContentQuery: '28036671149327607',
    PolarisProfilePostsQuery: '28570182382647478',
    PolarisProfileStoryHighlightsTrayContentQuery: '26970053832668570',
    PolarisStoriesV3ReelPageStandaloneQuery: '29184890191114309',
};

type Tokens = { lsd?: string; dtsg?: string };
type User = {
    id: string;
    username: string;
    is_private: boolean;
    friendship_status?: { following: boolean };
    full_name: string;
    biography?: string;
    profile_pic_url: string;
    hd_profile_pic_url_info?: { url: string };
};

const csrfOf = async (jar: CookieJar) => (await jar.getCookieString(baseUrl)).match(/csrftoken=([^;]+)/)?.[1];

const apiHeaders = async (jar: CookieJar) => {
    const csrf = await csrfOf(jar);
    return {
        accept: '*/*',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'x-asbd-id': '359341',
        ...(csrf && { 'x-csrftoken': csrf }),
        'x-ig-app-id': '936619743392459',
        'x-ig-www-claim': '0',
        cookie: await jar.getCookieString(baseUrl),
    };
};

const loadPage = async (url: string, jar: CookieJar) => {
    const response = await request(url, { headers: { cookie: await jar.getCookieString(baseUrl) } });
    await Promise.all(response.headers.getSetCookie().map((c) => jar.setCookie(c, baseUrl)));
    const html = await response.text();
    const csrf = /"csrf_token":"([A-Za-z0-9]+)"/.exec(html)?.[1];
    if (csrf && !(await csrfOf(jar))) {
        await jar.setCookie(`csrftoken=${csrf}; Path=/; Secure`, baseUrl);
    }
    return { html, url: response.url };
};

const checkLogin = async (jar: CookieJar) => {
    const response = await request(`${baseUrl}/api/v1/web/fxcal/ig_sso_users/`, {
        method: 'POST',
        headers: { ...(await apiHeaders(jar)), 'content-type': 'application/x-www-form-urlencoded' },
    });
    const body: any = await response.json().catch(() => ({}));
    return body.status === 'ok';
};

const graphql = async (name: keyof typeof docIds, variables: Record<string, unknown>, tokens: Tokens, jar: CookieJar) => {
    const response = await request(`${baseUrl}/api/graphql`, {
        method: 'POST',
        headers: { ...(await apiHeaders(jar)), ...(tokens.lsd && { 'x-fb-lsd': tokens.lsd }) },
        body: new URLSearchParams({
            ...(tokens.lsd && { lsd: tokens.lsd }),
            ...(tokens.dtsg && { fb_dtsg: tokens.dtsg }),
            fb_api_req_friendly_name: name,
            variables: JSON.stringify(variables),
            doc_id: docIds[name],
        }),
    });
    const text = await response.text();
    if (text.startsWith('<')) {
        throw needsCredential('Instagram refused the cookie, INSTAGRAM_COOKIE is missing, expired or blocked.');
    }
    const data = JSON.parse(text.replace(/^for \(;;\);/, ''));
    if (!data.data) {
        throw new HttpError(502, `Instagram ${name} failed: ${data.errors?.[0]?.message ?? 'no data'}`);
    }
    return data.data;
};

const findKey = (value: any, key: string): any => {
    if (value === null || typeof value !== 'object') {
        return;
    }
    if (Object.hasOwn(value, key)) {
        return value[key];
    }
    for (const child of Object.values(value)) {
        const found = findKey(child, key);
        if (found) {
            return found;
        }
    }
};

const guestUser = (html: string): User | undefined =>
    [...html.matchAll(/data-sjs>([^<]*"xig_user_by_username":[^<]*)<\/script>/g)].map((m) => findKey(JSON.parse(m[1]), 'xig_user_by_username')).find((user) => user?.full_name !== undefined);

const mapLimit = async <T, R>(list: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
    const out: R[] = Array.from({ length: list.length });
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, list.length) }, async () => {
            while (next < list.length) {
                const i = next++;
                // eslint-disable-next-line no-await-in-loop
                out[i] = await fn(list[i]);
            }
        })
    );
    return out;
};

const biggest = (media: any) => media.image_versions2.candidates.toSorted((a: any, b: any) => b.width - a.width)[0];

const renderMedia = (media: any, summary: string, alt?: string) => {
    const image = biggest(media);
    const text = summary ? `<p>${textToHtml(summary)}</p>` : '';
    return media.media_type === 2 || media.video_versions?.length ? `${text}${video(media.video_versions[0].url, image.url)}` : `${text}${img(image.url, alt)}`;
};

const renderItem = (node: any): Item => {
    const summary: string = node.caption?.text ?? '';
    let html: string;
    switch (node.product_type) {
        case 'carousel_container': {
            html = node.carousel_media.map((media: any, index: number) => renderMedia(media, index === 0 ? summary : '', node.accessibility_caption)).join('<br>');
            break;
        }
        case 'clips':
        case 'igtv':
        case 'longform':
        case 'feed':
        case 'story': {
            html = renderMedia(node, summary, node.accessibility_caption);
            break;
        }
        default:
            throw new HttpError(502, `Instagram: unhandled post type ${node.product_type}`);
    }
    const music = node.story_music_stickers?.[0]?.music_asset_info ?? node.clips_metadata?.music_info?.music_asset_info;
    if (music?.title || music?.display_artist) {
        html += `<p>🎵 ${escapeHtml([music.title, music.display_artist].filter(Boolean).join(' - '))}</p>`;
    }
    if (node.pk === undefined || node.pk === null || node.pk === '') {
        throw new HttpError(502, 'Instagram media is missing its id');
    }
    const timestamp = node.caption?.created_at_utc || node.taken_at;
    return {
        url: node.product_type === 'story' ? `${baseUrl}/stories/${node.user?.username}/${node.pk}/` : `${baseUrl}/p/${node.code}/`,
        title: summary.split('\n', 1)[0] || node.accessibility_caption || `${node.product_type === 'story' ? 'Story from' : 'Post by'} @${node.user?.username}`,
        contentHtml: html,
        author: node.user?.username,
        published: timestamp ? parseDate(timestamp) : undefined,
    };
};

const cookieJarOf = async (cookie: string | undefined) => {
    const jar = new CookieJar();
    if (cookie) {
        await Promise.all(cookie.split(/;\s*/).map((c) => jar.setCookie(c, baseUrl)));
    }
    return jar;
};

const refusedCookie = (cookie: string | undefined) => needsCredential(cookie ? 'Instagram refused the cookie, INSTAGRAM_COOKIE is expired or blocked.' : 'Instagram asked for a login, send INSTAGRAM_COOKIE.');

const tokensOf = (html: string): Tokens => ({
    lsd: html.match(/"LSD",\[\],\{"token":"([^"]+)"/)?.[1],
    dtsg: html.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/)?.[1],
});

const requireCookie = (what: string) => {
    const cookie = getEnv('INSTAGRAM_COOKIE');
    if (!cookie) {
        throw needsCredential(`Instagram ${what} need INSTAGRAM_COOKIE.`);
    }
    return cookie;
};

/** Opens the profile page of a user: the session (cookie jar, tokens) every other call needs. */
const openProfile = async (username: string, cookie: string | undefined) => {
    const jar = await cookieJarOf(cookie);
    const page = await loadPage(`${baseUrl}/${encodeURIComponent(username)}/`, jar);
    if (page.url.includes('/accounts/login/')) {
        throw refusedCookie(cookie);
    }
    if (page.url.includes('/accounts/suspended/')) {
        throw needsCredential('The Instagram account of the cookie is suspended.');
    }
    const { html } = page;
    const profileId = html.match(/"profile_id":"(\d+)"/)?.[1];
    if (!profileId) {
        throw notFound(`Instagram user @${username} not found.`);
    }
    if (cookie && !(await checkLogin(jar))) {
        throw refusedCookie(cookie);
    }
    return { jar, html, profileId, tokens: tokensOf(html) };
};

const profileQuery = (session: Awaited<ReturnType<typeof openProfile>>) =>
    graphql(
        'PolarisProfilePageContentQuery',
        {
            id: session.profileId,
            enable_integrity_filters: true,
            render_surface: 'PROFILE',
            __relay_internal__pv__PolarisCannesGuardianExperienceEnabledrelayprovider: false,
            __relay_internal__pv__PolarisCASB976ProfileEnabledrelayprovider: false,
            __relay_internal__pv__PolarisWebSchoolsEnabledrelayprovider: false,
            __relay_internal__pv__PolarisRepostsConsumptionEnabledrelayprovider: false,
            __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
        },
        session.tokens,
        session.jar
    );

/** The profile of a user the cookie may look at, for stories and highlights. */
const visibleUser = async (username: string) => {
    const cookie = requireCookie('stories and highlights');
    const session = await openProfile(username, cookie);
    if (!session.tokens.dtsg) {
        throw new HttpError(502, 'Instagram page has an unexpected shape.');
    }
    const user: User = (await profileQuery(session)).user;
    if (user.is_private && !user.friendship_status?.following) {
        throw needsCredential(`@${user.username} is private, send INSTAGRAM_COOKIE of an account that follows it.`);
    }
    return { session, user };
};

const reelsMedia = async (reelIds: string[], isHighlight: boolean, session: Awaited<ReturnType<typeof openProfile>>) => {
    const data = await graphql(
        'PolarisStoriesV3ReelPageStandaloneQuery',
        { reel_ids_arr: reelIds, is_highlight: isHighlight, media_id: null, __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: false },
        session.tokens,
        session.jar
    );
    return data.xdt_api__v1__feed__reels_media.reels_media.map((reel: any) => ({ ...reel, items: reel.items.map((item: any) => ({ ...item, user: reel.user })) }));
};

const userHeader = (user: User) => ({ description: user.biography, icon: user.hd_profile_pic_url_info?.url ?? user.profile_pic_url });

export const getStoriesFeed = async (username: string): Promise<Feed> => {
    const { session, user } = await visibleUser(username);
    const reels = await reelsMedia([user.id], false, session);
    return { title: `${user.full_name} (@${user.username}) - Instagram Stories`, url: `${baseUrl}/stories/${user.username}/`, ...userHeader(user), items: (reels[0]?.items ?? []).map((item: any) => renderItem(item)) };
};

export const getHighlightsFeed = async (username: string): Promise<Feed> => {
    const { session, user } = await visibleUser(username);
    const tray = await graphql('PolarisProfileStoryHighlightsTrayContentQuery', { user_id: user.id, first: 12 }, session.tokens, session.jar);
    const ids: string[] = tray.highlights.edges.slice(0, 20).map((edge: any) => edge.node.id);
    const highlights = ids.length > 0 ? await reelsMedia(ids, true, session) : [];
    return {
        title: `${user.full_name} (@${user.username}) - Instagram Highlights`,
        url: `${baseUrl}/${user.username}`,
        ...userHeader(user),
        items: highlights.flatMap((highlight: any) =>
            highlight.items.map((item: any) => ({
                ...renderItem(item),
                title: highlight.title,
                url: `${baseUrl}/stories/highlights/${String(highlight.id).split(':', 2)[1]}/`,
            }))
        ),
    };
};

export const getTagsFeed = async (rawTag: string): Promise<Feed> => {
    const cookie = requireCookie('hashtags');
    const tag = rawTag.replace(/^#/, '');
    const jar = await cookieJarOf(cookie);
    const page = await loadPage(`${baseUrl}/explore/search/keyword/?q=${encodeURIComponent(`#${tag}`)}`, jar);
    if (page.url.includes('/accounts/login/') || !(await checkLogin(jar))) {
        throw refusedCookie(cookie);
    }
    const response = await request(`${baseUrl}/api/v1/tags/web_info/?${new URLSearchParams({ tag_name: tag })}`, { headers: await apiHeaders(jar) });
    if (response.status === 404) {
        throw notFound(`Instagram hashtag #${tag} not found.`);
    }
    if (!response.ok) {
        throw new HttpError(502, `Instagram answered ${response.status}.`);
    }
    const { data }: any = await response.json();
    const medias: any[] = (data?.top?.sections ?? []).flatMap((section: any) =>
        // either media or clips
        (section.feed_type === 'media' ? section.layout_content.medias : [...section.layout_content.one_by_two_item.clips.items, ...section.layout_content.fill_items]).map((item: any) => item.media)
    );
    return { title: `#${tag} - Instagram`, url: `${baseUrl}/explore/search/keyword/?q=%23${tag}`, icon: data?.profile_pic_url, items: medias.map((media) => renderItem(media)) };
};

export const getUserFeed = async (username: string): Promise<Feed> => {
    const cookie = getEnv('INSTAGRAM_COOKIE');
    const session = await openProfile(username, cookie);
    const { jar, html, tokens } = session;

    let user: User | undefined;
    let nodes: any[];
    if (tokens.dtsg) {
        const profile = await profileQuery(session);
        user = profile.user;
        if (user!.is_private && !user!.friendship_status?.following) {
            throw needsCredential(`@${user!.username} is private, send INSTAGRAM_COOKIE of an account that follows it.`);
        }
        const posts = await graphql(
            'PolarisProfilePostsQuery',
            {
                data: { count: 33, include_reel_media_seen_timestamp: true, include_relationship_info: true, latest_besties_reel_media: true, latest_reel_media: true },
                username,
                __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: false,
                __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false,
                __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
            },
            tokens,
            jar
        );
        nodes = posts.xdt_api__v1__feed__user_timeline_graphql_connection.edges.map((edge: any) => edge.node);
    } else {
        user = guestUser(html);
        if (!user) {
            throw new HttpError(502, 'Instagram page has an unexpected shape.');
        }
        if (user.is_private) {
            throw needsCredential(`@${user.username} is private, send INSTAGRAM_COOKIE of an account that follows it.`);
        }
        const timeline = await graphql('PolarisLoggedOutDesktopWWWProfilePostsTabContentQuery_connection', { first: 33, id: user.id, __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false }, tokens, jar);
        const guestNodes: any[] = timeline.node.polaris_ordered_timeline_connection.edges.map((edge: any) => edge.node).filter((node: any) => node.user.id === user!.id);
        const details = await mapLimit(guestNodes, 3, (node) =>
            node.media_type === 1
                ? Promise.resolve({})
                : tryGet(`instagram:media:${node.pk}`, async () => {
                      const { xig_polaris_media: media } = await graphql('PolarisLoggedOutDesktopWWWPostRootContentQuery', { media_id: node.pk }, tokens, jar);
                      const detail = media.if_not_gated_logged_out ?? {};
                      delete detail.user;
                      return detail;
                  })
        );
        nodes = guestNodes.map((node, index) => {
            const date = node.accessibility_caption?.match(/ on ([A-Z][a-z]+ \d{1,2}, \d{4})\./)?.[1];
            return {
                ...node,
                product_type: 'feed',
                image_versions2: { candidates: [{ url: node.display_uri }] },
                taken_at: date ? Date.parse(`${date} UTC`) / 1000 : undefined,
                ...details[index],
            };
        });
    }

    return {
        title: `${user!.full_name} (@${user!.username}) - Instagram`,
        url: `${baseUrl}/${user!.username}`,
        description: user!.biography,
        icon: user!.hd_profile_pic_url_info?.url ?? user!.profile_pic_url,
        items: nodes.map((node) => renderItem(node)),
    };
};

/** Shortcode of a post from a shortcode, a numeric media id (`<pk>` or `<pk>_<user>`) or a /p/, /reel/, /tv/ URL. */
export const instagramCodeOf = (value: string): string => {
    if (/^\d+(?:_\d+)?$/.test(value)) {
        return idToShortcode(value.split('_')[0]);
    }
    let code: string | undefined;
    try {
        const url = new URL(value);
        if (url.hostname === 'instagram.com' || url.hostname.endsWith('.instagram.com')) {
            code = /\/(?:p|reels?|tv)\/([\w-]+)/.exec(url.pathname)?.[1];
        }
    } catch {
        code = /^[\w-]{5,}$/.test(value) ? value : undefined;
    }
    if (!code) {
        throw badRequest(`"${value}" is not an Instagram post URL, shortcode or media id.`);
    }
    return code;
};

const mediaListOf = (node: any): PostMedia[] =>
    (node.carousel_media ?? [node]).flatMap((media: any): PostMedia[] => {
        const image = media.image_versions2?.candidates?.toSorted((a: any, b: any) => b.width - a.width)[0];
        const clip = media.video_versions?.[0];
        const size = { width: media.original_width ?? image?.width, height: media.original_height ?? image?.height };
        if (clip?.url) {
            return [{ type: 'video', url: clip.url, thumbnail: image?.url, ...size, durationInSeconds: media.video_duration }];
        }
        const url = image?.url ?? media.display_uri;
        return url ? [{ type: 'image', url, ...size }] : [];
    });

/** One post, reel or tv by shortcode, id or URL. Public posts need no cookie, private ones need INSTAGRAM_COOKIE of a follower. */
export const getPostDetail = async (target: string): Promise<PostDetail> => {
    const code = instagramCodeOf(target);
    const mediaId = shortcodeToId(code);
    const cookie = getEnv('INSTAGRAM_COOKIE');
    const jar = await cookieJarOf(cookie);
    const page = await loadPage(`${baseUrl}/p/${code}/`, jar);
    if (page.url.includes('/accounts/login/')) {
        throw refusedCookie(cookie);
    }
    let node: any;
    if (cookie) {
        if (!(await checkLogin(jar))) {
            throw refusedCookie(cookie);
        }
        const response = await request(`${baseUrl}/api/v1/media/${mediaId}/info/`, { headers: await apiHeaders(jar) });
        if (response.status === 404) {
            throw notFound(`Instagram post ${code} not found.`);
        }
        if (!response.ok) {
            throw new HttpError(response.status === 429 ? 429 : 502, `Instagram answered ${response.status} for post ${code}.`);
        }
        node = ((await response.json()) as any).items?.[0];
    } else {
        const { xig_polaris_media: media } = await graphql('PolarisLoggedOutDesktopWWWPostRootContentQuery', { media_id: mediaId }, tokensOf(page.html), jar);
        node = media?.if_not_gated_logged_out;
        if (!node) {
            throw needsCredential(`Instagram post ${code} is not public, send INSTAGRAM_COOKIE of an account that can see it.`);
        }
    }
    if (!node) {
        throw notFound(`Instagram post ${code} not found.`);
    }
    const text: string = node.caption?.text ?? '';
    const user = node.user ?? node.owner ?? {};
    const timestamp = node.taken_at ?? node.caption?.created_at_utc;
    return {
        platform: 'instagram',
        id: String(node.id ?? node.pk ?? mediaId),
        url: `${baseUrl}/${node.product_type === 'clips' ? 'reel' : 'p'}/${code}/`,
        type: node.product_type === 'clips' ? 'reel' : node.carousel_media ? 'carousel' : node.media_type === 2 || node.video_versions ? 'video' : 'photo',
        text,
        html: text ? `<p>${textToHtml(text)}</p>` : undefined,
        createdAt: timestamp ? parseDate(timestamp)?.toISOString() : undefined,
        author: { id: user.pk ?? user.id, username: user.username, name: user.full_name, avatar: user.profile_pic_url, verified: user.is_verified },
        media: mediaListOf(node),
        metrics: { likes: node.like_count, replies: node.comment_count, views: node.play_count ?? node.view_count ?? node.ig_play_count },
        hashtags: [...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]),
        mentions: [...text.matchAll(/@([\w.]+)/g)].map((m) => m[1]),
        raw: node,
    };
};

/** Is INSTAGRAM_COOKIE still a logged-in session? A rotated cookie jar goes back to the caller (X-Gate-Session). */
export const getInstagramSession = async () => {
    const cookie = requireCookie('sessions');
    const jar = await cookieJarOf(cookie);
    const page = await loadPage(`${baseUrl}/`, jar);
    if (page.url.includes('/accounts/login/')) {
        throw refusedCookie(cookie);
    }
    if (page.url.includes('/accounts/suspended/')) {
        throw needsCredential('The Instagram account of the cookie is suspended.');
    }
    if (!(await checkLogin(jar))) {
        throw refusedCookie(cookie);
    }
    const next = (await jar.getCookies(baseUrl)).map((c) => `${c.key}=${c.value}`).join('; ');
    if (next && next !== cookie) {
        recordSession({ INSTAGRAM_COOKIE: next });
    }
    const userId = /(?:^|;\s*)ds_user_id=(\d+)/.exec(next)?.[1];
    return { account: { id: userId } };
};

/** The media object of `code` among the JSON blocks a post page embeds. */
const embeddedMedia = (html: string, code: string): any => {
    let found: any;
    const walk = (value: any) => {
        if (found || !value || typeof value !== 'object') {
            return;
        }
        if (value.code === code && value.taken_at && ('caption' in value || 'image_versions2' in value)) {
            found = value;
            return;
        }
        for (const child of Object.values(value)) {
            walk(child);
        }
    };
    for (const [, json] of html.matchAll(/<script type="application\/json"[^>]*>([^<]*)<\/script>/g)) {
        if (json.includes(code)) {
            try {
                walk(JSON.parse(json));
            } catch {
                // not every block is JSON the page needs
            }
        }
    }
    return found;
};

const mediaToItem = (node: any): Item => {
    try {
        return renderItem(node);
    } catch {
        // a post type renderItem does not know: the caption is what matters
        const caption: string = node.caption?.text ?? '';
        return {
            url: `${baseUrl}/p/${node.code}/`,
            title: caption.split('\n', 1)[0] || `Post by @${node.user?.username}`,
            contentHtml: `<p>${textToHtml(caption)}</p>${img(node.display_uri ?? node.image_versions2?.candidates?.[0]?.url)}`,
            author: node.user?.username,
            published: parseDate(node.caption?.created_at_utc || node.taken_at),
        };
    }
};

/** `og:description` of a post page: `12K likes, 34 comments - user on May 1, 2026: "caption"`. */
const ogPost = /^(?:.*? - )?([\w.]{1,30}) on ([A-Z][a-z]+ \d{1,2}, \d{4}): ["“]([\s\S]*?)["”]\.?$/;

/** The post `code` of an Instagram post page as a feed item: the embedded media, else the `og:` tags. Pure. */
export const instagramPostItem = (html: string, code: string): Item | undefined => {
    const node = embeddedMedia(html, code);
    if (node) {
        return mediaToItem(node);
    }
    const og = openGraph(html);
    const match = og.description ? ogPost.exec(og.description) : null;
    if (match) {
        const [, author, date, caption] = match;
        return {
            url: `${baseUrl}/p/${code}/`,
            title: caption.split('\n', 1)[0] || `Post by @${author}`,
            contentHtml: `<p>${textToHtml(caption)}</p>${img(og.image)}`,
            author,
            published: parseDate(Date.parse(`${date} UTC`)),
            image: og.image,
        };
    }
    return;
};

const isInstagramHost = (host: string) => host === 'www.instagram.com' || host === 'instagram.com';

/** One post or reel by its shortcode, as a feed of one item. */
export const getPostFeed = async (code: string): Promise<Feed> => {
    if (!isShortcode(code)) {
        throw badRequest('Invalid Instagram shortcode.');
    }
    const cookie = getEnv('INSTAGRAM_COOKIE');
    const jar = await cookieJarOf(cookie);
    const { response, url } = await requestWithin(`${baseUrl}/p/${code}/`, isInstagramHost, { headers: { cookie: await jar.getCookieString(baseUrl) } });
    await Promise.all(response.headers.getSetCookie().map((c) => jar.setCookie(c, baseUrl).catch(() => undefined)));
    const path = new URL(url).pathname;
    if (path.startsWith('/accounts/login') || path.startsWith('/challenge')) {
        throw refusedCookie(cookie);
    }
    if (path.startsWith('/accounts/suspended')) {
        throw needsCredential('The Instagram account of the cookie is suspended.');
    }
    if (response.status === 404) {
        throw notFound(`Instagram post ${code} not found.`);
    }
    if (!response.ok) {
        throw new HttpError(502, `Instagram answered ${response.status}.`);
    }
    const html = await response.text();
    let item = instagramPostItem(html, code);
    if (!item) {
        // The page did not embed the post: ask the API the page itself would ask
        const pk = shortcodeToId(code.slice(0, 11));
        if (cookie) {
            const info = await request(`${baseUrl}/api/v1/media/${pk}/info/`, { mode: 'xhr', headers: await apiHeaders(jar) });
            if (info.status === 404 || info.status === 400) {
                throw notFound(`Instagram post ${code} not found, or not visible to the account of INSTAGRAM_COOKIE.`);
            }
            const body: any = await info.json().catch(() => ({}));
            if (body.items?.[0]) {
                item = mediaToItem(body.items[0]);
            } else if (body.require_login || info.status === 401 || info.status === 403) {
                throw refusedCookie(cookie);
            }
        } else {
            const tokens = tokensOf(html);
            // Best effort: the logged-out query the page would run; a refusal here says nothing more than the empty page
            const media = tokens.lsd ? await graphql('PolarisLoggedOutDesktopWWWPostRootContentQuery', { media_id: pk }, tokens, jar).then((data) => data?.xig_polaris_media, () => undefined) : undefined;
            if (media?.if_not_gated_logged_out) {
                item = mediaToItem(media.if_not_gated_logged_out);
            } else if (media) {
                throw refusedCookie(cookie);
            }
        }
    }
    if (!item) {
        throw notFound(cookie ? `Instagram post ${code} not found, or not visible to the account of INSTAGRAM_COOKIE.` : `Instagram post ${code} not found, or private: send INSTAGRAM_COOKIE of an account that may see it.`);
    }
    return { title: item.author ? `@${item.author} on Instagram` : 'Instagram post', url: item.url, items: [item] };
};
