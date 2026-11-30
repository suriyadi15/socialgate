import { getInstagramSession } from '../platforms/instagram';
import { getThreadsSession } from '../platforms/threads';
import { getTiktokSession } from '../platforms/tiktok';
import { getFacebookSession } from '../platforms/facebook';
import { getSession as getTwitterSession } from '../platforms/twitter-post';
import { deleteTweet, getMe, postTweet } from '../platforms/twitter-post';
import { badRequest } from '../errors';
import type { TweetInput } from '../platforms/twitter-post';
import type { ActionRoutes } from './types';

const asTweetInput = (body: unknown): TweetInput => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw badRequest('The body must be a JSON object such as {"text":"hello"}.');
    }
    const b = body as Record<string, unknown>;
    const optionalString = (name: string) => {
        if (b[name] !== undefined && typeof b[name] !== 'string') {
            throw badRequest(`"${name}" must be a string.`);
        }
        return b[name] as string | undefined;
    };
    const text = optionalString('text') ?? '';
    const media = b.media;
    if (media !== undefined && (!Array.isArray(media) || media.some((m) => typeof m !== 'object' || m === null))) {
        throw badRequest('"media" must be an array of {"url"} or {"data","type"}.');
    }
    if (b.sensitive !== undefined && typeof b.sensitive !== 'boolean') {
        throw badRequest('"sensitive" must be a boolean.');
    }
    if (b.warmup !== undefined && typeof b.warmup !== 'boolean') {
        throw badRequest('"warmup" must be a boolean.');
    }
    return { text, replyTo: optionalString('replyTo'), quoteUrl: optionalString('quoteUrl'), sensitive: b.sensitive as boolean | undefined, media: media as TweetInput['media'], warmup: b.warmup as boolean | undefined };
};

/** Action routes per platform. `/session` is the same on every platform: is the credential still alive, and who is it. */
export const actions: Record<string, ActionRoutes> = {
    twitter: {
        '/session': { GET: ({ query }) => getTwitterSession(query.username) },
        '/me': { GET: () => getMe() },
        '/tweet': { POST: ({ body }) => postTweet(asTweetInput(body)) },
        '/tweet/:id': { DELETE: ({ params }) => deleteTweet(params.id) },
    },
    instagram: { '/session': { GET: () => getInstagramSession() } },
    facebook: { '/session': { GET: () => getFacebookSession() } },
    threads: { '/session': { GET: () => getThreadsSession() } },
    tiktok: { '/session': { GET: () => getTiktokSession() } },
};
