// YouTube Data API v3 (official, key + daily quota). The key is brought by the request (`YOUTUBE_API_KEY` in X-Gate-Config),
// so the caller can rotate several keys. Without a key the scraping routes keep working as before.
import { HttpError, needsCredential, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item } from '../feed';
import { img, textToHtml } from '../html';
import { getEnv } from '../context';
import { proxiedFetch } from '../http';
import type { PostDetail } from '../post';
import { compactProfile, followersOf, type Profile } from '../profile';

const base = 'https://www.googleapis.com/youtube/v3';

export const apiKey = (): string | undefined => getEnv('YOUTUBE_API_KEY');

export const requireApiKey = (): string => {
    const key = apiKey();
    if (!key) {
        throw needsCredential('This YouTube route needs YOUTUBE_API_KEY (X-Gate-Config).');
    }
    return key;
};

type ApiError = { error?: { code?: number; message?: string; errors?: Array<{ reason?: string }> } };

/** Quota and rate limits are 429 (the caller switches key), a bad key is 503 (like a rejected credential). */
export const apiError = (status: number, body: ApiError | undefined): HttpError => {
    const reason = body?.error?.errors?.[0]?.reason ?? '';
    const message = body?.error?.message ?? `HTTP ${status}`;
    if (['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'].includes(reason)) {
        return new HttpError(429, `YouTube API quota_exceeded: ${reason}.`);
    }
    if (['keyInvalid', 'keyExpired', 'accessNotConfigured', 'ipRefererBlocked', 'forbidden'].includes(reason) || status === 401) {
        return needsCredential(`YouTube API key rejected: ${reason || message}.`);
    }
    if (status === 404 || reason === 'videoNotFound' || reason === 'channelNotFound') {
        return notFound(`YouTube API: ${message}`);
    }
    return new HttpError(502, `YouTube API failed${reason ? ` (${reason})` : ''}: ${message}`);
};

const call = async <T>(path: string, params: Record<string, string | undefined>): Promise<T> => {
    const url = new URL(`${base}/${path}`);
    for (const [name, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
            url.searchParams.set(name, value);
        }
    }
    url.searchParams.set('key', requireApiKey());
    let response: Response;
    try {
        response = await proxiedFetch(url.toString(), { headers: { accept: 'application/json' } });
    } catch (error) {
        // The URL carries the key: keep it out of the message.
        throw new HttpError(502, `YouTube API unreachable: ${(error as Error).message.replaceAll(url.searchParams.get('key') ?? '', '[key]')}`);
    }
    const body = (await response.json().catch(() => undefined)) as (T & ApiError) | undefined;
    if (!response.ok || body === undefined) {
        throw apiError(response.status, body);
    }
    return body;
};

export type ApiVideo = {
    id: string;
    snippet?: { publishedAt?: string; title?: string; description?: string; channelId?: string; channelTitle?: string; tags?: string[]; thumbnails?: Record<string, { url?: string }> };
    statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
    contentDetails?: { duration?: string };
};

const count = (value: string | undefined): number | undefined => {
    if (value === undefined || !/^\d+$/.test(value)) {
        return undefined;
    }
    return Number(value);
};

/** Counts the API does not give (likes hidden, comments disabled) stay out: never a guess. */
export const metricsOf = (video: ApiVideo) => ({ views: count(video.statistics?.viewCount), likes: count(video.statistics?.likeCount), replies: count(video.statistics?.commentCount) });

