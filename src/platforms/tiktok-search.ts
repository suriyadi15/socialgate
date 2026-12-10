// TikTok keyword and hashtag search, and video comments, through the web API the site itself calls. It answers a logged-in
// session without the anti-bot signatures (X-Bogus and the like); this module never makes or fakes one: when TikTok asks for
// a check (captcha) the call fails and says so. Needs TIKTOK_COOKIE of a real session. In practice TikTok answers with a
// captcha challenge (header `bdturing-verify`, empty body) to an automated client after a few calls, also to a real Chrome
// that carries the same cookies, so these routes are experimental.
import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item, mentionsOf, numberOf } from '../feed';
import { escapeHtml } from '../html';
import { request } from '../http';
import { tiktokVideoIdOf } from './tiktok';

const baseUrl = 'https://www.tiktok.com';
const pageCount = 2;

const params = (extra: Record<string, string>) =>
    new URLSearchParams({
        aid: '1988',
        app_language: 'id',
        app_name: 'tiktok_web',
        browser_language: 'id-ID',
        browser_name: 'Mozilla',
        browser_platform: 'Linux x86_64',
        channel: 'tiktok_web',
        device_platform: 'web_pc',
        region: 'ID',
        ...extra,
    });

const requireCookie = () => {
    const cookie = getEnv('TIKTOK_COOKIE');
    if (!cookie) {
        throw needsCredential('TikTok search needs TIKTOK_COOKIE of a logged-in account.');
    }
    return cookie;
};

/** Calls one web API path and checks the answer: a refused session, a verification request and API errors are told apart. */
const callApi = async (path: string, query: URLSearchParams): Promise<any> => {
    const cookie = requireCookie();
    const response = await request(`${baseUrl}${path}?${query}`, { headers: { cookie, accept: 'application/json', referer: `${baseUrl}/` }, mode: 'xhr', timeout: 25, retries: 0 });
    if (response.status === 401 || response.status === 403) {
        throw needsCredential('TikTok refused TIKTOK_COOKIE, it is expired or blocked.');
    }
    if (response.status === 429) {
        throw new HttpError(429, 'TikTok is rate limiting this session.');
    }
    // A verification challenge (captcha) answers 200 with an empty body and the challenge in a header
    if (response.headers.get('bdturing-verify') || response.headers.get('x-vc-bdturing-parameters')) {
        throw needsCredential('TikTok asked this session for a verification (captcha). Pass it by opening TikTok in a browser with this account; this service never solves or bypasses it.');
    }
    const body: any = await response.json().catch(() => undefined);
    if (!response.ok || body === undefined || body === null || typeof body !== 'object') {
        // An empty answer without a verification header: rate limiting or a client TikTok does not trust right now
        throw new HttpError(response.status === 200 ? 429 : 502, `TikTok answered ${response.status} without usable JSON${response.status === 200 ? ' (empty answer, retry later)' : ''}.`);
    }
    if (body.verify_event || body.verifyEvent || /verify|captcha/i.test(String(body.status_msg ?? body.statusMsg ?? ''))) {
        throw needsCredential('TikTok asked this session for a verification (captcha); open TikTok with the account and pass it, nothing is bypassed here.');
    }
    const code = body.status_code ?? body.statusCode ?? 0;
    if (code !== 0) {
        throw new HttpError(502, `TikTok API error ${code}${body.status_msg || body.statusMsg ? `: ${body.status_msg ?? body.statusMsg}` : ''}.`);
    }
    return body;
};

const countOf = (value: unknown): number | undefined => {
    const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : numberOf(value);
    return n !== undefined && n >= 0 ? n : undefined;
};

/** A video of a search or hashtag answer as an item. Counts are the ones TikTok gives; a missing count stays out, never 0. */
export const searchItemToItem = (video: any): Item | undefined => {
    const id = typeof video?.id === 'string' && /^\d{15,25}$/.test(video.id) ? video.id : undefined;
    const handle = typeof video?.author?.uniqueId === 'string' ? video.author.uniqueId : undefined;
    if (!id || !handle) {
        return;
    }
    const text: string = typeof video.desc === 'string' ? video.desc : '';
    const created = typeof video.createTime === 'number' ? new Date(video.createTime * 1000) : new Date(Number(BigInt(id) >> 32n) * 1000);
    const stats = video.stats ?? video.statsV2 ?? {};
    const cover: string | undefined = video.video?.cover ?? video.video?.originCover;
    const tags = [...new Set([...hashtagsOf(text), ...(video.textExtra ?? []).map((t: any) => (typeof t?.hashtagName === 'string' ? t.hashtagName.toLowerCase() : '')).filter(Boolean)])];
    return {
        url: `${baseUrl}/@${handle}/video/${id}`,
        title: text.split('\n')[0].slice(0, 120) || `TikTok ${id}`,
        contentHtml: `${cover ? `<img src="${escapeHtml(cover)}" alt="">` : ''}<p>${escapeHtml(text)}</p>`,
        author: video.author?.nickname ?? handle,
        published: created,
        image: cover,
        social: {
            platform: 'tiktok',
            postId: id,
            type: 'post',
            createdAt: created.toISOString(),
            author: {
                id: video.author?.id === undefined ? undefined : String(video.author.id),
                handle,
                name: video.author?.nickname || undefined,
                followers: countOf(video.authorStats?.followerCount ?? video.authorStatsV2?.followerCount),
                verified: typeof video.author?.verified === 'boolean' ? video.author.verified : undefined,
            },
            metrics: { likes: countOf(stats.diggCount), replies: countOf(stats.commentCount), reposts: countOf(stats.shareCount), views: countOf(stats.playCount) },
            hashtags: tags,
            mentions: mentionsOf(text),
        },
    };
};

