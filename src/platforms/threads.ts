// Ported from RSSHub lib/routes/threads/utils.ts and index.ts (default options)
import { type CheerioAPI, load } from 'cheerio';

import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { type Feed, type Item, numberOf, type SocialMeta } from '../feed';
import { escapeHtml, img, textToHtml, video } from '../html';
import { getText, request } from '../http';
import type { PostDetail, PostMedia } from '../post';
import { avatarUrlOf, compactProfile, followersOf, type Profile } from '../profile';
import { parseDate } from '../time';
import { idToShortcode } from './shortcode';
import { threadsTargetId } from './threads-post';

const profileUrl = (user: string) => `https://www.threads.com/@${user}`;
const threadUrl = (code: string) => `https://www.threads.com/t/${code}`;

type Post = Record<string, any>;

const findAll = (node: unknown, acc: any[] = []): any[] => {
    if (node instanceof Object) {
        if (Array.isArray((node as any).thread_items)) {
            acc.push(...(node as any).thread_items);
        }
        for (const value of Object.values(node)) {
            findAll(value, acc);
        }
    }
    return acc;
};

const findProfile = (node: unknown): Post | undefined => {
    if (!(node instanceof Object)) {
        return;
    }
    if ('biography' in node) {
        return node as Post;
    }
    for (const value of Object.values(node)) {
        const found = findProfile(value);
        if (found) {
            return found;
        }
    }
};

const mediaHtml = (media: Post) => {
    const image = media.image_versions2?.candidates?.[0]?.url as string | undefined;
    const clip = media.video_versions?.[0]?.url as string | undefined;
    return clip ? video(clip, image) : img(image);
};
const hasMedia = (post: Post) => post.image_versions2 || post.carousel_media || post.video_versions;
const postMedia = (post: Post) => (post.carousel_media ?? [post]).map((media: Post) => mediaHtml(media)).join('');

const handlesIn = (text: string) => [...text.matchAll(/@([\w.]+)/g)].map((m) => m[1].replace(/\.+$/, '')).filter(Boolean);

/**
 * Structured facts of a Threads post. A repost has its own id, time and author and only references the original (its text and numbers
 * belong to the original post, so they are not repeated). Follower counts are not in a feed item, so they are left out.
 */
const socialOf = (post: Post): SocialMeta => {
    const info = post.text_post_app_info ?? {};
    const text: string = post.caption?.text ?? '';
    const user = post.user ?? {};
    const reposted = info.share_info?.reposted_post;
    const quoted = info.share_info?.quoted_post;
    const base = {
        platform: 'threads',
        postId: post.pk === undefined && post.id === undefined ? undefined : String(post.pk ?? post.id),
        createdAt: parseDate(post.taken_at)?.toISOString(),
        author: { id: user.pk === undefined ? user.id : String(user.pk), handle: user.username, name: user.full_name, verified: typeof user.is_verified === 'boolean' ? user.is_verified : undefined },
    };
    if (reposted) {
        return { ...base, type: 'repost', refs: { reposted: { id: reposted.pk === undefined ? undefined : String(reposted.pk), handle: reposted.user?.username, createdAt: parseDate(reposted.taken_at)?.toISOString() } } };
    }
    return {
        ...base,
        type: info.reply_to_author || info.is_reply ? 'reply' : quoted ? 'quote' : 'post',
        metrics: { likes: numberOf(post.like_count), replies: numberOf(info.direct_reply_count), reposts: numberOf(info.repost_count), quotes: numberOf(info.quote_count) },
        refs: {
            replyTo: info.reply_to_post_id || info.reply_to_author ? { id: info.reply_to_post_id === undefined ? undefined : String(info.reply_to_post_id), handle: info.reply_to_author?.username } : undefined,
            quoted: quoted ? { id: quoted.pk === undefined ? undefined : String(quoted.pk), handle: quoted.user?.username, createdAt: parseDate(quoted.taken_at)?.toISOString() } : undefined,
        },
        hashtags: [...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]),
        mentions: handlesIn(text),
    };
};

