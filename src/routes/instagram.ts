import { getHighlightsFeed, getPostFeed, getStoriesFeed, getTagsFeed, getUserFeed } from '../platforms/instagram';
import { badRequest } from '../errors';
import { instagramShortcode } from '../platforms/post-url';
import type { Routes } from './types';

export const instagram: Routes = {
    '/user/:user': ({ user }) => getUserFeed(user),
    '/stories/:user': ({ user }) => getStoriesFeed(user),
    '/highlights/:user': ({ user }) => getHighlightsFeed(user),
    '/tags/:tag': ({ tag }) => getTagsFeed(tag),
    // One post or reel: by shortcode, or by its link (?url=https://www.instagram.com/p/<code>/)
    '/p/:code': ({ code }) => getPostFeed(code),
    '/reel/:code': ({ code }) => getPostFeed(code),
    '/read': async (_, query) => {
        if (!query.url) {
            throw badRequest('Send the link of the post as ?url=.');
        }
        return getPostFeed(instagramShortcode(query.url));
    },
};
