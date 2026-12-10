// Mastodon (and compatible servers) through the public API of an instance: no account, no key. The instance is brought
// by the caller (`tag@instance`, `account@instance`), so it is checked before any request: a plain public hostname that
// resolves only to public addresses, https, no redirects.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { load } from 'cheerio';

import { badRequest, HttpError, notFound } from '../errors';
import { type Feed, type Item, type SocialMeta } from '../feed';
import { textToHtml } from '../html';
import { request } from '../http';

const hostPattern = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const tagPattern = /^[\p{L}\p{N}_]{1,100}$/u;
const accountPattern = /^[\w.-]{1,64}$/;
const pageSize = 40;

type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);
let resolver: Resolver = defaultResolver;
/** For tests: replaces DNS resolution. */
export const setResolver = (next: Resolver | undefined) => {
    resolver = next ?? defaultResolver;
};

/** Public unicast address: not loopback, private, link-local, shared (CGNAT), documentation, multicast or unique-local. */
export const isPublicAddress = (address: string): boolean => {
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    const ip = mapped ? mapped[1] : address.toLowerCase();
    if (isIP(ip) === 4) {
        const [a, b, c] = ip.split('.').map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
    }
    if (isIP(ip) === 6) {
        return !(ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff') || ip.startsWith('2001:db8'));
    }
    return false;
};

/** `name@instance` (a leading `@` is allowed) split and validated; the instance is a lower-case public hostname. */
export const splitTarget = (raw: string, what: 'tag' | 'account'): { name: string; instance: string } => {
    const match = raw.replace(/^[@#]/, '').match(/^([^@]+)@([^@]+)$/);
    if (!match) {
        throw badRequest(`Expected ${what}@instance, such as banjir@mastodon.social.`);
    }
    const name = match[1];
    const instance = match[2].toLowerCase();
    if (!(what === 'tag' ? tagPattern : accountPattern).test(name)) {
        throw badRequest(what === 'tag' ? 'Invalid hashtag: letters, digits and _ only.' : 'Invalid account name.');
    }
    if (!hostPattern.test(instance) || isIP(instance) !== 0 || /\.(local|internal|localhost|lan|home|corp|test|example|invalid)$/.test(instance)) {
        throw badRequest('The instance must be a public hostname such as mastodon.social.');
    }
    return { name, instance };
};

const assertPublicInstance = async (instance: string) => {
    let addresses: string[];
    try {
        addresses = await resolver(instance);
    } catch {
        throw notFound(`Mastodon instance ${instance} not found.`);
    }
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
        throw badRequest(`Refusing to fetch ${instance}: it does not resolve to a public address.`);
    }
};

const getApi = async <T>(instance: string, path: string): Promise<T> => {
    await assertPublicInstance(instance);
    const response = await request(`https://${instance}${path}`, { redirect: 'manual', mode: 'xhr', headers: { accept: 'application/json' } });
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new HttpError(502, `Mastodon instance ${instance} redirected the request, not followed.`);
    }
    if (response.status === 404 || response.status === 410) {
        throw notFound(`Mastodon ${instance}: not found (or the API is closed to the public).`);
    }
    if (response.status === 401 || response.status === 403) {
        throw new HttpError(502, `Mastodon ${instance} does not allow public reading of this timeline.`);
    }
    if (!response.ok) {
        throw new HttpError(response.status === 429 ? 429 : 502, `Mastodon ${instance} answered ${response.status}.`);
    }
    try {
        return (await response.json()) as T;
    } catch {
        throw new HttpError(502, `Mastodon ${instance} did not answer JSON.`);
    }
};

/** Plain text of the HTML of a status (paragraph and line breaks kept). */
export const textOf = (html: string | undefined): string => {
    const $ = load(`<div>${html ?? ''}</div>`);
    $('br').replaceWith('\n');
    $('p').each((_, p) => {
        $(p).append('\n\n');
    });
    return $('div').text().trim().replaceAll(/\n{3,}/g, '\n\n');
};

const countOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const dateOf = (value: unknown): Date | undefined => {
    const date = typeof value === 'string' ? new Date(value) : undefined;
    return date && !Number.isNaN(date.getTime()) ? date : undefined;
};

/** A local account has no domain in `acct`; the handle always carries its instance so accounts of two servers never collide. */
const handleOf = (account: any, instance: string): string | undefined => {
    const acct = typeof account?.acct === 'string' ? account.acct.toLowerCase() : undefined;
    return acct ? (acct.includes('@') ? acct : `${acct}@${instance}`) : undefined;
};

/** One status as an item. A boost (`reblog`) is its own event: own id, time and author; the original is only referenced. */
export const toItem = (status: any, instance: string): Item | undefined => {
    const original = status?.reblog ?? undefined;
    const source = original ?? status;
    const text = textOf(source?.content);
    const id = typeof status?.id === 'string' ? status.id : undefined;
    const url = typeof status?.url === 'string' ? status.url : typeof status?.uri === 'string' ? status.uri : undefined;
    if (!id || !url || (!text && !original)) {
        return;
    }
    const created = dateOf(status.created_at);
    const author = status.account;
    const originalHandle = original ? handleOf(original.account, instance) : undefined;
    const social: SocialMeta = {
        platform: 'mastodon',
        postId: id,
        type: original ? 'repost' : status.in_reply_to_id ? 'reply' : 'post',
        createdAt: created?.toISOString(),
        author: { id: author?.id === undefined ? undefined : String(author.id), handle: handleOf(author, instance), name: author?.display_name || undefined, followers: countOf(author?.followers_count), createdAt: dateOf(author?.created_at)?.toISOString() },
        hashtags: (source.tags ?? []).map((tag: any) => String(tag.name).toLowerCase()),
        mentions: (source.mentions ?? []).map((mention: any) => String(mention.acct).toLowerCase()),
    };
    if (original) {
        // A boost repeats none of the numbers of the original
        social.refs = { reposted: { id: String(original.id), handle: originalHandle, createdAt: dateOf(original.created_at)?.toISOString() } };
    } else {
        social.metrics = { likes: countOf(status.favourites_count), replies: countOf(status.replies_count), reposts: countOf(status.reblogs_count), quotes: countOf(status.quotes_count) };
        if (status.in_reply_to_id) {
            social.refs = { replyTo: { id: String(status.in_reply_to_id) } };
        }
    }
    const label = author?.display_name || author?.acct;
    return {
        url,
        title: original ? `RT ${original.account?.acct ?? ''}: ${text}`.slice(0, 200) : text.split('\n')[0].slice(0, 120) || `Mastodon ${id}`,
        contentHtml: `<p>${textToHtml(text)}</p>`,
        author: label,
        published: created,
        social,
    };
};

const feedOf = (title: string, url: string, statuses: unknown, instance: string): Feed => ({
    title,
    url,
    items: (Array.isArray(statuses) ? statuses : []).map((status) => toItem(status, instance)).filter((item): item is Item => item !== undefined),
});

/** Latest public statuses with a hashtag on one instance (`banjir@mastodon.social`). */
export const getTagFeed = async (target: string): Promise<Feed> => {
    const { name, instance } = splitTarget(target, 'tag');
    const statuses = await getApi<unknown>(instance, `/api/v1/timelines/tag/${encodeURIComponent(name)}?limit=${pageSize}`);
    return feedOf(`#${name} on ${instance} - Mastodon`, `https://${instance}/tags/${encodeURIComponent(name)}`, statuses, instance);
};

/** Latest public statuses of one account (`acct@instance`). */
export const getAccountFeed = async (target: string): Promise<Feed> => {
    const { name, instance } = splitTarget(target, 'account');
    const account = await getApi<any>(instance, `/api/v1/accounts/lookup?acct=${encodeURIComponent(name)}`);
    if (!account?.id || !/^\w+$/.test(String(account.id))) {
        throw notFound(`Mastodon account ${name}@${instance} not found.`);
    }
    const statuses = await getApi<unknown>(instance, `/api/v1/accounts/${account.id}/statuses?limit=${pageSize}`);
    return feedOf(`${account.display_name || account.acct} (@${name}@${instance}) - Mastodon`, typeof account.url === 'string' ? account.url : `https://${instance}/@${name}`, statuses, instance);
};