export const toItem = (post: Post): Item => {
    const embedded = post.text_post_app_info?.share_info?.quoted_post ?? post.text_post_app_info?.share_info?.reposted_post;
    const isReply = post.text_post_app_info?.reply_to_author;
    const username = post.user?.username ?? '';
    let title = `@${username}: ${post.caption?.text ?? ''}`;
    let html = `<p><strong>@${escapeHtml(username)}</strong>${embedded ? ' 🔁' : isReply ? ' ↩️' : ''}:</p>`;
    if (post.caption?.text) {
        html += `<p>${textToHtml(post.caption.text)}</p>`;
    }
    if (hasMedia(post)) {
        html += `<p>${postMedia(post)}</p>`;
    }
    if (embedded) {
        title += ` 🔁 @${embedded.user?.username}: "${embedded.caption?.text}"`;
        html += `<blockquote><p>${textToHtml(embedded.caption?.text ?? '')}</p>`;
        if (hasMedia(embedded)) {
            html += `<p>${postMedia(embedded)}</p>`;
        }
        html += `— @${escapeHtml(embedded.user?.username ?? '')} — <a href="${threadUrl(embedded.code)}">${threadUrl(embedded.code)}</a></blockquote>`;
    }
    return { url: threadUrl(post.code), title, contentHtml: html, author: username, published: parseDate(post.taken_at), social: socialOf(post) };
};

const extractThreadItems = ($: CheerioAPI): any[] => {
    let threads: any[] = [];
    $('script[data-sjs]:contains("thread_items")').each((_, script) => {
        threads = findAll(JSON.parse($(script).text()));
        return threads.length === 0;
    });
    return threads;
};

export const getUserFeed = async (rawUser: string, options: { replies?: boolean } = {}): Promise<Feed> => {
    const user = rawUser.startsWith('@') ? rawUser.slice(1) : rawUser;
    const $ = load(await getText(options.replies ? `${profileUrl(user)}/replies` : profileUrl(user)));

    const threads = extractThreadItems($);
    if (!threads.length && !$('script[data-sjs]:contains("mediaData")').text().includes('"mediaData":{"edges":[]')) {
        throw new HttpError(502, 'Threads page has an unexpected shape, the profile may not exist or Threads asked for a login.');
    }

    let profile: Post | undefined;
    $('script[data-sjs]:contains("biography")').each((_, script) => {
        profile = findProfile(JSON.parse($(script).text()));
        return !profile;
    });
    if (!profile && !threads.length) {
        throw notFound(`Threads user ${user} not found.`);
    }

    return {
        title: `${profile?.full_name || user} (@${user}) on Threads`,
        url: profileUrl(user),
        description: profile?.biography,
        icon: profile?.profile_pic_url ?? threads[0]?.post?.user?.profile_pic_url,
        items: threads.filter((item) => item.post?.user?.username === user).map((item) => toItem(item.post)),
    };
};

/** Public profile of a user: the follower count is in the same payload that has the biography. */
export const profileOf = (profile: Post | undefined, user: string): Profile =>
    compactProfile({
        platform: 'threads',
        id: profile?.pk === undefined && profile?.id === undefined ? undefined : String(profile?.pk ?? profile?.id),
        handle: profile?.username ?? user,
        name: profile?.full_name,
        followers: followersOf(profile?.follower_count),
        verified: typeof profile?.is_verified === 'boolean' ? profile.is_verified : undefined,
        avatar_url: avatarUrlOf(profile?.profile_pic_url),
    });

export const getProfile = async (rawUser: string): Promise<Profile> => {
    const user = rawUser.startsWith('@') ? rawUser.slice(1) : rawUser;
    if (!/^[\w.]{1,30}$/.test(user)) {
        throw badRequest('Invalid Threads user.');
    }
    const $ = load(await getText(profileUrl(user)));
    let profile: Post | undefined;
    $('script[data-sjs]:contains("biography")').each((_, script) => {
        profile = findProfile(JSON.parse($(script).text()));
        return !profile;
    });
    if (!profile) {
        throw notFound(`Threads user ${user} not found.`);
    }
    return profileOf(profile, user);
};

/** serpType: tags (default), default or recent */
export const getSearchFeed = async (keyword: string, serpType = 'tags'): Promise<Feed> => {
    if (!['tags', 'default', 'recent'].includes(serpType)) {
        throw badRequest('serpType must be tags, default or recent.');
    }
    const url = `https://www.threads.com/search?q=${encodeURIComponent(keyword)}&serp_type=${serpType}`;
    const $ = load(await getText(url));
    const threads = extractThreadItems($);
    // A search without results still embeds the response with empty edges, only a page without it is a failure
    if (!threads.length && !$('script[data-sjs]:contains("searchResults")').text().includes('"edges":[]')) {
        throw new HttpError(502, 'Threads page has an unexpected shape, Threads may have asked for a login.');
    }
    return { title: `${keyword} - Search on Threads`, url, items: threads.map((item) => toItem(item.post)) };
};

const findNodes = (node: unknown, predicate: (node: any) => boolean, acc: any[] = []): any[] => {
    if (node instanceof Object) {
        if (predicate(node)) {
            acc.push(node);
        }
        for (const value of Object.values(node)) {
            findNodes(value, predicate, acc);
        }
    }
    return acc;
};

