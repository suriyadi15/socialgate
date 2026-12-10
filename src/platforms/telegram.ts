// Public Telegram channels through the web preview `t.me/s/<channel>`: no account, no key. Private channels, groups and
// channels that switched the preview off redirect to `t.me/<channel>` and are reported as not found.
import { load } from 'cheerio';

import { badRequest, HttpError, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item, mentionsOf, type SocialMeta } from '../feed';
import { textToHtml } from '../html';
import { request } from '../http';

const base = 'https://t.me';
const channelPattern = /^[A-Za-z][\w]{3,31}$/;

/**
 * Telegram rounds big counts ("1.45M", "3.1K"): the number is an approximation (about 3 significant digits), exact below a thousand.
 * Anything that is not that shape is left out, never guessed.
 */
export const countOf = (text: string | undefined): number | undefined => {
    const match = text?.trim().match(/^(\d+(?:\.\d+)?)\s*([KkMm]?)$/);
    if (!match) {
        return;
    }
    const factor = { '': 1, k: 1e3, m: 1e6 }[match[2].toLowerCase() as '' | 'k' | 'm'];
    return Math.round(Number(match[1]) * factor);
};

const refOf = (href: string | undefined): { id?: string; handle?: string } | undefined => {
    const match = href?.match(/^https?:\/\/t\.me\/([A-Za-z]\w{3,31})(?:\/(\d+))?/);
    return match ? { handle: match[1].toLowerCase(), id: match[2] } : undefined;
};

type Message = ReturnType<ReturnType<typeof load>>;

/** One message of the preview as an item; messages without text (only media, service lines) are skipped by the caller. */
export const toItem = ($: ReturnType<typeof load>, el: Message, channel: { handle: string; name?: string; followers?: number; verified?: boolean }): Item | undefined => {
    const post = el.attr('data-post');
    const id = post?.split('/')[1];
    const textNode = el.find('.tgme_widget_message_text').first();
    textNode.find('br').replaceWith('\n');
    const text = textNode.text().trim();
    if (!id || !/^\d+$/.test(id) || !text) {
        return;
    }
    const time = el.find('.tgme_widget_message_date time').attr('datetime');
    const published = time && !Number.isNaN(Date.parse(time)) ? new Date(time) : undefined;
    const forwarded = refOf(el.find('.tgme_widget_message_forwarded_from_name').attr('href'));
    const replyTo = refOf(el.find('.tgme_widget_message_reply').attr('href'));
    const social: SocialMeta = {
        platform: 'telegram',
        postId: id,
        type: forwarded ? 'repost' : replyTo ? 'reply' : 'post',
        createdAt: published?.toISOString(),
        author: { id: channel.handle, handle: channel.handle, name: channel.name, followers: channel.followers, verified: channel.verified },
        refs: { replyTo, reposted: forwarded },
        hashtags: hashtagsOf(text),
        mentions: mentionsOf(text),
    };
    const views = countOf(el.find('.tgme_widget_message_views').first().text());
    if (!forwarded) {
        // A forwarded message is the channel's own event: the numbers of the original are not repeated here
        social.metrics = { views };
    }
    return {
        url: `${base}/${channel.handle}/${id}`,
        title: text.split('\n')[0].slice(0, 120),
        contentHtml: `<p>${textToHtml(text)}</p>`,
        author: channel.name ?? channel.handle,
        published,
        social,
    };
};

/** Latest messages of a public channel; `before` is a message number, to page back (about 20 per page). */
export const getChannelFeed = async (rawName: string, before?: string): Promise<Feed> => {
    const name = rawName.replace(/^@/, '');
    if (!channelPattern.test(name)) {
        throw badRequest('Invalid Telegram channel, expected a public username such as detikcom.');
    }
    if (before !== undefined && !/^\d{1,12}$/.test(before)) {
        throw badRequest('"before" must be a message number.');
    }
    const url = `${base}/s/${name}${before ? `?before=${before}` : ''}`;
    const response = await request(url, { redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw notFound(`Telegram channel ${name} not found or its web preview is off.`);
    }
    if (response.status === 404) {
        throw notFound(`Telegram channel ${name} not found.`);
    }
    if (!response.ok) {
        throw new HttpError(response.status === 429 ? 429 : 502, `Telegram answered ${response.status}.`);
    }
    const $ = load(await response.text());
    const messages = $('.tgme_widget_message');
    if (messages.length === 0 && $('.tgme_channel_info').length === 0) {
        throw new HttpError(502, 'Telegram page has an unexpected shape, the preview may have changed.');
    }
    const title = $('.tgme_channel_info_header_title').first().text().trim() || undefined;
    const subscribers = $('.tgme_channel_info_counter')
        .toArray()
        .map((el) => ({ value: $(el).find('.counter_value').text(), type: $(el).find('.counter_type').text().trim().toLowerCase() }))
        .find((counter) => counter.type.startsWith('subscriber'));
    const channel = { handle: name.toLowerCase(), name: title, followers: countOf(subscribers?.value), verified: $('.tgme_channel_info_header_labels .verified-icon').length > 0 ? true : undefined };
    const items = messages
        .toArray()
        .map((el) => toItem($, $(el), channel))
        .filter((item): item is Item => item !== undefined)
        .toReversed();
    return {
        title: `${title ?? name} (@${channel.handle}) - Telegram`,
        url: `${base}/s/${name}`,
        description: $('.tgme_channel_info_description').first().text().trim() || undefined,
        icon: $('.tgme_page_photo_image img').attr('src'),
        items,
    };
};
