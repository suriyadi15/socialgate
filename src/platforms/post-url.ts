// Links to one Facebook or Instagram post: which hosts and paths are accepted, and the canonical URL to fetch.
// Pure, no I/O. Only hosts of the platform are accepted, so `/facebook/read?url=` never fetches an arbitrary URL.
import { badRequest } from '../errors';

const facebookHosts = new Set(['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com', 'mobile.facebook.com', 'mbasic.facebook.com', 'touch.facebook.com', 'fb.com', 'www.fb.com', 'fb.watch', 'www.fb.watch']);
const instagramHosts = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);

/** Hosts a Facebook post fetch (or one of its redirects) may reach. */
export const isFacebookHost = (host: string) => facebookHosts.has(host.toLowerCase());

const parse = (raw: string, platform: string): URL => {
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        throw badRequest(`"url" must be the link of a ${platform} post.`);
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port) {
        throw badRequest(`"url" must be an http(s) link of a ${platform} post, without credentials or port.`);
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
        throw badRequest(`"url" must be a facebook.com or fb.watch link, not ${host}.`);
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
        throw badRequest('"url" is not a fb.watch video link.');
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
    throw badRequest('"url" is not a link to a single Facebook post (posts, permalink.php, story.php, watch, reel, videos, photos, groups, share, fb.watch).');
};

/** The shortcode of an Instagram post or reel link (`/p/<code>`, `/reel/<code>`, `/reels/<code>`, `/tv/<code>`, also after a `/<user>/`). */
export const instagramShortcode = (raw: string): string => {
    const url = parse(raw, 'Instagram');
    const host = url.hostname.toLowerCase();
    if (!instagramHosts.has(host)) {
        throw badRequest(`"url" must be an instagram.com link, not ${host}.`);
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const at = parts.length === 3 ? 1 : 0;
    if ((parts.length === 2 || parts.length === 3) && ['p', 'reel', 'reels', 'tv'].includes(parts[at]) && isShortcode(parts[at + 1])) {
        return parts[at + 1];
    }
    throw badRequest('"url" is not a link to a single Instagram post (/p/<code>, /reel/<code>).');
};

export const isShortcode = (code: string | undefined): code is string => /^[\w-]{5,64}$/.test(code ?? '');

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (text: string) =>
    text.replaceAll(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
        if (code[0] === '#') {
            const point = code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
            return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
        }
        return entities[code.toLowerCase()] ?? whole;
    });

/** `og:*` meta tags of a page (decoded), the fallback when a page carries no embedded post data. */
export const openGraph = (html: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
        const name = /\bproperty="og:([\w:]+)"/i.exec(tag)?.[1];
        const content = /\bcontent="([^"]*)"/i.exec(tag)?.[1];
        if (name && content !== undefined && out[name] === undefined) {
            out[name] = decodeEntities(content);
        }
    }
    return out;
};
