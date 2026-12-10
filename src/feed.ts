/** A counter from a platform payload: only a real, finite number counts (a string or NaN is "not given", never 0). */
export const numberOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** Hashtags of a text, without the `#`, in order of appearance, once each (case-insensitive). */
export const hashtagsOf = (text: string | undefined): string[] => uniqueOf(text, /(?<![\p{L}\p{N}_&/])#([\p{L}\p{N}_]+)/gu);

/** `@handle` mentions of a text, without the `@`, once each (case-insensitive). */
export const mentionsOf = (text: string | undefined): string[] => uniqueOf(text, /(?<![\p{L}\p{N}_.])@([\p{L}\p{N}_][\p{L}\p{N}_.]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu);

const uniqueOf = (text: string | undefined, pattern: RegExp): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const match of (text ?? '').matchAll(pattern)) {
        const key = match[1].toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            out.push(match[1]);
        }
    }
    return out;
};

/** Reference to another post (the one replied to, quoted or reposted). */
export type SocialRef = { id?: string; handle?: string; /** When the referenced post was made (ISO), only when the payload carries it: the original's time for a repost or quote. */ createdAt?: string };

/**
 * Structured facts about a social post, emitted as the `_socialgate` JSON Feed extension so consumers do not have to scrape them from the HTML.
 * Every field is optional: a platform fills what it really has, never a guess.
 */
export type SocialMeta = {
    platform: string;
    postId?: string;
    /** `repost` carries no text of its own: `refs.reposted` points to the original. */
    type?: 'post' | 'reply' | 'quote' | 'repost';
    /** When this very post was made (for a repost: when it was reposted, not the original's time). */
    createdAt?: string;
    author?: { id?: string; handle?: string; name?: string; followers?: number; verified?: boolean; createdAt?: string };
    metrics?: { likes?: number; replies?: number; reposts?: number; quotes?: number; views?: number };
    refs?: { replyTo?: SocialRef; quoted?: SocialRef; reposted?: SocialRef };
    hashtags?: string[];
    mentions?: string[];
};

export type Item = {
    /** Unique link of the item, used as id. */
    url: string;
    title: string;
    contentHtml: string;
    /** Date or ISO string. */
    published?: Date;
    author?: string;
    tags?: string[];
    image?: string;
    attachments?: Array<{ url: string; mimeType: string; durationInSeconds?: number }>;
    social?: SocialMeta;
};

export type Feed = {
    title: string;
    url: string;
    description?: string;
    icon?: string;
    items: Item[];
};

const compact = <T extends object>(object: T): T => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0))) as T;

/** Drops undefined, empty arrays and empty objects, at every depth. */
const deepCompact = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        const items = value.map(deepCompact).filter((v) => v !== undefined);
        return items.length ? items : undefined;
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value).flatMap(([k, v]) => {
            const c = deepCompact(v);
            return c === undefined ? [] : [[k, c] as const];
        });
        return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return value === null ? undefined : value;
};

const refOf = (ref: SocialRef | undefined) => ref && { id: ref.id, handle: ref.handle, created_at: ref.createdAt };

/** `_socialgate` extension, snake_case like the rest of JSON Feed. */
const socialOf = (m: SocialMeta) =>
    deepCompact({
        platform: m.platform,
        post_id: m.postId,
        type: m.type,
        created_at: m.createdAt,
        author: m.author && { id: m.author.id, handle: m.author.handle, name: m.author.name, followers: m.author.followers, verified: m.author.verified, created_at: m.author.createdAt },
        metrics: m.metrics,
        refs: m.refs && { reply_to: refOf(m.refs.replyTo), quoted: refOf(m.refs.quoted), reposted: refOf(m.refs.reposted) },
        hashtags: m.hashtags,
        mentions: m.mentions,
    });

/** JSON Feed 1.1, https://jsonfeed.org/version/1.1 */
export const toJsonFeed = (feed: Feed, limit?: number) => ({
    ...compact({
        version: 'https://jsonfeed.org/version/1.1',
        title: feed.title,
        home_page_url: feed.url,
        description: feed.description,
        icon: feed.icon,
    }),
    // `items` is required by JSON Feed: an empty timeline is `[]`, not a missing key (compact would drop it)
    items: (limit ? feed.items.slice(0, limit) : feed.items).map((item) =>
            compact({
                id: item.url,
                url: item.url,
                title: item.title,
                content_html: item.contentHtml,
                date_published: item.published?.toISOString(),
                authors: item.author ? [{ name: item.author }] : undefined,
                tags: item.tags,
                _socialgate: item.social ? socialOf(item.social) : undefined,
                image: item.image,
                attachments: item.attachments?.map((a) =>
                    compact({
                        url: a.url,
                        mime_type: a.mimeType,
                        duration_in_seconds: a.durationInSeconds,
                    })
                ),
            })
    ),
});