const loadPost = async (url: string, code: string) => {
    const $ = load(await getText(url));
    const relay = (predicate: (node: any) => boolean) =>
        $('script[data-sjs]:contains("RelayPrefetchedStreamCache")')
            .toArray()
            .flatMap((script) => findNodes(JSON.parse($(script).text()), predicate));

    const [post] = relay((node) => node.code === code && node.taken_at);
    if (!post) {
        throw notFound(`Threads post ${code} not found.`);
    }
    return { post, relay };
};

/** A post and its replies. */
export const getPostFeed = async (rawUser: string, id: string): Promise<Feed> => {
    const user = rawUser.startsWith('@') ? rawUser.slice(1) : rawUser;
    const url = `${profileUrl(user)}/post/${encodeURIComponent(id)}`;
    const { post, relay } = await loadPost(url, id);
    const replies = relay((node) => node.direct_replies).flatMap((node) => node.direct_replies.edges.flatMap((thread: any) => thread.node.posts.edges.map((edge: any) => edge.node)));
    return {
        title: `@${post.user?.username}: ${post.caption?.text ?? ''}`,
        url,
        icon: post.user?.profile_pic_url,
        items: [post, ...replies].map((p) => toItem(p)),
    };
};

const mediaOf = (post: Post): PostMedia[] =>
    (post.carousel_media ?? (hasMedia(post) ? [post] : [])).flatMap((media: Post): PostMedia[] => {
        const image = (media.image_versions2?.candidates ?? [])[0];
        const clip = media.video_versions?.[0];
        if (clip?.url) {
            return [{ type: 'video', url: clip.url, thumbnail: image?.url, width: media.original_width, height: media.original_height }];
        }
        return image?.url ? [{ type: 'image', url: image.url, width: image.width ?? media.original_width, height: image.height ?? media.original_height }] : [];
    });

const detailOf = (post: Post, includeQuote = true): PostDetail => {
    const info = post.text_post_app_info ?? {};
    const embedded = info.share_info?.quoted_post ?? info.share_info?.reposted_post;
    const text: string = post.caption?.text ?? '';
    return {
        platform: 'threads',
        id: String(post.pk ?? post.id),
        url: `https://www.threads.com/@${post.user?.username}/post/${post.code}`,
        type: info.share_info?.reposted_post ? 'repost' : info.share_info?.quoted_post ? 'quote' : info.is_reply ? 'reply' : post.carousel_media ? 'carousel' : post.video_versions ? 'video' : post.image_versions2 ? 'photo' : 'text',
        text,
        html: toItem(post).contentHtml,
        createdAt: parseDate(post.taken_at)?.toISOString(),
        author: { id: post.user?.pk ?? post.user?.id, username: post.user?.username, name: post.user?.full_name, avatar: post.user?.profile_pic_url, verified: post.user?.is_verified },
        media: mediaOf(post),
        metrics: { likes: post.like_count, replies: info.direct_reply_count, reposts: info.repost_count, quotes: info.quote_count, shares: info.reshare_count },
        hashtags: [...text.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]),
        mentions: [...text.matchAll(/@([\w.]+)/g)].map((m) => m[1]),
        replyTo: info.reply_to_post_id ? { id: String(info.reply_to_post_id), username: info.reply_to_author?.username } : undefined,
        quoted: includeQuote && embedded?.code ? detailOf(embedded, false) : undefined,
        language: post.detected_language,
        raw: post,
    };
};

/** One post by shortcode, numeric id or URL, without the author's username. */
export const getPostDetail = async (target: string): Promise<PostDetail> => {
    const code = idToShortcode(threadsTargetId(target));
    const { post } = await loadPost(`https://www.threads.com/t/${code}`, code);
    return detailOf(post);
};

/** Is THREADS_COOKIE (the sessionid cookie of the Instagram login) still a logged-in session? Feeds stay public, this only checks the account. */
export const getThreadsSession = async () => {
    const cookie = getEnv('THREADS_COOKIE');
    if (!cookie) {
        throw needsCredential('Threads sessions need THREADS_COOKIE.');
    }
    const response = await request('https://www.threads.com/', { headers: { cookie } });
    if (response.status === 401 || response.status === 403 || new URL(response.url || 'https://www.threads.com/').pathname.startsWith('/login')) {
        throw needsCredential('Threads refused THREADS_COOKIE, it is expired or blocked.');
    }
    const html = await response.text();
    if (/"is_logged_in"\s*:\s*false/.test(html)) {
        throw needsCredential('Threads refused THREADS_COOKIE, it is expired or blocked.');
    }
    return { account: { id: /(?:^|;\s*)ds_user_id=(\d+)/.exec(cookie)?.[1] } };
};
