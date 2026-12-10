import { getLiveFeed, getUserFeed } from '../platforms/tiktok';
import { getSearchFeed, getTagFeed } from '../platforms/tiktok-search';
import type { Routes } from './types';

export const tiktok: Routes = {
    '/user/:user': ({ user }) => getUserFeed(user),
    '/live/:user': ({ user }) => getLiveFeed(user),
    '/search/:keyword': ({ keyword }) => getSearchFeed(keyword),
    '/tag/:name': ({ name }) => getTagFeed(name),
};
