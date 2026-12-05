import { getGroupFeed, getPageFeed, getPhotosFeed, getPostFeed, getReelsFeed, getSearchFeed } from '../platforms/facebook';
import type { Routes } from './types';

export const facebook: Routes = {
    '/page/:id': ({ id }) => getPageFeed(id),
    '/group/:id': ({ id }) => getGroupFeed(id),
    '/photos/:id': ({ id }) => getPhotosFeed(id),
    '/reels/:id': ({ id }) => getReelsFeed(id),
    '/search/:keyword': ({ keyword }) => getSearchFeed(keyword),
    // One post by its link: ?url=https://www.facebook.com/<page>/posts/<id> (permalink.php, watch, reel, fb.watch, ...)
    '/read': (_, query) => getPostFeed(query.url),
};