const thumbnailOf = (video: ApiVideo) => {
    const t = video.snippet?.thumbnails;
    return t?.maxres?.url ?? t?.high?.url ?? t?.medium?.url ?? t?.default?.url ?? `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
};

/** A video with its exact publish time and counts. */
export const videoItem = (video: ApiVideo): Item => {
    const url = `https://www.youtube.com/watch?v=${video.id}`;
    const title = video.snippet?.title || `YouTube Video ${video.id}`;
    const published = video.snippet?.publishedAt ? new Date(video.snippet.publishedAt) : undefined;
    const valid = published && !Number.isNaN(published.getTime()) ? published : undefined;
    const description = video.snippet?.description ?? '';
    return {
        url,
        title,
        contentHtml: `<a href="${url}">${img(thumbnailOf(video))}</a><p>${textToHtml(description)}</p>`,
        author: video.snippet?.channelTitle,
        image: thumbnailOf(video),
        published: valid,
        attachments: [{ url: `https://www.youtube.com/embed/${video.id}`, mimeType: 'text/html' }],
        social: {
            platform: 'youtube',
            postId: video.id,
            type: 'post',
            createdAt: valid?.toISOString(),
            author: { id: video.snippet?.channelId, name: video.snippet?.channelTitle },
            metrics: metricsOf(video),
            hashtags: [...new Set([...hashtagsOf(`${title} ${description}`), ...(video.snippet?.tags ?? []).filter((t) => /^[\p{L}\p{N}_]+$/u.test(t)).map((t) => t.toLowerCase())])].slice(0, 30),
        },
    };
};

/** `videos.list` for up to 50 ids (1 quota unit); ids the API does not return (private, deleted) are missing from the map. */
export const getVideos = async (ids: string[]): Promise<Map<string, ApiVideo>> => {
    const out = new Map<string, ApiVideo>();
    for (let i = 0; i < ids.length; i += 50) {
        const body = await call<{ items?: ApiVideo[] }>('videos', { part: 'snippet,statistics', id: ids.slice(i, i + 50).join(',') });
        for (const video of body.items ?? []) {
            out.set(video.id, video);
        }
    }
    return out;
};

/** Gives scraped items their exact publish time and counts when a key is present; items the API does not know are kept as they were. */
export const enrichItems = async (items: Item[]): Promise<Item[]> => {
    if (!apiKey() || items.length === 0) {
        return items;
    }
    const known = await getVideos(items.map((item) => item.social?.postId).filter((id): id is string => Boolean(id)));
    return items.map((item) => {
        const video = item.social?.postId ? known.get(item.social.postId) : undefined;
        if (!video || !item.social) {
            return item;
        }
        const exact = videoItem(video);
        return { ...item, published: exact.published ?? item.published, social: { ...item.social, createdAt: exact.social?.createdAt, metrics: { ...item.social.metrics, ...exact.social?.metrics }, hashtags: exact.social?.hashtags ?? item.social.hashtags } };
    });
};

/** Keyword search, newest first (100 quota units per call: the daily 10,000 allows about 100 searches per key). */
export const getSearchFeed = async (keyword: string, query: Record<string, string> = {}): Promise<Feed> => {
    const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 50);
    const found = await call<{ items?: Array<{ id?: { videoId?: string } }> }>('search', {
        part: 'id',
        type: 'video',
        order: 'date',
        q: keyword,
        maxResults: String(limit),
        regionCode: query.region?.toUpperCase(),
        relevanceLanguage: query.lang?.toLowerCase(),
        publishedAfter: query.after,
    });
    const ids = (found.items ?? []).map((item) => item.id?.videoId).filter((id): id is string => Boolean(id));
    const videos = await getVideos(ids);
    return {
        title: `${keyword} - YouTube search`,
        url: `https://www.youtube.com/results?search_query=${encodeURIComponent(keyword)}`,
        items: ids.flatMap((id) => (videos.has(id) ? [videoItem(videos.get(id)!)] : [])),
    };
};

type ApiComment = {
    id?: string;
    snippet?: {
        videoId?: string;
        topLevelComment?: { id?: string; snippet?: { authorDisplayName?: string; authorChannelId?: { value?: string }; textOriginal?: string; textDisplay?: string; likeCount?: number; publishedAt?: string } };
        totalReplyCount?: number;
    };
};