const itemsOf = (videos: unknown[]): Item[] => {
    const seen = new Set<string>();
    return videos.flatMap((video) => {
        const item = searchItemToItem(video);
        if (!item || seen.has(item.social!.postId!)) {
            return [];
        }
        seen.add(item.social!.postId!);
        return [item];
    });
};

/** Videos matching a keyword, newest-relevant first as TikTok orders them (about 12 per page, two pages per call). */
export const getSearchFeed = async (keyword: string): Promise<Feed> => {
    const text = keyword.trim();
    if (!text || text.length > 100 || /[\r\n]/.test(text)) {
        throw badRequest('Invalid TikTok keyword: 1-100 characters on one line.');
    }
    const videos: unknown[] = [];
    let offset = 0;
    let searchId: string | undefined;
    for (let page = 0; page < pageCount; page++) {
        // The next page only answers with the id of the search the first page started
        // eslint-disable-next-line no-await-in-loop
        const body = await callApi('/api/search/item/full/', params({ keyword: text, offset: String(offset), from_page: 'search', ...(searchId ? { search_id: searchId } : {}) }));
        videos.push(...(body.item_list ?? []));
        searchId ??= typeof body.extra?.logid === 'string' ? body.extra.logid : undefined;
        if (!body.has_more || typeof body.cursor !== 'number' || !searchId) {
            break;
        }
        offset = body.cursor;
    }
    return { title: `${text} - TikTok search`, url: `${baseUrl}/search/video?q=${encodeURIComponent(text)}`, items: itemsOf(videos) };
};

/** Latest videos of a hashtag (30 per call). `name` is one word, with or without `#`. */
export const getTagFeed = async (rawName: string): Promise<Feed> => {
    const name = rawName.replace(/^#/, '').trim();
    if (!/^[\p{L}\p{N}_]{1,100}$/u.test(name)) {
        throw badRequest('Invalid TikTok hashtag: one word of letters, digits and _.');
    }
    const detail = await callApi('/api/challenge/detail/', params({ challengeName: name }));
    const id = detail.challengeInfo?.challenge?.id;
    if (!id || !/^\d+$/.test(String(id))) {
        throw notFound(`TikTok hashtag #${name} not found.`);
    }
    const body = await callApi('/api/challenge/item_list/', params({ challengeID: String(id), count: '30', cursor: '0', from_page: 'hashtag' }));
    return { title: `#${name} - TikTok`, url: `${baseUrl}/tag/${encodeURIComponent(name)}`, items: itemsOf(body.itemList ?? []) };
};

/** A top-level comment as a reply to its video. Counts are the ones TikTok gives; a missing count stays out, never 0. */
const commentToItem = (comment: any, videoId: string): Item | undefined => {
    const id = typeof comment?.cid === 'string' && /^\d{1,25}$/.test(comment.cid) ? comment.cid : undefined;
    const text: string = typeof comment?.text === 'string' ? comment.text : '';
    if (!id || !text) {
        return;
    }
    const handle = typeof comment?.user?.unique_id === 'string' ? comment.user.unique_id : undefined;
    const created = typeof comment?.create_time === 'number' ? new Date(comment.create_time * 1000) : undefined;
    // The fragment makes each comment a distinct item; TikTok has no public permalink for one comment
    return {
        url: `${baseUrl}/@${handle ?? '_'}/video/${videoId}#comment-${id}`,
        title: text.split('\n')[0].slice(0, 120) || `Komentar ${id}`,
        contentHtml: `<p>${escapeHtml(text)}</p>`,
        author: comment.user?.nickname ?? handle ?? id,
        published: created,
        social: {
            platform: 'tiktok',
            postId: id,
            type: 'reply',
            createdAt: created?.toISOString(),
            author: {
                id: comment.user?.uid === undefined ? undefined : String(comment.user.uid),
                handle,
                name: comment.user?.nickname || undefined,
                verified: typeof comment.user?.verified === 'boolean' ? comment.user.verified : undefined,
            },
            metrics: { likes: countOf(comment.digg_count), replies: countOf(comment.reply_comment_total) },
            refs: { replyTo: { id: videoId } },
            hashtags: hashtagsOf(text),
            mentions: mentionsOf(text),
        },
    };
};

/** Top-level comments of one video (the first page, about 30). `rawId` is a video id or a tiktok.com URL. Experimental: TikTok
 * challenges an automated client with a captcha after a few calls, and a challenge is reported, never solved. */
export const getCommentsFeed = async (rawId: string): Promise<Feed> => {
    const videoId = tiktokVideoIdOf(rawId);
    const body = await callApi('/api/comment/list/', params({ aweme_id: videoId, cursor: '0', count: '30' }));
    const seen = new Set<string>();
    const items = (Array.isArray(body.comments) ? body.comments : []).flatMap((comment: any) => {
        const item = commentToItem(comment, videoId);
        if (!item || seen.has(item.social!.postId!)) {
            return [];
        }
        seen.add(item.social!.postId!);
        return [item];
    });
    return { title: `Komentar video ${videoId} - TikTok`, url: `${baseUrl}/@_/video/${videoId}`, items };
};
