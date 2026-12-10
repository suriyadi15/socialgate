// TikTok keyword and hashtag search through the web API the site itself calls. It answers a logged-in session without the
// anti-bot signatures (X-Bogus and the like); this module never makes or fakes one: when TikTok asks for a check (captcha)
// the call fails and says so. Needs TIKTOK_COOKIE of a real session. In practice TikTok answers with a captcha challenge
// (header `bdturing-verify`, empty body) to an automated client after a few calls, also to a real Chrome that carries the same
// cookies, so this route is experimental.
import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item, mentionsOf, numberOf } from '../feed';
import { escapeHtml } from '../html';
import { request } from '../http';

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
