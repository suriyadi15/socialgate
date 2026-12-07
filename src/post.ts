// Bentuk detail satu postingan yang sama untuk semua platform (route `GET /<platform>/{post,tweet,video}/:id`).
export type PostMedia = {
    type: 'image' | 'video' | 'gif' | 'audio';
    url: string;
    thumbnail?: string;
    width?: number;
    height?: number;
    durationInSeconds?: number;
};

export type PostMetrics = {
    likes?: number;
    replies?: number;
    reposts?: number;
    quotes?: number;
    views?: number;
    bookmarks?: number;
    shares?: number;
    saves?: number;
};

export type PostAuthor = { id?: string; username?: string; name?: string; avatar?: string; verified?: boolean };

export type PostDetail = {
    platform: 'twitter' | 'threads' | 'instagram' | 'facebook' | 'tiktok' | 'youtube';
    id: string;
    url: string;
    /** tweet, reply, retweet, photo, video, carousel, reel, ... */
    type?: string;
    text: string;
    /** Sama dengan `content_html` di feed, bila platform punya renderer-nya. */
    html?: string;
    /** ISO 8601. */
    createdAt?: string;
    author: PostAuthor;
    media: PostMedia[];
    metrics: PostMetrics;
    hashtags?: string[];
    mentions?: string[];
    links?: string[];
    replyTo?: { id: string; username?: string };
    quoted?: PostDetail;
    language?: string;
    /** Objek mentah platform, hanya dikirim dengan `?raw=1`. */
    raw?: unknown;
};

const isEmpty = (value: unknown) => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0) || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0 && !(value instanceof Date));

/** Membuang field kosong dan `raw` (route menambahkannya lagi untuk `?raw=1`); `text`, `media`, `metrics` dan `author` selalu ada. */
export const compactPost = (post: PostDetail): PostDetail => {
    const clean = <T extends object>(object: T): T => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== '')) as T;
    const out: any = clean(post);
    out.text = post.text;
    delete out.raw;
    out.author = clean(post.author);
    out.metrics = Object.fromEntries(Object.entries(post.metrics).filter(([, value]) => typeof value === 'number' && Number.isFinite(value)));
    out.media = post.media.map((media) => clean(media));
    for (const key of ['hashtags', 'mentions', 'links'] as const) {
        if (isEmpty(out[key])) {
            delete out[key];
        }
    }
    if (post.quoted) {
        out.quoted = compactPost(post.quoted);
    }
    return out;
};

export const isTrue = (value: string | undefined) => value !== undefined && ['1', 'true'].includes(value);

export const toNumber = (value: unknown): number | undefined => {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};
