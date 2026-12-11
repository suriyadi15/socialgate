import { getInstagramSession, getProfile as getInstagramProfile } from '../platforms/instagram';
import { getChannelProfile } from '../platforms/youtube-api';
import { deleteInstagram, postInstagram } from '../platforms/instagram-post';
import { getProfile as getThreadsProfile, getThreadsSession } from '../platforms/threads';
import { nextReportThreads, startReportThreads } from '../platforms/threads-report';
import { deleteThreads, postThreads } from '../platforms/threads-post';
import { getProfile as getTiktokProfile, getTiktokSession } from '../platforms/tiktok';
import { postTiktok } from '../platforms/tiktok-post';
import { getFacebookSession } from '../platforms/facebook';
import { nextReportFacebook, startReportFacebook } from '../platforms/facebook-report';
import { deleteFacebook, postFacebook } from '../platforms/facebook-post';
import { getSession as getTwitterSession } from '../platforms/twitter-post';
import { deleteTweet, getMe, postTweet } from '../platforms/twitter-post';
import { loginTwitter } from '../platforms/twitter-login';
import { loginMeta } from '../platforms/meta-login';
import { badRequest } from '../errors';
import { asReportNext, asReportStart } from '../report';
import { nextReportInstagram, startReportInstagram } from '../platforms/instagram-report';
import { nextReportTwitter, startReportTwitter } from '../platforms/twitter-report';
import type { MediaInput, TweetInput } from '../platforms/twitter-post';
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

/** Body bersama untuk `POST /<platform>/post`: `{text, replyTo?, media?, audience?}`. */
export const asPostInput = (body: unknown) => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw badRequest('The body must be a JSON object such as {"text":"hello"}.');
    }
    const b = body as Record<string, unknown>;
    for (const name of ['text', 'replyTo']) {
        if (b[name] !== undefined && typeof b[name] !== 'string') {
            throw badRequest(`"${name}" must be a string.`);
        }
    }
    if (b.media !== undefined && (!Array.isArray(b.media) || b.media.some((m) => typeof m !== 'object' || m === null))) {
        throw badRequest('"media" must be an array of {"url"} or {"data","type"}.');
    }
    if (b.audience !== undefined && !['public', 'friends', 'only_me'].includes(b.audience as string)) {
        throw badRequest('"audience" must be "public", "friends" or "only_me".');
    }
    return {
        text: (b.text as string | undefined) ?? '',
        replyTo: b.replyTo as string | undefined,
        media: b.media as MediaInput[] | undefined,
        audience: b.audience as 'public' | 'friends' | 'only_me' | undefined,
    };
};

/** Action routes per platform. `/session` is the same on every platform: is the credential still alive, and who is it. */
export const actions: Record<string, ActionRoutes> = {
    twitter: {
        '/session': { GET: ({ query }) => getTwitterSession(query.username) },
        '/login': { POST: () => loginTwitter() },
        '/me': { GET: () => getMe() },
        '/tweet': { POST: ({ body }) => postTweet(asTweetInput(body)) },
        '/tweet/:id': { DELETE: ({ params }) => deleteTweet(params.id) },
        '/report': { POST: ({ body }) => startReportTwitter(asReportStart(body)) },
        '/report/next': { POST: ({ body }) => nextReportTwitter(asReportNext(body)) },
    },
    instagram: {
        '/session': { GET: () => getInstagramSession() },
        '/profile/:handle': { GET: ({ params }) => getInstagramProfile(params.handle) },
        '/login': { POST: () => loginMeta('instagram') },
        '/post': { POST: ({ body }) => postInstagram(asPostInput(body)) },
        '/post/:id': { DELETE: ({ params, query }) => deleteInstagram(params.id, query.media) },
        '/report': { POST: ({ body }) => startReportInstagram(asReportStart(body)) },
        '/report/next': { POST: ({ body }) => nextReportInstagram(asReportNext(body)) },
    },
    facebook: {
        '/session': { GET: () => getFacebookSession() },
        '/login': { POST: () => loginMeta('facebook') },
        '/post': { POST: ({ body }) => postFacebook(asPostInput(body)) },
        '/post/:id': { DELETE: ({ params }) => deleteFacebook(params.id) },
        '/report': { POST: ({ body }) => startReportFacebook(asReportStart(body)) },
        '/report/next': { POST: ({ body }) => nextReportFacebook(asReportNext(body)) },
    },
    threads: {
        '/session': { GET: () => getThreadsSession() },
        '/profile/:handle': { GET: ({ params }) => getThreadsProfile(params.handle) },
        '/login': { POST: () => loginMeta('threads') },
        '/post': { POST: ({ body }) => postThreads(asPostInput(body)) },
        '/post/:id': { DELETE: ({ params }) => deleteThreads(params.id) },
        '/report': { POST: ({ body }) => startReportThreads(asReportStart(body)) },
        '/report/next': { POST: ({ body }) => nextReportThreads(asReportNext(body)) },
    },
    tiktok: {
        '/session': { GET: () => getTiktokSession() },
        '/post': { POST: ({ body }) => postTiktok(asPostInput(body)) },
        '/profile/:handle': { GET: ({ params }) => getTiktokProfile(params.handle) },
    },
    youtube: { '/profile/:handle': { GET: ({ params }) => getChannelProfile(params.handle) } },
};
