import { getLiveFeed, getUserFeed } from '../platforms/tiktok';
import { getCommentsFeed, getSearchFeed, getTagFeed } from '../platforms/tiktok-search';
import type { Routes } from './types';

export const tiktok: Routes = {
    '/user/:user': ({ user }) => getUserFeed(user),
    '/live/:user': ({ user }) => getLiveFeed(user),
    '/search/:keyword': ({ keyword }) => getSearchFeed(keyword),
    '/tag/:name': ({ name }) => getTagFeed(name),
    '/comments/:id': ({ id }) => getCommentsFeed(id),
};
