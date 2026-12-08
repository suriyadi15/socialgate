// Links to one Facebook post: which hosts and paths are accepted, and the canonical URL to fetch.
// Pure, no I/O. Only hosts of the platform are accepted, so `/facebook/post/:id` never fetches an arbitrary URL.
import { badRequest } from '../errors';

const facebookHosts = new Set(['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com', 'mobile.facebook.com', 'mbasic.facebook.com', 'touch.facebook.com', 'fb.com', 'www.fb.com', 'fb.watch', 'www.fb.watch']);

/** Hosts a Facebook post fetch (or one of its redirects) may reach. */
export const isFacebookHost = (host: string) => facebookHosts.has(host.toLowerCase());

const parse = (raw: string, platform: string): URL => {
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        throw badRequest(`The link must be the link of a ${platform} post.`);
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) {
        throw badRequest(`The link must be an http(s) link of a ${platform} post, without credentials or port.`);
    }
    return url;
};

const segment = /^[\w.%-]{1,100}$/;
const numeric = /^\d{1,25}$/;
const pfbid = /^(pfbid[0-9A-Za-z]{10,80}|\d{1,25})$/;

/**
 * The canonical `https://www.facebook.com/...` link of a post, reel, video or photo (or a `fb.watch` / `/share/` short link,
 * which Facebook redirects to one). 400 for another host or a link that is not a single post.
 */
export const facebookPostUrl = (raw: string): string => {
    const url = parse(raw, 'Facebook');
    const host = url.hostname.toLowerCase();
    if (!isFacebookHost(host)) {
        throw badRequest(`The link must be a facebook.com or fb.watch link, not ${host}.`);
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const q = url.searchParams;
    const www = (path: string, query: Record<string, string> = {}) => {
        const search = new URLSearchParams(query).toString();
        return `https://www.facebook.com${path}${search ? `?${search}` : ''}`;
    };
    if (host.endsWith('fb.watch')) {
        if (parts.length === 1 && /^[\w-]{4,40}$/.test(parts[0])) {
            return `https://fb.watch/${parts[0]}/`;
        }
        throw badRequest('The link is not a fb.watch video link.');
    }
    const [first, second, third, fourth] = parts;
    const lower = first?.toLowerCase();
    // permalink.php / story.php ?story_fbid=&id=
    if ((lower === 'permalink.php' || lower === 'story.php') && parts.length === 1) {
        const story = q.get('story_fbid') ?? '';
        const owner = q.get('id') ?? '';
        if (pfbid.test(story) && numeric.test(owner)) {
            return www(`/${lower}`, { story_fbid: story, id: owner });
        }
    }
    // watch?v= and watch/?v=
    if (lower === 'watch' && parts.length === 1 && numeric.test(q.get('v') ?? '')) {
        return www('/watch/', { v: q.get('v')! });
    }
    // photo.php?fbid= and photo/?fbid=
    if ((lower === 'photo.php' || lower === 'photo') && parts.length === 1 && numeric.test(q.get('fbid') ?? '')) {
        return www('/photo/', { fbid: q.get('fbid')! });
    }
    // reel/<id>
    if (lower === 'reel' && parts.length === 2 && numeric.test(second)) {
        return www(`/reel/${second}/`);
    }
    // share/p|r|v/<token>: Facebook redirects to the post
    if (lower === 'share' && parts.length >= 2 && parts.length <= 3) {
        const [kind, token] = parts.length === 3 ? [second, third] : ['', second];
        if ((kind === '' || /^[prv]$/.test(kind)) && /^[\w-]{4,40}$/.test(token)) {
            return www(`/share/${kind ? `${kind}/` : ''}${token}/`);
        }
    }
    // groups/<group>/posts|permalink/<id>
    if (lower === 'groups' && parts.length === 4 && segment.test(second) && (third === 'posts' || third === 'permalink') && pfbid.test(fourth)) {
        return www(`/groups/${second}/${third}/${fourth}/`);
    }
    // <page>/posts|videos/<id>, <page>/videos/<slug>/<id>, <page>/photos/<album>/<id>
    if (first && segment.test(first) && !['login', 'login.php', 'checkpoint', 'dialog', 'plugins', 'ajax', 'api', 'sharer', 'sharer.php'].includes(lower!)) {
        if ((second === 'posts' || second === 'videos') && parts.length === 3 && pfbid.test(third)) {
            return www(`/${first}/${second}/${third}/`);
        }
        if ((second === 'posts' || second === 'videos' || second === 'photos') && parts.length === 4 && segment.test(third) && numeric.test(fourth)) {
            return www(`/${first}/${second}/${third}/${fourth}/`);
        }
    }
    throw badRequest('The link is not a link to a single Facebook post (posts, permalink.php, story.php, watch, reel, videos, photos, groups, share, fb.watch).');
};
