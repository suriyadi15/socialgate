import { getAccountFeed, getTagFeed } from '../platforms/mastodon';
import type { Routes } from './types';

// The target carries the instance: `banjir@mastodon.social`, `account@mastodon.social`
export const mastodon: Routes = {
    '/tag/:target': ({ target }) => getTagFeed(target),
    '/user/:target': ({ target }) => getAccountFeed(target),
};