/** A top-level comment as a reply to its video. */
export const commentItem = (thread: ApiComment, videoId: string): Item | undefined => {
    const comment = thread.snippet?.topLevelComment;
    const s = comment?.snippet;
    const id = comment?.id ?? thread.id;
    if (!id || !s) {
        return undefined;
    }
    const text = s.textOriginal ?? s.textDisplay ?? '';
    const published = s.publishedAt ? new Date(s.publishedAt) : undefined;
    const valid = published && !Number.isNaN(published.getTime()) ? published : undefined;
    const url = `https://www.youtube.com/watch?v=${videoId}&lc=${id}`;
    return {
        url,
        title: text.slice(0, 80) || `Comment ${id}`,
        contentHtml: `<p>${textToHtml(text)}</p>`,
        author: s.authorDisplayName,
        published: valid,
        social: {
            platform: 'youtube',
            postId: id,
            type: 'reply',
            createdAt: valid?.toISOString(),
            author: { id: s.authorChannelId?.value, name: s.authorDisplayName },
            metrics: { likes: typeof s.likeCount === 'number' ? s.likeCount : undefined, replies: typeof thread.snippet?.totalReplyCount === 'number' ? thread.snippet.totalReplyCount : undefined },
            refs: { replyTo: { id: videoId } },
            hashtags: hashtagsOf(text),
        },
    };
};

/** Newest top-level comments of a video (1 quota unit). A video with comments disabled gives an empty feed, not an error. */
export const getCommentsFeed = async (videoId: string, query: Record<string, string> = {}): Promise<Feed> => {
    if (!/^[\w-]{11}$/.test(videoId)) {
        throw new HttpError(400, `"${videoId}" is not a YouTube video id.`);
    }
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
    let items: ApiComment[] = [];
    try {
        const body = await call<{ items?: ApiComment[] }>('commentThreads', { part: 'snippet', videoId, order: 'time', maxResults: String(limit), textFormat: 'plainText' });
        items = body.items ?? [];
    } catch (error) {
        if (!(error instanceof HttpError && error.status === 502 && /commentsDisabled/.test(error.message))) {
            throw error;
        }
    }
    return {
        title: `Comments of ${videoId} - YouTube`,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        items: items.flatMap((thread) => commentItem(thread, videoId) ?? []),
    };
};

/** One video through the API: exact publish time, views, likes and comment count. */
export const getVideoDetailApi = async (id: string): Promise<PostDetail> => {
    const video = (await getVideos([id])).get(id);
    if (!video) {
        throw notFound(`YouTube video ${id} not found.`);
    }
    const description = video.snippet?.description ?? '';
    return {
        platform: 'youtube' as const,
        id,
        url: `https://www.youtube.com/watch?v=${id}`,
        type: 'video',
        text: description,
        html: `<p>${textToHtml(description)}</p>`,
        createdAt: video.snippet?.publishedAt ? new Date(video.snippet.publishedAt).toISOString() : undefined,
        author: { id: video.snippet?.channelId, name: video.snippet?.channelTitle },
        media: [],
        metrics: metricsOf(video),
        hashtags: video.snippet?.tags,
        raw: video,
    };
};


type ApiChannel = { id?: string; snippet?: { title?: string; customUrl?: string }; statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean } };

/** Subscribers are rounded by the API above three digits ("1.23M" becomes 1230000), so the count is approximate for big channels; a hidden count is left out. */
export const channelProfile = (channel: ApiChannel): Profile =>
    compactProfile({
        platform: 'youtube',
        id: channel.id,
        handle: channel.snippet?.customUrl?.replace(/^@/, '').toLowerCase(),
        name: channel.snippet?.title,
        followers: channel.statistics?.hiddenSubscriberCount ? undefined : followersOf(count(channel.statistics?.subscriberCount)),
    });

/** Channel of a handle (`@name`) or channel id (1 quota unit). */
export const getChannelProfile = async (handleOrId: string): Promise<Profile> => {
    const isId = /^UC[\w-]{22}$/.test(handleOrId);
    const handle = handleOrId.replace(/^@/, '');
    if (!isId && !/^[\w.-]{3,30}$/.test(handle)) {
        throw new HttpError(400, 'Invalid YouTube handle or channel id.');
    }
    const body = await call<{ items?: ApiChannel[] }>('channels', { part: 'snippet,statistics', ...(isId ? { id: handleOrId } : { forHandle: `@${handle}` }) });
    const channel = body.items?.[0];
    if (!channel) {
        throw notFound(`YouTube channel ${handleOrId} not found.`);
    }
    return channelProfile(channel);
};
